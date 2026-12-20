import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './test-helper.js';
import { inventory } from './dist/inventory.js';
import { database } from './dist/platform.js';
test('inventory movements never go negative, requests issue stock atomically', async (t) => {
  const get = await fixture(t, inventory, 'internal'.repeat(5));
  const db = await database(inventory, process.env.TEST_DATABASE_URL ?? '').initialize();
  t.after(() => db.destroy());
  const keeper = {
    sub: 'keeper',
    email: 'keeper@example.test',
    permissions: ['inventory.read', 'inventory.manage'],
  };
  const second = { ...keeper, sub: 'keeper2', email: 'keeper2@example.test' };
  const viewer = { sub: 'viewer', permissions: ['inventory.read'] };
  const staff = { sub: 'employee', email: 'employee@example.test' };
  const other = { sub: 'colleague' };
  const send = (path, body, claims = keeper, method = 'POST') =>
    get(path, claims, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const json = async (response) => {
    assert.ok(response.ok, response.status + ' ' + (await response.clone().text()));
    return response.json();
  };

  assert.equal(
    (await send('/warehouses', { code: 'W1', name: 'A', location: 'X' }, staff)).status,
    403,
  );
  const north = await json(
    await send('/warehouses', { code: 'north', name: 'North', location: 'Musanze' }),
  );
  const south = await json(
    await send('/warehouses', { code: 'SOUTH', name: 'South', location: 'Huye' }),
  );
  assert.equal(north.code, 'NORTH');
  assert.equal(
    (await send('/warehouses', { code: 'NORTH', name: 'B', location: 'Y' })).status,
    409,
  );
  assert.equal(
    (await send('/items', { code: 'BOOT', name: 'Boots', unit: 'pair', reorderLevel: -1 })).status,
    400,
  );
  const boots = await json(
    await send('/items', { code: 'boot', name: 'Boots', unit: 'pair', reorderLevel: 10 }),
  );
  assert.ok((await json(await get('/items', staff))).some((i) => i.id === boots.id));

  const movement = (body, claims = keeper) =>
    send('/movements', { itemId: boots.id, ...body }, claims);
  assert.equal(
    (await movement({ kind: 'RECEIPT', quantity: 5, toWarehouseId: north.id }, viewer)).status,
    403,
  );
  assert.equal(
    (await movement({ kind: 'RECEIPT', quantity: 0, toWarehouseId: north.id })).status,
    400,
  );
  assert.equal((await movement({ kind: 'MAGIC', quantity: 1 })).status, 400);
  assert.equal(
    (
      await movement({
        kind: 'TRANSFER',
        quantity: 1,
        fromWarehouseId: north.id,
        toWarehouseId: north.id,
      })
    ).status,
    400,
  );
  assert.equal(
    (await movement({ kind: 'ADJUSTMENT', delta: 3, warehouseId: north.id })).status,
    400,
  );
  const receipt = await json(
    await movement({ kind: 'RECEIPT', quantity: 12, toWarehouseId: north.id, note: 'Delivery' }),
  );
  assert.deepEqual([receipt.kind, receipt.toWarehouse, receipt.quantity], ['RECEIPT', 'NORTH', 12]);
  assert.equal(
    (await movement({ kind: 'ISSUE', quantity: 13, fromWarehouseId: north.id })).status,
    409,
  );

  // Concurrent transfers in opposite directions neither deadlock nor overdraw.
  await json(await movement({ kind: 'RECEIPT', quantity: 4, toWarehouseId: south.id }));
  const crossing = await Promise.all([
    movement({
      kind: 'TRANSFER',
      quantity: 10,
      fromWarehouseId: north.id,
      toWarehouseId: south.id,
    }),
    movement(
      { kind: 'TRANSFER', quantity: 4, fromWarehouseId: south.id, toWarehouseId: north.id },
      second,
    ),
    movement({ kind: 'ISSUE', quantity: 8, fromWarehouseId: north.id }, second),
  ]);
  const [{ sum }] = await db.query(
    'SELECT sum(quantity)::int AS sum FROM inventory_stock WHERE "itemId"=$1',
    [boots.id],
  );
  const issued = crossing[2].ok ? 8 : 0;
  assert.equal(sum, 16 - issued);
  assert.ok(crossing.some((r) => r.ok));
  const [negative] = await db.query(
    'SELECT count(*)::int AS n FROM inventory_stock WHERE quantity<0',
  );
  assert.equal(negative.n, 0);

  // Stock levels and the low-stock flag.
  assert.equal((await get('/stock-levels', staff)).status, 403);
  const levels = await json(await get('/stock-levels', viewer));
  const level = levels.data.find((l) => l.id === boots.id);
  assert.equal(level.total, 16 - issued);
  assert.equal(level.low, 16 - issued < 10);
  assert.equal(
    level.warehouses.reduce((total, w) => total + w.quantity, 0),
    16 - issued,
  );
  // A stock count empties both stores.
  for (const w of level.warehouses) {
    const adjust = await json(
      await movement({
        kind: 'ADJUSTMENT',
        delta: -w.quantity,
        warehouseId: w.warehouseId,
        note: 'Count',
      }),
    );
    assert.equal(adjust.kind, 'ADJUSTMENT');
  }
  await json(await movement({ kind: 'RECEIPT', quantity: 5, toWarehouseId: north.id }));
  const low = await json(await get('/stock-levels?low=true', viewer));
  assert.ok(low.data.some((l) => l.id === boots.id && l.total === 5 && l.low));

  // Requests: fulfilling issues stock in the same transaction.
  const request = (quantity, claims = staff) =>
    send(
      '/requests',
      { itemId: boots.id, quantity, purpose: 'Field exercise', userId: 'keeper' },
      claims,
    );
  const mine = await json(await request(4));
  assert.deepEqual([mine.userId, mine.status], ['employee', 'PENDING']);
  const big = await json(await request(9, other));
  const own = await json(await request(1, keeper));
  assert.equal((await get('/requests/pending', staff)).status, 403);
  const queue = await json(await get('/requests/pending', keeper));
  assert.ok(!queue.data.some((r) => r.id === own.id));
  const decide = (id, body, claims = keeper) => send('/requests/' + id, body, claims, 'PATCH');
  assert.equal(
    (await decide(mine.id, { status: 'FULFILLED', warehouseId: north.id }, staff)).status,
    403,
  );
  assert.equal(
    (await decide(mine.id, { status: 'FULFILLED', warehouseId: north.id }, other)).status,
    404,
  );
  assert.equal((await decide(own.id, { status: 'FULFILLED', warehouseId: north.id })).status, 403);
  assert.equal((await decide(big.id, { status: 'FULFILLED', warehouseId: north.id })).status, 409);
  const [{ n: before }] = await db.query('SELECT count(*)::int AS n FROM inventory_movements');
  assert.equal((await decide(big.id, { status: 'FULFILLED', warehouseId: south.id })).status, 409);
  const [{ n: after }] = await db.query('SELECT count(*)::int AS n FROM inventory_movements');
  assert.equal(after, before);
  const both = await Promise.all([
    decide(mine.id, { status: 'FULFILLED', warehouseId: north.id }),
    decide(mine.id, { status: 'FULFILLED', warehouseId: north.id }, second),
  ]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const done = await json(await get('/requests/me', staff));
  assert.deepEqual([done.data[0].status, done.data[0].warehouseCode], ['FULFILLED', 'NORTH']);
  const history = await json(await get('/movements?kind=ISSUE&itemId=' + boots.id, viewer));
  assert.equal(history.data[0].requestId, mine.id);
  assert.equal(history.data[0].quantity, 4);
  await json(await decide(big.id, { status: 'REJECTED', comments: 'Insufficient stock' }));
  assert.equal((await decide(own.id, { status: 'CANCELLED' })).status, 200);
  assert.equal((await decide(own.id, { status: 'CANCELLED' })).status, 409);

  // Retired items and closed warehouses accept no new stock or requests.
  await json(await send('/warehouses/' + south.id, { status: 'CLOSED' }, keeper, 'PATCH'));
  assert.equal(
    (await movement({ kind: 'RECEIPT', quantity: 1, toWarehouseId: south.id })).status,
    409,
  );
  await json(await send('/items/' + boots.id, { status: 'RETIRED' }, keeper, 'PATCH'));
  assert.equal((await request(1)).status, 409);
  assert.equal(
    (await movement({ kind: 'RECEIPT', quantity: 1, toWarehouseId: north.id })).status,
    409,
  );
  await json(await movement({ kind: 'ISSUE', quantity: 1, fromWarehouseId: north.id }));

  const recorded = await db.query('SELECT action,owner FROM inventory_events ORDER BY sequence');
  assert.equal(recorded.filter((e) => e.action === 'request_fulfilled').length, 1);
  assert.ok(
    recorded
      .filter((e) => ['receipt', 'issue', 'transfer', 'adjustment'].includes(e.action))
      .every((e) => e.owner === null),
  );
});
test('procurement deliveries are recorded once, even for items retired since', async (t) => {
  const key = 'internal'.repeat(5);
  const get = await fixture(t, inventory, key);
  const keeper = {
    sub: 'keeper',
    email: 'keeper@example.test',
    permissions: ['inventory.read', 'inventory.manage'],
  };
  const send = (path, body, claims = keeper, headers = {}) =>
    get(path, claims, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const json = async (response) => {
    assert.ok(response.ok, response.status + ' ' + (await response.clone().text()));
    return response.json();
  };
  const store = await json(
    await send('/warehouses', { code: 'DOCK', name: 'Dock', location: 'Kigali' }),
  );
  const tent = await json(await send('/items', { code: 'TENT', name: 'Tent', unit: 'each' }));
  const internal = { 'x-internal-service-key': key };
  assert.equal((await get('/internal/items/' + tent.id)).status, 403);
  assert.equal((await get('/internal/items/' + tent.id, {}, { headers: internal })).status, 200);
  assert.equal((await get('/internal/items/nothing', {}, { headers: internal })).status, 404);
  const delivery = {
    receiptId: crypto.randomUUID(),
    reference: 'PO-TEST',
    itemId: tent.id,
    warehouseId: store.id,
    quantity: 7,
    actor: 'keeper',
    actorName: 'keeper@example.test',
  };
  assert.equal((await send('/internal/receipts', delivery)).status, 403);
  await get('/items/' + tent.id, keeper, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'RETIRED' }),
  });
  const twice = await Promise.all([
    send('/internal/receipts', delivery, {}, internal),
    send('/internal/receipts', delivery, {}, internal),
  ]);
  assert.deepEqual(
    twice.map((r) => r.status),
    [201, 201],
  );
  const [a, b] = await Promise.all(twice.map((r) => r.json()));
  assert.equal(a.id, b.id);
  assert.equal(a.note, 'Purchase order PO-TEST');
  const level = (await json(await get('/stock-levels?limit=100', keeper))).data.find(
    (l) => l.id === tent.id,
  );
  assert.equal(level.total, 7);
});
