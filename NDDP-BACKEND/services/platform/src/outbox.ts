import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';

// A transactional outbox: services write events in the same transaction as the change,
// and a worker forwards them to Audit and Notification, retrying until both accept.
export type OutboxEvent = {
  id: string;
  action: string;
  actor: string;
  owner: string | null;
  reference: string;
  title?: string | null;
  payload?: Record<string, unknown> | null;
};
export type Outbox = {
  table: string;
  source: string;
  // Notification intake path, such as leave-events.
  notify: string;
  title: (event: OutboxEvent) => string;
  // Extra recipients beyond the owner, such as reviewers.
  reviewers?: (event: OutboxEvent) => string | undefined;
  // Another service that must accept the event first, such as Inventory for goods received.
  // The receiver must be idempotent: the event may arrive more than once.
  forward?: (
    event: OutboxEvent,
  ) => { base: string | undefined; path: string; body: Record<string, unknown> } | undefined;
};
export function outboxTable(table: string, extra = '') {
  return `CREATE TABLE ${table}(sequence bigint GENERATED ALWAYS AS IDENTITY,id text PRIMARY KEY,action text NOT NULL,actor text NOT NULL,owner text,reference text NOT NULL,${extra}created timestamptz DEFAULT now(),retry_at timestamptz DEFAULT now(),delivered timestamptz);
CREATE INDEX ${table}_pending ON ${table}(retry_at) WHERE delivered IS NULL;`;
}
export async function enqueue(
  db: EntityManager,
  table: string,
  event: {
    action: string;
    actor: string;
    reference: string;
    owner?: string;
    title?: string;
    payload?: Record<string, unknown>;
  },
) {
  const columns = ['id', 'action', 'actor', 'reference', 'owner'];
  const values: unknown[] = [
    randomUUID(),
    event.action,
    event.actor,
    event.reference,
    event.owner ?? null,
  ];
  if (event.title !== undefined) {
    columns.push('title');
    values.push(event.title);
  }
  if (event.payload !== undefined) {
    columns.push('payload');
    values.push(JSON.stringify(event.payload));
  }
  await db.query(
    `INSERT INTO ${table}(${columns.join(',')}) VALUES(${values.map((_, i) => '$' + (i + 1)).join(',')})`,
    values,
  );
}
export async function send(base: string | undefined, path: string, body?: unknown) {
  if (!base || !process.env.INTERNAL_SERVICE_KEY) throw Error('Missing service configuration');
  const response = await fetch(base.replace(/\/$/, '') + '/internal/' + path, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
    headers: {
      'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw Error('Delivery failed');
  return response.json();
}
async function deliver(box: Outbox, event: OutboxEvent) {
  const forward = box.forward?.(event);
  if (forward) await send(forward.base, forward.path, forward.body);
  await send(process.env.AUDIT_SERVICE_URL, 'events', {
    eventId: event.id,
    eventType: box.source + '.' + event.action,
    source: box.source,
    userId: event.actor,
    correlationId: event.reference,
  });
  if (!event.owner) return;
  const recipients = new Set<string>([event.owner]);
  const group = box.reviewers?.(event);
  if (group) {
    const reviewers: string[] = await send(process.env.AUTHORIZATION_SERVICE_URL, group);
    for (const id of reviewers) recipients.add(id);
  }
  await Promise.all(
    [...recipients].map((recipient) =>
      send(process.env.NOTIFICATION_SERVICE_URL, box.notify, {
        eventId: event.id,
        recipient,
        title: box.title(event),
      }),
    ),
  );
}
// Persist first. Receivers deduplicate by event ID if an acknowledgement is lost.
export function startOutbox(db: DataSource, box: Outbox) {
  let busy = false;
  async function flush() {
    if (busy) return;
    busy = true;
    try {
      await db.transaction(async (tx) => {
        const events: OutboxEvent[] = await tx.query(
          `SELECT * FROM ${box.table} WHERE delivered IS NULL AND retry_at<=now() ORDER BY sequence LIMIT 10 FOR UPDATE SKIP LOCKED`,
        );
        for (const event of events) {
          try {
            await deliver(box, event);
          } catch {
            await tx.query(
              `UPDATE ${box.table} SET retry_at=now()+interval '15 seconds' WHERE id=$1`,
              [event.id],
            );
            console.warn(box.source + ' event queued for retry', event.id);
            continue;
          }
          await tx.query(`UPDATE ${box.table} SET delivered=now() WHERE id=$1`, [event.id]);
        }
      });
    } catch {
      console.error(box.source + ' delivery worker unavailable');
    } finally {
      busy = false;
    }
  }
  setInterval(flush, 1000).unref();
}
