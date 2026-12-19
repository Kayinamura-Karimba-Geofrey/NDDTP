import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './test-helper.js';
import { leave } from './dist/leave.js';
test('leave reservations, approval isolation, half days and concurrent decisions', async (t) => {
  const get = await fixture(t, leave, 'internal'.repeat(5));
  const hr = { sub: 'manager', permissions: ['leave.manage', 'leave.approve'] };
  const staff = { sub: 'employee' };
  const send = (path, body, claims = staff, method = 'POST') =>
    get(path, claims, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const submit = (startDate, endDate = startDate, extra = {}) =>
    send('/leave-requests', { startDate, endDate, leaveTypeId: 'lt1', ...extra });
  const decide = (id, status, user = hr) =>
    send('/leave-requests/' + id + '/status', { status }, user, 'PATCH');
  async function balance() {
    return (await (await get('/leave-balances/me?year=2030', staff)).json()).find(
      (b) => b.leaveTypeId === 'lt1',
    );
  }
  assert.equal((await get('/leave-requests', staff)).status, 403);
  assert.equal((await get('/leave-balances', staff)).status, 403);
  assert.equal((await submit('2030-02-30')).status, 400);
  assert.equal((await submit('2030-01-05')).status, 400);
  assert.equal((await submit('2030-12-31', '2031-01-02')).status, 400);
  assert.equal(
    (await send('/public-holidays', { date: '2030-01-07', name: 'Test holiday' }, hr)).status,
    201,
  );
  const request = await submit('2030-01-04', '2030-01-08', {
    userId: 'manager',
    totalDays: 50,
    status: 'APPROVED',
  });
  assert.equal(request.status, 201, request.status === 201 ? '' : await request.text());
  const item = await request.json();
  assert.equal(item.userId, 'employee');
  assert.equal(item.totalDays, 2);
  assert.equal((await balance()).availableDays, 28);
  assert.equal((await balance()).pendingDays, 2);
  assert.equal((await submit('2030-01-08')).status, 409);
  assert.equal((await submit('2030-02-01', '2030-04-01')).status, 409);
  assert.equal((await decide(item.id, 'APPROVED', staff)).status, 403);
  assert.equal(
    (await decide(item.id, 'APPROVED', { ...staff, permissions: ['leave.approve'] })).status,
    403,
  );
  assert.equal((await decide(item.id, 'CANCELLED')).status, 403);
  assert.equal((await (await get('/leave-requests/me', hr)).json()).meta.total, 0);
  assert.equal((await (await get('/leave-requests/pending-approvals', hr)).json()).meta.total, 1);
  const decisions = await Promise.all([decide(item.id, 'APPROVED'), decide(item.id, 'APPROVED')]);
  assert.deepEqual(decisions.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await balance()).usedDays, 2);
  assert.equal((await balance()).pendingDays, 0);
  const half = () => submit('2030-01-10', undefined, { duration: 'Half Day (AM)' });
  const simultaneous = await Promise.all([half(), half()]);
  assert.deepEqual(simultaneous.map((r) => r.status).sort(), [201, 409]);
  const pm = await (await submit('2030-01-10', undefined, { duration: 'Half Day (PM)' })).json();
  assert.equal((await balance()).pendingDays, 1);
  assert.equal((await decide(pm.id, 'CANCELLED', staff)).status, 200);
  assert.equal(
    (await decide((await simultaneous.find((r) => r.ok).json()).id, 'REJECTED')).status,
    200,
  );
  const adjustment = {
    userId: 'employee',
    leaveTypeId: 'lt1',
    year: 2030,
    daysToAdjust: -29,
    reason: 'Correction',
  };
  assert.equal((await send('/leave-balances/adjust', adjustment, hr)).status, 409);
  assert.equal(
    (await send('/leave-balances/adjust', { ...adjustment, daysToAdjust: -1.5 }, hr)).status,
    201,
  );
  assert.equal((await balance()).availableDays, 26.5);
});
