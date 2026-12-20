import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './test-helper.js';
import { welfare } from './dist/welfare.js';
import { database } from './dist/platform.js';
test('welfare programs, budget control, separation of duties and privacy', async (t) => {
  const get = await fixture(t, welfare, 'internal'.repeat(5));
  const db = await database(welfare, process.env.TEST_DATABASE_URL ?? '').initialize();
  t.after(() => db.destroy());
  const hr = { sub: 'hr', email: 'hr@example.test', permissions: ['welfare.manage'] };
  const lead = { sub: 'lead', email: 'lead@example.test', permissions: ['welfare.manage'] };
  const staff = { sub: 'employee', email: 'employee@example.test' };
  const other = { sub: 'colleague', email: 'colleague@example.test' };
  const third = { sub: 'third', email: 'third@example.test' };
  const send = (path, body, claims = staff, method = 'POST') =>
    get(path, claims, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const json = async (response) => {
    assert.ok(response.ok, response.status + ' ' + (await response.clone().text()));
    return response.json();
  };
  const fund = { code: 'grant-1', name: 'Grant', budget: 1000, maxAward: 600 };

  assert.equal((await send('/programs', fund)).status, 403);
  assert.equal((await send('/programs', { ...fund, budget: 10.5 }, hr)).status, 400);
  assert.equal((await send('/programs', { ...fund, maxAward: 0 }, hr)).status, 400);
  assert.equal((await send('/programs', { ...fund, category: 'LOTTERY' }, hr)).status, 400);
  const program = await json(await send('/programs', fund, hr));
  assert.deepEqual([program.code, program.remaining, program.committed], ['GRANT-1', 1000, 0]);
  assert.equal((await send('/programs', fund, hr)).status, 409);
  const visible = await json(await get('/programs', staff));
  assert.equal(visible.find((p) => p.id === program.id).budget, undefined);

  const ask = (claims, amount, extra = {}) =>
    send(
      '/requests',
      { programId: program.id, amount, reason: 'Private hardship', ...extra },
      claims,
    );
  assert.equal((await ask(staff, 601)).status, 400);
  assert.equal((await ask(staff, 0)).status, 400);
  assert.equal((await ask(staff, 100, { urgent: 'yes' })).status, 400);
  const mine = await json(await ask(staff, 500, { userId: 'hr', status: 'PAID', urgent: true }));
  assert.deepEqual([mine.userId, mine.status, mine.urgent], ['employee', 'PENDING', true]);
  assert.equal((await ask(staff, 100)).status, 409);
  const theirs = await json(await ask(other, 600));
  const extra = await json(await ask(third, 300));
  const own = await json(await ask(hr, 50));

  // The queue is for managers, excludes their own requests and puts urgent ones first.
  assert.equal((await get('/requests/pending', staff)).status, 403);
  const queue = await json(await get('/requests/pending', hr));
  assert.deepEqual(queue.data[0].id, mine.id);
  assert.ok(!queue.data.some((r) => r.id === own.id));
  assert.equal((await json(await get('/requests/me', other))).data[0].reason, 'Private hardship');
  assert.equal((await json(await get('/requests/me', staff))).meta.total, 1);

  const decide = (id, body, claims = hr) =>
    send('/requests/' + id + '/status', body, claims, 'PATCH');
  assert.equal((await decide(mine.id, { status: 'APPROVED' }, staff)).status, 403);
  assert.equal((await decide(mine.id, { status: 'APPROVED' }, other)).status, 404);
  assert.equal((await decide(own.id, { status: 'APPROVED' }, hr)).status, 403);
  assert.equal((await decide(mine.id, { status: 'CANCELLED' }, hr)).status, 403);
  assert.equal((await decide(mine.id, { status: 'PAID' })).status, 409);
  assert.equal((await decide(mine.id, { status: 'APPROVED', approvedAmount: 501 })).status, 400);

  // 500 + 600 exceeds the 1000 budget: simultaneous approvals cannot both succeed.
  const race = await Promise.all([
    decide(mine.id, { status: 'APPROVED' }, hr),
    decide(theirs.id, { status: 'APPROVED' }, lead),
  ]);
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
  const winner = race[0].ok ? mine : theirs;
  const loser = race[0].ok ? theirs : mine;
  const left = 1000 - (race[0].ok ? 500 : 600);
  // A smaller award fits the remaining budget.
  const partial = await json(
    await decide(loser.id, { status: 'APPROVED', approvedAmount: left, comments: 'Partial award' }),
  );
  assert.equal(partial.approvedAmount, left);
  assert.equal((await decide(extra.id, { status: 'APPROVED' })).status, 409);
  await json(await decide(extra.id, { status: 'REJECTED', comments: 'Budget exhausted' }));
  assert.equal((await decide(extra.id, { status: 'APPROVED' })).status, 409);

  const managed = await json(await get('/programs', hr));
  const state = managed.find((p) => p.id === program.id);
  assert.deepEqual([state.committed, state.remaining], [1000, 0]);
  assert.equal((await send('/programs/' + program.id, { budget: 999 }, hr, 'PATCH')).status, 409);
  await json(await send('/programs/' + program.id, { budget: 1500 }, hr, 'PATCH'));

  const paid = await json(await decide(winner.id, { status: 'PAID' }, lead));
  assert.equal(paid.status, 'PAID');
  assert.equal((await decide(winner.id, { status: 'PAID' }, hr)).status, 409);
  assert.equal((await json(await decide(own.id, { status: 'CANCELLED' }, hr))).status, 'CANCELLED');

  // Closing a program stops new requests.
  await json(await send('/programs/' + program.id, { status: 'CLOSED' }, hr, 'PATCH'));
  assert.equal((await ask(third, 10)).status, 409);
  assert.ok(!(await json(await get('/programs', staff))).some((p) => p.id === program.id));
  assert.ok((await json(await get('/programs?status=ALL', hr))).some((p) => p.id === program.id));

  const recorded = await db.query(
    'SELECT action,owner,reference FROM welfare_events ORDER BY sequence',
  );
  const actions = recorded.map((e) => e.action);
  assert.equal(actions.filter((a) => a === 'request_approved').length, 2);
  assert.deepEqual(
    actions.filter((a) => a.startsWith('program_') || a === 'budget_changed'),
    ['program_created', 'budget_changed', 'program_closed'],
  );
  assert.ok(!JSON.stringify(recorded).includes('Private'));
});
