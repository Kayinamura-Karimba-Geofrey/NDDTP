import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fixture } from './test-helper.js';
import { procurement } from './dist/procurement.js';
import { database } from './dist/platform.js';
test('procurement separates duties, limits deliveries and queues stock for Inventory', async (t) => {
  const key = 'internal'.repeat(5);
  // A stand-in Inventory with one active item, one active and one closed warehouse.
  let inventoryUp = true;
  const records = {
    'items/boots': { id: 'boots', code: 'BOOT', name: 'Boots', unit: 'pair', status: 'ACTIVE' },
    'items/old': { id: 'old', code: 'OLD', name: 'Old', unit: 'each', status: 'RETIRED' },
    'warehouses/north': { id: 'north', code: 'NORTH', status: 'ACTIVE' },
    'warehouses/closed': { id: 'closed', code: 'SHUT', status: 'CLOSED' },
  };
  const server = createServer((req, res) => {
    const path = req.url.replace('/api/v1/internal/', '');
    if (!inventoryUp || req.headers['x-internal-service-key'] !== key) res.writeHead(503).end();
    else if (!records[path]) res.writeHead(404).end('{}');
    else
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(records[path]));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  process.env.INVENTORY_SERVICE_URL = 'http://127.0.0.1:' + server.address().port + '/api/v1';
  process.env.INTERNAL_SERVICE_KEY = key;
  const get = await fixture(t, procurement, key);
  const db = await database(procurement, process.env.TEST_DATABASE_URL ?? '').initialize();
  t.after(() => db.destroy());
  const officer = {
    sub: 'officer',
    email: 'officer@example.test',
    permissions: ['procurement.manage'],
  };
  const buyer2 = { ...officer, sub: 'officer2', email: 'officer2@example.test' };
  const approver = {
    sub: 'approver',
    email: 'approver@example.test',
    permissions: ['procurement.approve'],
  };
  const keeper = {
    sub: 'keeper',
    email: 'keeper@example.test',
    permissions: ['procurement.receive'],
  };
  const staff = { sub: 'employee', email: 'employee@example.test' };
  const send = (path, body, claims, method = 'POST') =>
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
    (await send('/suppliers', { code: 'S1', name: 'A', contact: 'x' }, staff)).status,
    403,
  );
  const supplier = await json(
    await send('/suppliers', { code: 'acme', name: 'Acme', contact: 'acme@example.test' }, officer),
  );
  assert.equal(supplier.code, 'ACME');
  assert.equal(
    (await send('/suppliers', { code: 'ACME', name: 'B', contact: 'y' }, officer)).status,
    409,
  );

  // Requisitions: stock items take name and unit from Inventory.
  const want = (body, claims = staff) =>
    send(
      '/requisitions',
      { quantity: 10, estimatedPrice: 25000, justification: 'Field kit', ...body },
      claims,
    );
  assert.equal((await want({ itemId: 'missing' })).status, 400);
  assert.equal((await want({ itemId: 'old' })).status, 409);
  assert.equal((await want({})).status, 400);
  inventoryUp = false;
  assert.equal((await want({ itemId: 'boots' })).status, 503);
  inventoryUp = true;
  const boots = await json(await want({ itemId: 'boots', description: 'ignored' }));
  assert.deepEqual(
    [boots.description, boots.unit, boots.itemCode, Number(boots.estimatedTotal)],
    ['Boots', 'pair', 'BOOT', 250000],
  );
  const service = await json(
    await want({ description: 'Generator repair', quantity: 1, unit: 'job' }),
  );
  const own = await json(await want({ description: 'Laptop', quantity: 1 }, approver));
  assert.equal((await get('/requisitions/pending', staff)).status, 403);
  const queue = await json(await get('/requisitions/pending', approver));
  assert.ok(queue.data.some((r) => r.id === boots.id) && !queue.data.some((r) => r.id === own.id));

  const decide = (id, body, claims) => send('/requisitions/' + id, body, claims, 'PATCH');
  assert.equal((await decide(boots.id, { status: 'APPROVED' }, officer)).status, 404);
  assert.equal((await decide(own.id, { status: 'APPROVED' }, approver)).status, 403);
  const approved = await json(
    await decide(boots.id, { status: 'APPROVED', comments: 'OK' }, approver),
  );
  assert.equal(approved.approvedBy, 'approver');
  assert.equal((await decide(boots.id, { status: 'REJECTED' }, approver)).status, 409);
  await json(await decide(service.id, { status: 'APPROVED' }, approver));

  // Orders: the buyer is neither requester nor approver; one open order per requisition.
  const order = (body, claims = officer) =>
    send(
      '/orders',
      { requisitionId: boots.id, supplierId: supplier.id, unitPrice: 24000, ...body },
      claims,
    );
  assert.equal((await order({}, keeper)).status, 403);
  assert.equal((await order({ requisitionId: own.id })).status, 409);
  const twoBuyers = await Promise.all([order({}), order({}, buyer2)]);
  assert.deepEqual(twoBuyers.map((r) => r.status).sort(), [201, 409]);
  const po = await twoBuyers.find((r) => r.ok).json();
  assert.deepEqual(
    [po.status, po.quantity, Number(po.total), po.requesterId],
    ['ISSUED', 10, 240000, 'employee'],
  );
  const buyer = po.issuedBy === 'officer' ? officer : buyer2;
  const mine = await json(await get('/requisitions/me', staff));
  assert.deepEqual(
    [
      mine.data.find((r) => r.id === boots.id).status,
      mine.data.find((r) => r.id === boots.id).orderReference,
    ],
    ['ORDERED', po.reference],
  );

  // Receiving: someone other than the buyer, never more than ordered, into an open warehouse.
  const receive = (body, claims = keeper) => send('/orders/' + po.id + '/receipts', body, claims);
  assert.equal((await receive({ quantity: 1, warehouseId: 'north' }, staff)).status, 403);
  assert.equal(
    (
      await receive(
        { quantity: 1, warehouseId: 'north' },
        { ...buyer, permissions: ['procurement.receive'] },
      )
    ).status,
    403,
  );
  assert.equal((await receive({ quantity: 1 })).status, 400);
  assert.equal((await receive({ quantity: 1, warehouseId: 'closed' })).status, 409);
  assert.equal((await receive({ quantity: 11, warehouseId: 'north' })).status, 409);
  const deliveries = await Promise.all([
    receive({ quantity: 6, warehouseId: 'north' }),
    receive({ quantity: 6, warehouseId: 'north' }),
  ]);
  assert.deepEqual(deliveries.map((r) => r.status).sort(), [201, 409]);
  const partial = await (await get('/orders', keeper)).json();
  assert.equal(partial.data.find((o) => o.id === po.id).status, 'PARTIAL');
  assert.equal(
    (await send('/orders/' + po.id, { status: 'CANCELLED' }, officer, 'PATCH')).status,
    409,
  );
  const full = await json(
    await receive({ quantity: 4, warehouseId: 'north', note: 'Second load' }),
  );
  assert.deepEqual([full.status, full.received], ['RECEIVED', 10]);
  assert.equal((await receive({ quantity: 1, warehouseId: 'north' })).status, 409);
  assert.equal((await json(await get('/orders/' + po.id + '/receipts', keeper))).length, 2);

  // Non-stock purchases need no warehouse and are not forwarded.
  const servicePo = await json(await order({ requisitionId: service.id }, buyer));
  await json(await send('/orders/' + servicePo.id + '/receipts', { quantity: 1 }, keeper));
  // A cancelled order returns the requisition to the approved queue.
  const spare = await json(await want({ description: 'Tent', quantity: 2 }));
  await json(await decide(spare.id, { status: 'APPROVED' }, approver));
  const tentPo = await json(await order({ requisitionId: spare.id }));
  await json(await send('/orders/' + tentPo.id, { status: 'CANCELLED' }, officer, 'PATCH'));
  const reopened = await json(await get('/requisitions?status=APPROVED', officer));
  assert.ok(reopened.data.some((r) => r.id === spare.id));
  await json(await order({ requisitionId: spare.id }));

  const queued = await db.query(
    'SELECT action,owner,payload FROM procurement_events WHERE payload IS NOT NULL ORDER BY sequence',
  );
  assert.deepEqual(
    queued.map((e) => [e.payload.itemId, e.payload.warehouseId, e.payload.quantity]),
    [
      ['boots', 'north', 6],
      ['boots', 'north', 4],
    ],
  );
  assert.ok(queued.every((e) => e.owner === 'employee' && e.payload.reference === po.reference));
  assert.ok(!JSON.stringify(queued).includes('Field kit'));
});
