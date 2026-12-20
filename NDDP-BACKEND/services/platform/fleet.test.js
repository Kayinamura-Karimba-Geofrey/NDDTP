import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './test-helper.js';
import { fleet } from './dist/fleet.js';
import { database } from './dist/platform.js';
test('fleet bookings never overlap and trips follow their lifecycle', async (t) => {
  const get = await fixture(t, fleet, 'internal'.repeat(5));
  const db = await database(fleet, process.env.TEST_DATABASE_URL ?? '').initialize();
  t.after(() => db.destroy());
  const manager = { sub: 'manager', email: 'manager@example.test', permissions: ['fleet.manage'] };
  const second = { ...manager, sub: 'manager2', email: 'manager2@example.test' };
  const staff = { sub: 'employee', email: 'employee@example.test' };
  const other = { sub: 'colleague', email: 'colleague@example.test' };
  const send = (path, body, claims = manager, method = 'POST') =>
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
  const car = (fleetNumber, registration, seats) => ({
    fleetNumber,
    registration,
    type: 'Pickup',
    make: 'Toyota',
    model: 'Hilux',
    year: 2023,
    seats,
    odometer: 1000,
  });

  assert.equal((await send('/vehicles', car('V1', 'R1', 4), staff)).status, 403);
  assert.equal((await send('/vehicles', { ...car('V1', 'R1', 4), year: 1800 })).status, 400);
  const pickup = await json(await send('/vehicles', car('v1', 'rab001', 4)));
  const bus = await json(await send('/vehicles', car('V2', 'RAB002', 30)));
  assert.deepEqual([pickup.fleetNumber, pickup.registration], ['V1', 'RAB001']);
  assert.equal((await send('/vehicles', car('V3', 'RAB001', 4))).status, 409);
  assert.equal((await get('/vehicles', staff)).status, 403);

  // Trip requests: validation, then the queue excludes the manager's own trips.
  const trip = (startAt, endAt, claims = staff, passengers = 2) =>
    send(
      '/trips',
      { purpose: 'Site visit', destination: 'Huye', passengers, startAt, endAt },
      claims,
    );
  assert.equal((await trip(at(-1), at(2))).status, 400);
  assert.equal((await trip(at(3), at(2))).status, 400);
  assert.equal((await trip(at(1), at(24 * 31 + 2))).status, 400);
  assert.equal((await trip('tomorrow', at(2))).status, 400);
  const first = await json(await trip(at(10), at(14)));
  const overlapping = await json(await trip(at(12), at(16), other));
  const big = await json(await trip(at(12), at(16), other, 10));
  const own = await json(await trip(at(30), at(31), manager));
  assert.equal(first.status, 'PENDING');
  const queue = await json(await get('/trips/pending', manager));
  assert.ok(queue.data.some((r) => r.id === first.id));
  assert.ok(!queue.data.some((r) => r.id === own.id));
  assert.equal((await get('/trips/pending', staff)).status, 403);

  const decide = (id, body, claims = manager) => send('/trips/' + id, body, claims, 'PATCH');
  const approve = (id, vehicleId, claims = manager) =>
    decide(id, { status: 'APPROVED', vehicleId, driver: 'Driver One' }, claims);
  assert.equal((await approve(first.id, pickup.id, staff)).status, 403);
  assert.equal((await approve(first.id, pickup.id, other)).status, 404);
  assert.equal((await approve(own.id, pickup.id)).status, 403);
  assert.equal((await decide(first.id, { status: 'APPROVED', vehicleId: pickup.id })).status, 400);
  assert.equal((await approve(big.id, pickup.id)).status, 409);

  // Two managers booking one vehicle for overlapping trips at once: exactly one wins.
  const race = await Promise.all([
    approve(first.id, pickup.id),
    approve(overlapping.id, pickup.id, second),
  ]);
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
  const loser = race[0].ok ? overlapping : first;
  const free = await json(
    await get(
      '/vehicles/available?startAt=' +
        encodeURIComponent(loser.startAt) +
        '&endAt=' +
        encodeURIComponent(loser.endAt) +
        '&seats=2',
      manager,
    ),
  );
  assert.ok(!free.some((v) => v.id === pickup.id));
  assert.ok(free.some((v) => v.id === bus.id));
  await json(await approve(loser.id, bus.id));
  // The bus now carries the other trip, so the overlapping large trip cannot have it either.
  assert.equal((await approve(big.id, bus.id, second)).status, 409);
  const [overlaps] = await db.query(
    `SELECT count(*)::int AS n FROM fleet_trips a JOIN fleet_trips b ON a."vehicleId"=b."vehicleId" AND a.id<b.id
 WHERE a.status='APPROVED' AND b.status='APPROVED' AND a."startAt"<b."endAt" AND a."endAt">b."startAt"`,
  );
  assert.equal(overlaps.n, 0);

  // Maintenance blocks the vehicle and cannot overlap an approved trip.
  const winner = race[0].ok ? first : overlapping;
  const service = (startAt, endAt, vehicleId = pickup.id) =>
    send('/maintenance', { vehicleId, kind: 'SERVICE', description: 'Oil change', startAt, endAt });
  assert.equal((await service(winner.startAt, winner.endAt)).status, 409);
  assert.equal(
    (
      await send('/maintenance', {
        vehicleId: pickup.id,
        kind: 'WASH',
        description: 'x',
        startAt: at(40),
        endAt: at(41),
      })
    ).status,
    400,
  );
  const oil = await json(await service(at(40), at(44)));
  assert.equal(oil.status, 'SCHEDULED');
  const later = await json(await trip(at(41), at(42)));
  assert.equal((await approve(later.id, pickup.id)).status, 409);
  assert.equal(
    (await send('/vehicles/' + pickup.id, { status: 'RETIRED' }, manager, 'PATCH')).status,
    409,
  );
  await json(
    await send('/maintenance/' + oil.id, { status: 'COMPLETED', cost: 85000 }, manager, 'PATCH'),
  );
  assert.equal(
    (await send('/maintenance/' + oil.id, { status: 'CANCELLED' }, manager, 'PATCH')).status,
    409,
  );
  await json(await approve(later.id, pickup.id));

  // Completion updates the odometer, which never runs backwards.
  assert.equal((await decide(winner.id, { status: 'COMPLETED' })).status, 400);
  assert.equal((await decide(winner.id, { status: 'COMPLETED', endOdometer: 999 })).status, 409);
  const done = await json(await decide(winner.id, { status: 'COMPLETED', endOdometer: 1180 }));
  assert.deepEqual([done.status, done.startOdometer, done.endOdometer], ['COMPLETED', 1000, 1180]);
  assert.equal(
    (await decide(winner.id, { status: 'CANCELLED' }, winner.userId === 'employee' ? staff : other))
      .status,
    409,
  );
  assert.equal(
    (await send('/fuel', { vehicleId: pickup.id, litres: 40.5, cost: 70000, odometer: 1100 }))
      .status,
    409,
  );
  assert.equal(
    (await send('/fuel', { vehicleId: pickup.id, litres: 40.555, cost: 70000, odometer: 1200 }))
      .status,
    400,
  );
  await json(
    await send('/fuel', { vehicleId: pickup.id, litres: 40.5, cost: 70000, odometer: 1200 }),
  );
  const fuel = await json(await get('/fuel?vehicleId=' + pickup.id, manager));
  assert.deepEqual([fuel.data[0].litres, fuel.data[0].cost], [40.5, 70000]);
  const [{ odometer }] = await db.query('SELECT odometer FROM fleet_vehicles WHERE id=$1', [
    pickup.id,
  ]);
  assert.equal(odometer, 1200);

  // Requesters cancel their own trips before departure, including approved ones.
  assert.equal((await decide(later.id, { status: 'CANCELLED' }, other)).status, 404);
  const cancelled = await json(await decide(later.id, { status: 'CANCELLED' }, staff));
  assert.equal(cancelled.status, 'CANCELLED');
  const mine = await json(await get('/trips/me', staff));
  assert.ok(mine.data.every((r) => r.userId === 'employee'));
  await json(
    await decide(own.id, { status: 'REJECTED', comments: 'Use public transport' }, second),
  );
  await db.query(`UPDATE fleet_trips SET "startAt"=now()-interval '1 hour' WHERE id=$1`, [big.id]);
  assert.equal((await decide(big.id, { status: 'CANCELLED' }, other)).status, 409);

  const recorded = await db.query('SELECT action,owner FROM fleet_events ORDER BY sequence');
  assert.ok(recorded.some((e) => e.action === 'trip_completed' && e.owner));
  assert.ok(
    recorded
      .filter((e) => /^(maintenance|fuel|vehicle)_/.test(e.action))
      .every((e) => e.owner === null),
  );
});
