import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fixture } from './test-helper.js';
import { finance } from './dist/finance.js';
import { database } from './dist/platform.js';
test('invoices match delivered orders and pass through three different people', async (t) => {
  const key = 'internal'.repeat(5);
  // A stand-in Procurement: one order with 8 of 10 units delivered at 1,500 each.
  const order = {
    id: 'po1',
    reference: 'PO-1',
    status: 'PARTIAL',
    quantity: 10,
    received: 8,
    unitPrice: 1500,
    supplierId: 's1',
    supplierCode: 'ACME',
    supplierName: 'Acme',
    description: 'Boots',
    unit: 'pair',
  };
  const server = createServer((req, res) => {
    const path = req.url.replace('/api/v1/internal/', '');
    const body = path === 'orders' ? [order] : path === 'orders/po1' ? order : null;
    if (req.headers['x-internal-service-key'] !== key) res.writeHead(403).end();
    else if (!body) res.writeHead(404).end('{}');
    else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  process.env.PROCUREMENT_SERVICE_URL = 'http://127.0.0.1:' + server.address().port + '/api/v1';
  process.env.INTERNAL_SERVICE_KEY = key;
  const get = await fixture(t, finance, key);
  const db = await database(finance, process.env.TEST_DATABASE_URL ?? '').initialize();
  t.after(() => db.destroy());
  const clerk = {
    sub: 'clerk',
    email: 'clerk@example.test',
    permissions: ['finance.manage', 'finance.pay'],
  };
  const clerk2 = { ...clerk, sub: 'clerk2', email: 'clerk2@example.test' };
  const manager = {
    sub: 'manager',
    email: 'manager@example.test',
    permissions: ['finance.manage', 'finance.approve'],
  };
  const staff = { sub: 'employee' };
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
  const today = new Date().toISOString().slice(0, 10);
  const year = (d) =>
    Number(d.slice(5, 7)) >= 7 ? Number(d.slice(0, 4)) : Number(d.slice(0, 4)) - 1;

  // Cost centres and budgets belong to managers.
  assert.equal(
    (await send('/cost-centres', { code: 'log', name: 'Logistics' }, clerk)).status,
    403,
  );
  const centre = await json(
    await send('/cost-centres', { code: 'log', name: 'Logistics' }, manager),
  );
  assert.equal(centre.code, 'LOG');
  assert.equal((await send('/cost-centres', { code: 'LOG', name: 'Again' }, manager)).status, 409);
  const budget = (amount, fiscalYear = year(today)) =>
    send('/budgets', { costCentreId: centre.id, fiscalYear, amount }, manager, 'PUT');
  assert.equal(
    (
      await send(
        '/budgets',
        { costCentreId: centre.id, fiscalYear: year(today), amount: 1 },
        clerk,
        'PUT',
      )
    ).status,
    403,
  );
  await json(await budget(10000));
  const invoice = (body, claims = clerk) =>
    send(
      '/invoices',
      {
        orderId: 'po1',
        invoiceDate: today,
        quantity: 5,
        unitPrice: 1500,
        costCentreId: centre.id,
        ...body,
      },
      claims,
    );
  assert.equal((await invoice({ invoiceNumber: 'A-1', costCentreId: undefined })).status, 400);
  // A date in last fiscal year has no budget.
  const lastYear = new Date(Date.now() - 366 * 864e5).toISOString().slice(0, 10);
  assert.equal((await invoice({ invoiceNumber: 'A-1', invoiceDate: lastYear })).status, 409);

  assert.equal((await get('/billable-orders', staff)).status, 403);
  assert.equal((await json(await get('/billable-orders', clerk)))[0].uninvoiced, 8);
  assert.equal((await invoice({ invoiceNumber: 'A-1' }, staff)).status, 403);
  assert.equal((await invoice({ invoiceNumber: 'A-1', orderId: 'nope' })).status, 400);
  assert.equal((await invoice({ invoiceNumber: 'A-1', invoiceDate: '2999-01-01' })).status, 400);
  assert.equal((await invoice({ invoiceNumber: 'A-1', quantity: 9 })).status, 409);

  // Two invoices racing for the same delivered units: only one fits.
  const race = await Promise.all([
    invoice({ invoiceNumber: 'A-1' }),
    invoice({ invoiceNumber: 'A-2' }, clerk2),
  ]);
  assert.deepEqual(race.map((r) => r.status).sort(), [201, 409]);
  const first = await race.find((r) => r.ok).json();
  assert.deepEqual([first.match, first.amount, first.status], ['MATCHED', 7500, 'RECORDED']);
  assert.equal((await invoice({ invoiceNumber: first.invoiceNumber, quantity: 1 })).status, 409);
  // Rejecting an invoice releases what it reserved.
  const small = await json(await invoice({ invoiceNumber: 'R-1', quantity: 1 }));
  await json(await send('/invoices/' + small.id, { status: 'REJECTED' }, manager, 'PATCH'));
  // 7,500 of the 10,000 budget is reserved; 4,800 more does not fit until the budget rises.
  assert.equal((await invoice({ invoiceNumber: 'B-1', quantity: 3, unitPrice: 1600 })).status, 409);
  assert.equal((await budget(7000)).status, 409);
  await json(await budget(15000));
  const odd = await json(await invoice({ invoiceNumber: 'B-1', quantity: 3, unitPrice: 1600 }));
  assert.equal(odd.costCentreCode, 'LOG');
  assert.equal((await budget(12000)).status, 409);
  assert.deepEqual([odd.match, odd.amount], ['EXCEPTION', 4800]);
  assert.equal((await invoice({ invoiceNumber: 'C-1', quantity: 1 })).status, 409);
  assert.equal((await json(await get('/billable-orders', clerk))).length, 0);

  // Approval: not by the recorder; price exceptions need a reason.
  const decide = (id, body, claims) => send('/invoices/' + id, body, claims, 'PATCH');
  const recorder = first.recordedBy === 'clerk' ? clerk : clerk2;
  const other = recorder === clerk ? clerk2 : clerk;
  assert.equal((await decide(first.id, { status: 'APPROVED' }, other)).status, 403);
  const queue = await json(await get('/invoices/pending', manager));
  assert.equal(queue.data[0].id, odd.id);
  assert.equal((await decide(odd.id, { status: 'APPROVED' }, manager)).status, 400);
  await json(await decide(odd.id, { status: 'APPROVED', comments: 'Agreed price rise' }, manager));
  await json(await decide(first.id, { status: 'APPROVED' }, manager));
  assert.equal((await decide(first.id, { status: 'REJECTED' }, manager)).status, 409);

  // Payment: neither the recorder nor the approver, and only once.
  const pay = (id, claims) =>
    decide(id, { status: 'PAID', paymentReference: 'TRX-' + id.slice(0, 4) }, claims);
  assert.equal((await pay(first.id, recorder)).status, 403);
  assert.equal((await pay(first.id, { ...manager, permissions: ['finance.pay'] })).status, 403);
  assert.equal((await decide(first.id, { status: 'PAID' }, other)).status, 400);
  const payable = await json(await get('/invoices/payable', other));
  assert.ok(payable.data.some((i) => i.id === first.id));
  assert.ok(!payable.data.some((i) => i.recordedBy === other.sub));
  const paid = await json(await pay(first.id, other));
  assert.deepEqual([paid.status, paid.paidBy], ['PAID', other.sub]);
  assert.equal((await pay(first.id, other)).status, 409);

  // The recorder of the exception invoice cannot pay it either.
  const extra = odd.recordedBy === 'clerk' ? clerk : clerk2;
  assert.equal((await pay(odd.id, extra)).status, 403);
  const report = await json(await get('/budgets?fiscalYear=' + year(today), clerk));
  const line = report.data.find((b) => b.code === 'LOG');
  assert.deepEqual(
    [line.amount, line.committed, line.spent, line.available],
    [15000, 4800, 7500, 2700],
  );
  // A cost centre can be closed to new invoices.
  const closed = await json(
    await send('/cost-centres/' + centre.id, { active: false }, manager, 'PATCH'),
  );
  assert.equal(closed.active, false);
  const summary = await json(await get('/summary', manager));
  assert.equal(summary.byStatus.find((s) => s.status === 'PAID').amount, 7500);
  const events = await db.query('SELECT action,owner FROM finance_events ORDER BY sequence');
  assert.deepEqual(
    events
      .map((e) => e.action)
      .filter(
        (a) => a.startsWith('invoice_') && a !== 'invoice_recorded' && a !== 'invoice_exception',
      ),
    ['invoice_rejected', 'invoice_approved', 'invoice_approved', 'invoice_paid'],
  );
});
