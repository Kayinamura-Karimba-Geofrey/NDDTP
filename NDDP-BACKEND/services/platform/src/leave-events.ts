import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';

type Event = { id: string; action: string; actor: string; owner: string; reference: string };
export async function record(
  db: EntityManager,
  action: string,
  actor: string,
  reference: string,
  owner?: string,
) {
  await db.query(
    'INSERT INTO leave_events(id,action,actor,reference,owner) VALUES($1,$2,$3,$4,$5)',
    [randomUUID(), action, actor, reference, owner ?? null],
  );
}

async function send(base: string | undefined, path: string, body?: unknown) {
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
async function deliver(event: Event) {
  await send(process.env.AUDIT_SERVICE_URL, 'events', {
    eventId: event.id,
    eventType: 'leave.' + event.action,
    source: 'leave',
    userId: event.actor,
    correlationId: event.reference,
  });
  if (!event.owner) return;
  const recipients = new Set<string>([event.owner]);
  if (event.action === 'submitted') {
    const reviewers: string[] = await send(
      process.env.AUTHORIZATION_SERVICE_URL,
      'leave-approvers',
    );
    for (const id of reviewers) recipients.add(id);
  }
  await Promise.all(
    [...recipients].map((recipient) =>
      send(process.env.NOTIFICATION_SERVICE_URL, 'leave-events', {
        eventId: event.id,
        recipient,
        title: 'Leave ' + event.reference + ' ' + event.action.replaceAll('_', ' '),
      }),
    ),
  );
}

// Persist first. Receivers deduplicate by event ID if an acknowledgement is lost.
export function startDelivery(db: DataSource) {
  let busy = false;
  async function flush() {
    if (busy) return;
    busy = true;
    try {
      await db.transaction(async (tx) => {
        const events: Event[] = await tx.query(
          'SELECT * FROM leave_events WHERE delivered IS NULL AND retry_at<=now() ORDER BY sequence LIMIT 10 FOR UPDATE SKIP LOCKED',
        );
        for (const event of events) {
          try {
            await deliver(event);
          } catch {
            await tx.query(
              "UPDATE leave_events SET retry_at=now()+interval '15 seconds' WHERE id=$1",
              [event.id],
            );
            console.warn('Leave event queued for retry', event.id);
            continue;
          }
          await tx.query('UPDATE leave_events SET delivered=now() WHERE id=$1', [event.id]);
        }
      });
    } catch {
      console.error('Leave delivery worker unavailable');
    } finally {
      busy = false;
    }
  }
  setInterval(flush, 1000).unref();
}
