import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './test-helper.js';
import { performance } from './dist/performance.js';
import { database } from './dist/platform.js';
test('performance objectives, review cycles, reviewer pool and closed reviews', async (t) => {
  const get = await fixture(t, performance, 'internal'.repeat(5));
  const db = await database(performance, process.env.TEST_DATABASE_URL ?? '').initialize();
  t.after(() => db.destroy());
  const hr = {
    sub: 'hr',
    email: 'hr@example.test',
    permissions: ['performance.manage', 'performance.review'],
  };
  const lead = { sub: 'lead', email: 'lead@example.test', permissions: ['performance.review'] };
  const staff = { sub: 'employee', email: 'employee@example.test' };
  const other = { sub: 'colleague' };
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

  // Objectives belong to their owner.
  assert.equal(
    (await send('/objectives', { title: 'Lead drills', dueDate: '2030-02-30' })).status,
    400,
  );
  const goal = await json(
    await send('/objectives', {
      title: 'Lead drills',
      dueDate: '2030-06-30',
      userId: 'hr',
      progress: 90,
    }),
  );
  assert.deepEqual([goal.userId, goal.progress, goal.status], ['employee', 0, 'ACTIVE']);
  assert.equal(
    (await send('/objectives/' + goal.id, { progress: 101 }, staff, 'PATCH')).status,
    400,
  );
  assert.equal(
    (await send('/objectives/' + goal.id, { progress: 50 }, other, 'PATCH')).status,
    404,
  );
  assert.equal((await send('/objectives/' + goal.id, { progress: 50 }, hr, 'PATCH')).status, 404);
  assert.equal(
    (await json(await send('/objectives/' + goal.id, { progress: 60 }, staff, 'PATCH'))).progress,
    60,
  );
  const done = await json(await send('/objectives/' + goal.id, { progress: 100 }, staff, 'PATCH'));
  assert.equal(done.status, 'COMPLETED');
  assert.equal(
    (await send('/objectives/' + goal.id, { status: 'CANCELLED' }, staff, 'PATCH')).status,
    409,
  );
  const spare = await json(await send('/objectives', { title: 'Spare', dueDate: '2030-01-01' }));
  assert.equal(
    (await json(await send('/objectives/' + spare.id, { status: 'CANCELLED' }, staff, 'PATCH')))
      .status,
    'CANCELLED',
  );
  assert.equal((await get('/objectives', staff)).status, 403);
  const team = await json(await get('/objectives?userId=employee', lead));
  assert.equal(team.meta.total, 2);
  assert.equal((await json(await get('/objectives/me', other))).meta.total, 0);

  // Only managers run cycles.
  const cycle = { name: 'Annual 2030', startDate: '2030-01-01', endDate: '2030-12-31' };
  assert.equal((await send('/cycles', cycle, lead)).status, 403);
  assert.equal((await send('/cycles', { ...cycle, endDate: '2029-12-31' }, hr)).status, 400);
  const opened = await json(await send('/cycles', cycle, hr));
  assert.equal(opened.status, 'OPEN');
  assert.equal((await send('/cycles', cycle, hr)).status, 409);

  // Self-assessment, once per cycle, even when submitted twice at once.
  const assess = (claims = staff, extra = {}) =>
    send(
      '/reviews',
      { cycleId: opened.id, selfAssessment: 'Met my goals', selfRating: 4, ...extra },
      claims,
    );
  assert.equal((await assess(staff, { selfRating: 6 })).status, 400);
  assert.equal((await assess(staff, { cycleId: 'missing' })).status, 404);
  const twice = await Promise.all([assess(), assess(staff, { status: 'COMPLETED', rating: 5 })]);
  assert.deepEqual(twice.map((r) => r.status).sort(), [201, 409]);
  const review = await twice.find((r) => r.ok).json();
  assert.equal(review.status, 'PENDING_REVIEW');
  assert.equal(review.rating, null);
  assert.equal(review.cycleName, 'Annual 2030');
  assert.match(review.reviewNumber, /^PR-/);
  const own = await json(await assess(lead));

  // The reviewer pool sees everyone's pending reviews except their own.
  assert.equal((await get('/reviews/pending', staff)).status, 403);
  assert.equal((await get('/reviews', lead)).status, 403);
  const queue = await json(await get('/reviews/pending', lead));
  assert.deepEqual(
    queue.data.map((r) => r.id),
    [review.id],
  );
  const rate = (id, claims, body = { rating: 3, comments: 'Solid year' }) =>
    send('/reviews/' + id, body, claims, 'PATCH');
  assert.equal((await rate(own.id, lead)).status, 403);
  assert.equal((await rate(review.id, staff)).status, 403);
  assert.equal((await rate(review.id, lead, { rating: 0, comments: 'x' })).status, 400);
  assert.equal((await rate(review.id, lead, { rating: 3 })).status, 400);
  const decisions = await Promise.all([rate(review.id, lead), rate(review.id, hr)]);
  assert.deepEqual(decisions.map((r) => r.status).sort(), [200, 409]);
  const mine = await json(await get('/reviews/me', staff));
  assert.equal(mine.data[0].status, 'COMPLETED');
  assert.equal(mine.data[0].rating, 3);
  assert.equal(mine.data[0].reviewerComments, 'Solid year');

  // Closing a cycle stops new submissions but pending reviews can still be completed.
  assert.equal((await send('/cycles/' + opened.id, { status: 'DONE' }, hr, 'PATCH')).status, 400);
  assert.equal((await send('/cycles/missing', { status: 'CLOSED' }, hr, 'PATCH')).status, 404);
  assert.equal(
    (await json(await send('/cycles/' + opened.id, { status: 'CLOSED' }, hr, 'PATCH'))).status,
    'CLOSED',
  );
  assert.equal((await assess(other)).status, 409);
  assert.equal((await rate(own.id, hr)).status, 200);
  const all = await json(await get('/reviews?cycleId=' + opened.id + '&status=COMPLETED', hr));
  assert.equal(all.meta.total, 2);

  const recorded = await db.query(
    'SELECT action,actor,owner,reference FROM performance_events ORDER BY sequence',
  );
  assert.deepEqual(
    recorded.map((e) => e.action),
    [
      'cycle_opened',
      'review_submitted',
      'review_submitted',
      'review_completed',
      'cycle_closed',
      'review_completed',
    ],
  );
  assert.deepEqual(recorded[3], {
    action: 'review_completed',
    actor: decisions[0].ok ? 'lead' : 'hr',
    owner: 'employee',
    reference: review.reviewNumber,
  });
  assert.equal(recorded[0].owner, null);
});
