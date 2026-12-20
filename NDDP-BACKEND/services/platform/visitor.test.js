import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './test-helper.js';
import { visitor } from './dist/visitor.js';
import { database } from './dist/platform.js';
test('visits are approved and admitted by someone other than the host, never for denied people', async (t) => {
  const get = await fixture(t, visitor, 'internal'.repeat(5));
  const db = await database(visitor, process.env.TEST_DATABASE_URL ?? '').initialize();
  t.after(() => db.destroy());
  const guard = { sub: 'guard', email: 'guard@example.test', permissions: ['visitor.manage'] };
  const guard2 = { ...guard, sub: 'guard2', email: 'guard2@example.test' };
  const staff = { sub: 'employee', email: 'employee@example.test' };
  const other = { sub: 'colleague', email: 'colleague@example.test' };
  const send = (path, body, claims = guard, method = 'POST') =>
    get(path, claims, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const json = async (response) => {
    assert.ok(response.ok, response.status + ' ' + (await response.clone().text()));
    return response.json();
  };
  const at = (hours) => new Date(Date.now() + hours * 3_600_000).toISOString();

  // Sites: everyone may list open sites; only security officers add or close them.
  assert.equal(
    (await send('/sites', { code: 'G1', name: 'Gate', location: 'K' }, staff)).status,
    403,
  );
  const site = await json(
    await send('/sites', { code: 'gate-1', name: 'North gate', location: 'Kigali' }),
  );
  assert.equal(site.code, 'GATE-1');
  assert.equal((await send('/sites', { code: 'GATE-1', name: 'x', location: 'y' })).status, 409);
  assert.ok((await json(await get('/sites', staff))).some((s) => s.id === site.id));

  const visit = (body, claims = staff) =>
    send(
      '/visits',
      {
        siteId: site.id,
        visitorName: 'Jean Mugabo',
        organisation: 'Acme Ltd',
        idType: 'NATIONAL_ID',
        idNumber: '1 1990 8 0012345 0 12',
        purpose: 'Contract meeting',
        startAt: at(0.5),
        endAt: at(3),
        ...body,
      },
      claims,
    );
  assert.equal((await visit({ endAt: at(-1), startAt: at(-2) })).status, 400);
  assert.equal((await visit({ idType: 'BADGE' })).status, 400);
  assert.equal((await visit({ endAt: at(24 * 8) })).status, 400);
  const first = await json(await visit({}));
  assert.deepEqual(
    [first.status, first.idNumber, first.denied],
    ['PENDING', '1199080012345012', undefined],
  );
  // Others cannot see or touch someone else's visit; hosts cannot approve their own.
  assert.equal(
    (await send('/visits/' + first.id, { status: 'CANCELLED' }, other, 'PATCH')).status,
    404,
  );
  assert.equal((await get('/visits/pending', staff)).status, 403);
  const own = await json(await visit({ visitorName: 'Guard guest' }, guard));
  const queue = await json(await get('/visits/pending', guard));
  assert.ok(queue.data.some((v) => v.id === first.id));
  assert.ok(!queue.data.some((v) => v.id === own.id));
  assert.equal(
    (await send('/visits/' + own.id, { status: 'APPROVED' }, guard, 'PATCH')).status,
    403,
  );

  // A denied person is refused at approval.
  const denial = await json(
    await send('/denied', {
      idType: 'NATIONAL_ID',
      idNumber: '119908001234501 2',
      name: 'Jean Mugabo',
      reason: 'Previous security incident',
    }),
  );
  assert.equal(
    (
      await send('/denied', {
        idType: 'NATIONAL_ID',
        idNumber: '1199080012345012',
        name: 'Same',
        reason: 'Again',
      })
    ).status,
    409,
  );
  assert.equal(
    (await json(await get('/visits/pending', guard))).data.find((v) => v.id === first.id).denied,
    true,
  );
  assert.equal(
    (await send('/visits/' + first.id, { status: 'APPROVED' }, guard, 'PATCH')).status,
    409,
  );
  // Lifting takes a second officer.
  assert.equal((await send('/denied/' + denial.id, { active: false }, guard, 'PATCH')).status, 403);
  await json(await send('/denied/' + denial.id, { active: false }, guard2, 'PATCH'));
  const approved = await json(
    await send('/visits/' + first.id, { status: 'APPROVED', comments: 'Escort' }, guard, 'PATCH'),
  );
  assert.equal(approved.status, 'APPROVED');
  assert.equal(
    (await send('/visits/' + first.id, { status: 'REJECTED' }, guard, 'PATCH')).status,
    409,
  );

  // Denied after approval: still stopped at the gate.
  const again = await json(
    await send(
      '/denied',
      { idType: 'NATIONAL_ID', idNumber: '1199080012345012', name: 'J', reason: 'New report' },
      guard2,
    ),
  );
  const checkIn = (id, badge, claims = guard) =>
    send('/visits/' + id, { status: 'CHECKED_IN', badge }, claims, 'PATCH');
  assert.equal((await checkIn(first.id, 'B-1')).status, 409);
  await json(await send('/denied/' + again.id, { active: false }, guard, 'PATCH'));
  assert.ok((await json(await get('/visits/arrivals', guard))).data.some((v) => v.id === first.id));
  const inside = await json(await checkIn(first.id, 'b-1'));
  assert.deepEqual([inside.status, inside.badge], ['CHECKED_IN', 'B-1']);

  // A badge is used by one visitor at a time; the host cannot admit their own visitor.
  const second = await json(
    await visit({ visitorName: 'Aline', idNumber: 'PC123456', idType: 'PASSPORT' }, other),
  );
  await json(await send('/visits/' + second.id, { status: 'APPROVED' }, guard2, 'PATCH'));
  assert.equal((await checkIn(second.id, 'B-1', guard2)).status, 409);
  const third = await json(
    await visit({ visitorName: 'Eric', idNumber: 'PC999999', idType: 'PASSPORT' }, guard2),
  );
  await json(await send('/visits/' + third.id, { status: 'APPROVED' }, guard, 'PATCH'));
  assert.equal((await checkIn(third.id, 'B-3', guard2)).status, 403);
  // Not yet due: check-in opens an hour before the visit.
  const later = await json(
    await visit({
      visitorName: 'Later',
      idNumber: 'PC777777',
      idType: 'PASSPORT',
      startAt: at(5),
      endAt: at(6),
    }),
  );
  await json(await send('/visits/' + later.id, { status: 'APPROVED' }, guard, 'PATCH'));
  assert.equal((await checkIn(later.id, 'B-9')).status, 409);
  assert.equal(
    (await send('/visits/' + later.id, { status: 'CANCELLED' }, guard, 'PATCH')).status,
    403,
  );
  await json(await send('/visits/' + later.id, { status: 'CANCELLED' }, staff, 'PATCH'));

  const present = await json(await get('/visits/on-site?siteId=' + site.id, guard));
  assert.deepEqual(
    present.data.map((v) => v.id),
    [first.id],
  );
  const summary = (await json(await get('/summary', guard))).find((s) => s.siteId === site.id);
  assert.equal(summary.onSite, 1);
  const out = await json(
    await send('/visits/' + first.id, { status: 'CHECKED_OUT' }, guard2, 'PATCH'),
  );
  assert.equal(out.status, 'CHECKED_OUT');
  await json(await checkIn(second.id, 'B-1', guard2));
  const mine = await json(await get('/visits/me', staff));
  assert.equal(mine.data.find((v) => v.id === first.id).status, 'CHECKED_OUT');
  assert.ok(!('denied' in mine.data[0]));

  // Audit and notifications carry references only, never names or identity numbers.
  const events = await db.query('SELECT * FROM visitor_events ORDER BY sequence');
  assert.ok(!JSON.stringify(events).includes('1199080012345012'));
  assert.ok(!JSON.stringify(events).includes('Mugabo'));
  assert.deepEqual(
    events.filter((e) => e.reference === first.reference).map((e) => [e.action, e.owner]),
    [
      ['visit_submitted', 'employee'],
      ['visit_approved', 'employee'],
      ['visit_checked_in', 'employee'],
      ['visit_checked_out', 'employee'],
    ],
  );
});
