import { DataSource, EntityManager } from 'typeorm';
import { enqueue, startOutbox } from './outbox.js';

export function record(
  db: EntityManager,
  action: string,
  actor: string,
  reference: string,
  owner?: string,
) {
  return enqueue(db, 'leave_events', { action, actor, reference, owner });
}
export function startDelivery(db: DataSource) {
  startOutbox(db, {
    table: 'leave_events',
    source: 'leave',
    notify: 'leave-events',
    title: (event) => 'Leave ' + event.reference + ' ' + event.action.replaceAll('_', ' '),
    reviewers: (event) => (event.action === 'submitted' ? 'leave-approvers' : undefined),
  });
}
