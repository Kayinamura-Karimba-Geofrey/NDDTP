import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './test-helper.js';
import { training } from './dist/training.js';
import { database } from './dist/platform.js';
test('training catalog, seat limits, separation of duties and closed enrolments', async (t) => {
  // Start from the first release's schema so the events upgrade runs on an existing database.
  const released = await database(
    { ...training, upgrades: [] },
    process.env.TEST_DATABASE_URL ?? '',
  ).initialize();
  await released.runMigrations();
  const db = released;
  t.after(() => db.destroy());
  const get = await fixture(t, training, 'internal'.repeat(5));
  const hr = { sub: 'manager', email: 'manager@example.test', permissions: ['training.manage'] };
  const staff = { sub: 'employee', email: 'employee@example.test' };
  const other = { sub: 'colleague' };
  const third = { sub: 'third' };
  const send = (path, body, claims = staff, method = 'POST') =>
    get(path, claims, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const enroll = (courseId, claims = staff) => send('/enrollments', { courseId }, claims);
  const decide = (id, body, claims) =>
    send('/enrollments/' + id + '/status', body, claims, 'PATCH');
  const course = { code: 'drill-1', title: 'Drill', capacity: 2, deliveryMode: 'Field' };

  assert.equal((await send('/courses', course)).status, 403);
  assert.equal((await send('/courses', { ...course, capacity: 1.5 }, hr)).status, 400);
  assert.equal((await send('/courses', { ...course, deliveryMode: 'Radio' }, hr)).status, 400);
  assert.equal((await send('/courses', { ...course, code: 'bad code' }, hr)).status, 400);
  const created = await send('/courses', { ...course, status: 'ARCHIVED', createdBy: 'x' }, hr);
  assert.equal(created.status, 201);
  const item = await created.json();
  assert.equal(item.code, 'DRILL-1');
  assert.equal(item.status, 'ACTIVE');
  assert.equal(item.createdBy, 'manager');
  assert.equal((await send('/courses', course, hr)).status, 409);

  assert.equal((await get('/enrollments', staff)).status, 403);
  assert.equal((await enroll('missing')).status, 404);
  const first = await send('/enrollments', { courseId: item.id, userId: 'manager' });
  assert.equal(first.status, 201);
  const seat = await first.json();
  assert.equal(seat.userId, 'employee');
  assert.equal(seat.courseTitle, 'Drill');
  assert.equal((await enroll(item.id)).status, 409);

  // Two people race for the final seat: exactly one succeeds.
  const race = await Promise.all([enroll(item.id, other), enroll(item.id, third)]);
  assert.deepEqual(race.map((r) => r.status).sort(), [201, 409]);
  const winner = await race.find((r) => r.ok).json();
  const courses = await (await get('/courses', staff)).json();
  assert.equal(courses.data.find((c) => c.id === item.id).enrolledCount, 2);

  assert.equal((await decide(seat.id, { status: 'COMPLETED' }, staff)).status, 403);
  assert.equal((await decide(seat.id, { status: 'WITHDRAWN' }, other)).status, 404);
  assert.equal((await decide(seat.id, { status: 'WITHDRAWN' }, hr)).status, 403);
  assert.equal((await decide(seat.id, { status: 'COMPLETED', score: 101 }, hr)).status, 400);
  assert.equal((await decide(seat.id, { status: 'ENROLLED' }, hr)).status, 400);
  const completions = await Promise.all([
    decide(seat.id, { status: 'COMPLETED', score: 75 }, hr),
    decide(seat.id, { status: 'COMPLETED', score: 90 }, hr),
  ]);
  assert.deepEqual(completions.map((r) => r.status).sort(), [200, 409]);
  const done = await (await get('/enrollments/me', staff)).json();
  assert.equal(done.data[0].status, 'COMPLETED');
  assert.equal(done.data[0].completedBy, 'manager@example.test');
  assert.equal((await decide(seat.id, { status: 'WITHDRAWN' }, staff)).status, 409);

  // Completion frees the seat, so another enrolment fits; a manager cannot complete their own.
  const own = await (await enroll(item.id, hr)).json();
  assert.equal((await decide(own.id, { status: 'COMPLETED' }, hr)).status, 403);
  assert.equal(
    (
      await decide(
        winner.id,
        { status: 'WITHDRAWN' },
        winner.userId === 'colleague' ? other : third,
      )
    ).status,
    200,
  );

  const roster = await (
    await get('/enrollments?courseId=' + item.id + '&status=ENROLLED', hr)
  ).json();
  assert.equal(roster.meta.total, 1);
  assert.equal((await get('/enrollments/me?limit=101', staff)).status, 400);

  assert.equal(
    (await send('/courses/' + item.id, { status: 'ARCHIVED' }, staff, 'PATCH')).status,
    403,
  );
  assert.equal((await send('/courses/' + item.id, { status: 'DELETED' }, hr, 'PATCH')).status, 400);
  assert.equal((await send('/courses/missing', { status: 'ARCHIVED' }, hr, 'PATCH')).status, 404);
  assert.equal(
    (await send('/courses/' + item.id, { status: 'ARCHIVED' }, hr, 'PATCH')).status,
    200,
  );
  assert.equal((await enroll(item.id, other)).status, 409);
  const visible = await (await get('/courses?status=ALL', staff)).json();
  assert.ok(!visible.data.some((c) => c.id === item.id));
  const archived = await (await get('/courses?status=ALL', hr)).json();
  assert.equal(archived.data.find((c) => c.id === item.id).status, 'ARCHIVED');

  const recorded = await db.query(
    'SELECT action,actor,owner,reference,title,delivered FROM training_events ORDER BY sequence',
  );
  assert.deepEqual(
    recorded.map((e) => e.action),
    [
      'course_created',
      'enrolled',
      'enrolled',
      'completed',
      'enrolled',
      'withdrawn',
      'course_archived',
    ],
  );
  assert.ok(recorded.every((e) => e.delivered === null));
  const completion = recorded.find((e) => e.action === 'completed');
  assert.deepEqual(
    { ...completion, delivered: undefined },
    {
      action: 'completed',
      actor: 'manager',
      owner: 'employee',
      reference: seat.id,
      title: 'Training DRILL-1 completed',
      delivered: undefined,
    },
  );
  assert.equal(recorded[0].owner, null);
  assert.equal(recorded[0].reference, 'DRILL-1');
});
