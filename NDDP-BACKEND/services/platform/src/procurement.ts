import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { randomUUID } from 'node:crypto';
import {
  Access,
  Identity,
  IdentityInfo,
  Service,
  start,
  pagination,
  envelope,
} from './platform.js';
import { enqueue, outboxTable, startOutbox } from './outbox.js';

type Input = Record<string, unknown>;
type QueryParams = Record<string, string>;
const events = 'procurement_events';
// Amounts are whole Rwandan francs. Duties are separated: whoever requests, approves, orders and
// receives a purchase are four different people (a requester may also be the receiver).
const schema = `
CREATE TABLE procurement_suppliers(
 id text PRIMARY KEY,code text UNIQUE NOT NULL,name text NOT NULL,contact text NOT NULL,
 status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED')),"createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE procurement_requisitions(
 id text PRIMARY KEY,reference text UNIQUE NOT NULL,"userId" text NOT NULL,"userName" text NOT NULL,
 description text NOT NULL,"itemId" text,"itemCode" text,unit text NOT NULL,
 quantity integer NOT NULL CHECK (quantity>0),"estimatedPrice" bigint NOT NULL CHECK ("estimatedPrice">=0),
 justification text NOT NULL,
 status text NOT NULL CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED','ORDERED')),
 "approvedBy" text,"approvedByName" text,comments text,"decidedAt" timestamptz,"submittedAt" timestamptz NOT NULL DEFAULT now());
CREATE INDEX procurement_requisition_owner ON procurement_requisitions("userId","submittedAt");
CREATE INDEX procurement_requisition_queue ON procurement_requisitions(status,"submittedAt");
CREATE TABLE procurement_orders(
 id text PRIMARY KEY,reference text UNIQUE NOT NULL,"requisitionId" text NOT NULL REFERENCES procurement_requisitions(id),
 "supplierId" text NOT NULL REFERENCES procurement_suppliers(id),quantity integer NOT NULL CHECK (quantity>0),
 "unitPrice" bigint NOT NULL CHECK ("unitPrice">=0),received integer NOT NULL DEFAULT 0 CHECK (received>=0 AND received<=quantity),
 status text NOT NULL CHECK (status IN ('ISSUED','PARTIAL','RECEIVED','CANCELLED')),
 "issuedBy" text NOT NULL,"issuedByName" text NOT NULL,"issuedAt" timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX procurement_order_open ON procurement_orders("requisitionId") WHERE status<>'CANCELLED';
CREATE INDEX procurement_order_status ON procurement_orders(status,"issuedAt");
CREATE TABLE procurement_receipts(
 sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,id text UNIQUE NOT NULL,
 "orderId" text NOT NULL REFERENCES procurement_orders(id),quantity integer NOT NULL CHECK (quantity>0),
 "warehouseId" text,"warehouseCode" text,note text NOT NULL,"receivedBy" text NOT NULL,"receivedByName" text NOT NULL,
 at timestamptz NOT NULL DEFAULT now());
CREATE INDEX procurement_receipt_order ON procurement_receipts("orderId",sequence);
${outboxTable(events, 'payload jsonb,')}
`;
function text(value: unknown, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new BadRequestException('Invalid or missing text field');
  return value.trim();
}
function whole(value: unknown, message: string, min = 0, max = 1_000_000_000) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new BadRequestException(message);
  return value;
}
type Event = { action: string; reference: string; owner?: string; payload?: Input };
function record(tx: EntityManager, actor: string, event: Event) {
  return enqueue(tx, events, { ...event, actor });
}
// Reads an Inventory record over the private network. Missing records are the caller's error;
// an unreachable Inventory is a temporary failure.
async function inventory(path: string) {
  const base = process.env.INVENTORY_SERVICE_URL;
  if (!base || !process.env.INTERNAL_SERVICE_KEY)
    throw new ServiceUnavailableException('Inventory is not configured');
  let response: Response;
  try {
    response = await fetch(base.replace(/\/$/, '') + '/internal/' + path, {
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
      headers: { 'x-internal-service-key': process.env.INTERNAL_SERVICE_KEY },
    });
  } catch {
    throw new ServiceUnavailableException('Inventory is unavailable; try again');
  }
  if (response.status === 404) throw new BadRequestException('Unknown inventory record');
  if (!response.ok) throw new ServiceUnavailableException('Inventory is unavailable; try again');
  const body = await response.json();
  return (body?.success ? body.data : body) as Record<string, string>;
}
const requisitions = `SELECT r.*,r.quantity*r."estimatedPrice" AS "estimatedTotal",o.id AS "orderId",o.reference AS "orderReference",
 o.status AS "orderStatus",o.received FROM procurement_requisitions r
 LEFT JOIN procurement_orders o ON o."requisitionId"=r.id AND o.status<>'CANCELLED'`;
const orders = `SELECT o.*,o.quantity*o."unitPrice" AS total,r.reference AS "requisitionReference",r.description,r."itemId",
 r."itemCode",r.unit,r."userId" AS "requesterId",r."userName" AS "requesterName",s.code AS "supplierCode",s.name AS "supplierName"
 FROM procurement_orders o JOIN procurement_requisitions r ON r.id=o."requisitionId" JOIN procurement_suppliers s ON s.id=o."supplierId"`;
@Controller()
class Procurement {
  constructor(private db: DataSource) {}
  @Get('suppliers') @Access('procurement.manage') suppliers(@Query('status') status?: string) {
    return this.db.query(
      'SELECT * FROM procurement_suppliers' +
        (status === 'ALL' ? '' : " WHERE status='ACTIVE'") +
        ' ORDER BY name,code',
    );
  }
  @Post('suppliers') @Access('procurement.manage') async createSupplier(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const code = text(body?.code, 32).toUpperCase();
    if (!/^[A-Z0-9_-]+$/.test(code)) throw new BadRequestException('Invalid code');
    return this.db.transaction(async (tx) => {
      const [row] = await tx.query(
        'INSERT INTO procurement_suppliers(id,code,name,contact) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *',
        [randomUUID(), code, text(body.name, 160), text(body.contact, 300)],
      );
      if (!row) throw new ConflictException('Supplier code already exists');
      await record(tx, actor.id, { action: 'supplier_added', reference: code });
      return row;
    });
  }
  @Patch('suppliers/:id') @Access('procurement.manage') editSupplier(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    if (body?.status !== 'ACTIVE' && body?.status !== 'SUSPENDED')
      throw new BadRequestException('Set status to ACTIVE or SUSPENDED');
    return this.db.transaction(async (tx) => {
      const [rows] = await tx.query(
        'UPDATE procurement_suppliers SET status=$2 WHERE id=$1 RETURNING *',
        [id, body.status],
      );
      if (!rows.length) throw new NotFoundException();
      await record(tx, actor.id, {
        action: 'supplier_' + String(body.status).toLowerCase(),
        reference: rows[0].code,
      });
      return rows[0];
    });
  }

  @Get('requisitions/me') @Access('self') mine(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.requisitionList(q, { user: person.id });
  }
  @Get('requisitions/pending') @Access('procurement.approve') pending(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.requisitionList({ ...q, status: 'PENDING' }, { exclude: person.id });
  }
  @Get('requisitions') @Access('procurement.manage') allRequisitions(@Query() q: QueryParams) {
    return this.requisitionList(q, {});
  }
  private async requisitionList(q: QueryParams, by: { user?: string; exclude?: string }) {
    const paging = pagination(q);
    const where =
      ' WHERE ($1::text IS NULL OR r."userId"=$1) AND ($2::text IS NULL OR r.status=$2) AND ($3::text IS NULL OR r."userId"<>$3)';
    const args = [by.user ?? null, q.status || null, by.exclude ?? null];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM procurement_requisitions r' + where,
      args,
    );
    const order = by.user ? ' DESC' : '';
    const rows = await this.db.query(
      requisitions + where + ' ORDER BY r."submittedAt"' + order + ',r.id LIMIT $4 OFFSET $5',
      [...args, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('requisitions') @Access('self') async requisition(
    @Identity() person: IdentityInfo,
    @Body() body: Input,
  ) {
    const quantity = whole(
      body?.quantity,
      'Quantity must be a positive whole number',
      1,
      1_000_000,
    );
    const price = whole(body.estimatedPrice, 'Estimated unit price must be whole francs');
    const justification = text(body.justification, 1000);
    // Stock items take their name and unit from Inventory; other purchases describe themselves.
    let description: string,
      unit: string,
      itemCode: string | null = null;
    const itemId = body.itemId === undefined || body.itemId === '' ? null : text(body.itemId, 64);
    if (itemId) {
      const item = await inventory('items/' + encodeURIComponent(itemId));
      if (item.status !== 'ACTIVE') throw new ConflictException('Item is retired');
      description = item.name;
      unit = item.unit;
      itemCode = item.code;
    } else {
      description = text(body.description, 300);
      unit = body.unit ? text(body.unit, 20) : 'each';
    }
    return this.db.transaction(async (tx) => {
      const id = randomUUID(),
        ref = 'PR-' + id.slice(0, 13).toUpperCase();
      await tx.query(
        `INSERT INTO procurement_requisitions(id,reference,"userId","userName",description,"itemId","itemCode",unit,quantity,"estimatedPrice",justification,status)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'PENDING')`,
        [
          id,
          ref,
          person.id,
          person.email,
          description,
          itemId,
          itemCode,
          unit,
          quantity,
          price,
          justification,
        ],
      );
      await record(tx, person.id, {
        action: 'requisition_submitted',
        reference: ref,
        owner: person.id,
      });
      return (await tx.query(requisitions + ' WHERE r.id=$1', [id]))[0];
    });
  }
  @Patch('requisitions/:id') @Access('self') decide(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    if (status !== 'APPROVED' && status !== 'REJECTED' && status !== 'CANCELLED')
      throw new BadRequestException('Invalid status');
    const comments = body.comments ? text(body.comments, 1000) : null;
    return this.db.transaction(async (tx) => {
      const [row] = await tx.query(
        'SELECT * FROM procurement_requisitions WHERE id=$1 FOR UPDATE',
        [id],
      );
      const owner = !!row && row.userId === actor.id;
      if (!row || (!owner && !actor.can('procurement.approve'))) throw new NotFoundException();
      if (status === 'CANCELLED' ? !owner : owner)
        throw new ForbiddenException(
          status === 'CANCELLED' ? undefined : 'Another approver must decide your requisition',
        );
      if (row.status !== 'PENDING')
        throw new ConflictException('Requisition is ' + row.status.toLowerCase());
      await tx.query(
        `UPDATE procurement_requisitions SET status=$2,"approvedBy"=$3,"approvedByName"=$4,comments=$5,
 "decidedAt"=CASE WHEN $2='CANCELLED' THEN NULL ELSE now() END WHERE id=$1`,
        [
          id,
          status,
          status === 'CANCELLED' ? null : actor.id,
          status === 'CANCELLED' ? null : actor.email,
          comments,
        ],
      );
      await record(tx, actor.id, {
        action: 'requisition_' + status.toLowerCase(),
        reference: row.reference,
        owner: row.userId,
      });
      return (await tx.query(requisitions + ' WHERE r.id=$1', [id]))[0];
    });
  }

  // Officers see every order; storekeepers see the orders they can receive against.
  @Get('orders') @Access('self') async orderList(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    const manage = person.can('procurement.manage');
    if (!manage && !person.can('procurement.receive')) throw new ForbiddenException();
    const paging = pagination(q);
    const open = manage ? null : ['ISSUED', 'PARTIAL'];
    const where =
      ' WHERE ($1::text IS NULL OR o.status=$1) AND ($2::text[] IS NULL OR o.status=ANY($2))';
    const args = [q.status || null, open];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM procurement_orders o' + where,
      args,
    );
    const rows = await this.db.query(
      orders + where + ' ORDER BY o."issuedAt" DESC,o.id LIMIT $3 OFFSET $4',
      [...args, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('orders') @Access('procurement.manage') issue(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const requisition = text(body?.requisitionId, 64),
      supplier = text(body.supplierId, 64),
      unitPrice = whole(body.unitPrice, 'Unit price must be whole francs');
    return this.db.transaction(async (tx) => {
      const [row] = await tx.query(
        'SELECT * FROM procurement_requisitions WHERE id=$1 FOR UPDATE',
        [requisition],
      );
      if (!row) throw new NotFoundException('Requisition not found');
      if (row.userId === actor.id || row.approvedBy === actor.id)
        throw new ForbiddenException('Someone who neither requested nor approved it must order');
      if (row.status !== 'APPROVED')
        throw new ConflictException('Requisition is ' + row.status.toLowerCase());
      const [vendor] = await tx.query(
        'SELECT status FROM procurement_suppliers WHERE id=$1 FOR SHARE',
        [supplier],
      );
      if (!vendor) throw new NotFoundException('Supplier not found');
      if (vendor.status !== 'ACTIVE') throw new ConflictException('Supplier is suspended');
      const id = randomUUID(),
        ref = 'PO-' + id.slice(0, 13).toUpperCase();
      await tx.query(
        `INSERT INTO procurement_orders(id,reference,"requisitionId","supplierId",quantity,"unitPrice",status,"issuedBy","issuedByName")
 VALUES($1,$2,$3,$4,$5,$6,'ISSUED',$7,$8)`,
        [id, ref, requisition, supplier, row.quantity, unitPrice, actor.id, actor.email],
      );
      await tx.query("UPDATE procurement_requisitions SET status='ORDERED' WHERE id=$1", [
        requisition,
      ]);
      await record(tx, actor.id, { action: 'order_issued', reference: ref, owner: row.userId });
      return (await tx.query(orders + ' WHERE o.id=$1', [id]))[0];
    });
  }
  // Cancelling an order with nothing received returns its requisition to the approved queue.
  @Patch('orders/:id') @Access('procurement.manage') cancel(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    if (body?.status !== 'CANCELLED') throw new BadRequestException('Set status to CANCELLED');
    return this.db.transaction(async (tx) => {
      const [order] = await tx.query('SELECT * FROM procurement_orders WHERE id=$1 FOR UPDATE', [
        id,
      ]);
      if (!order) throw new NotFoundException();
      if (order.status !== 'ISSUED')
        throw new ConflictException(
          order.status === 'PARTIAL'
            ? 'Goods were already received'
            : 'Order is ' + order.status.toLowerCase(),
        );
      await tx.query("UPDATE procurement_orders SET status='CANCELLED' WHERE id=$1", [id]);
      const [{ userId }] = await tx.query(
        'UPDATE procurement_requisitions SET status=\'APPROVED\' WHERE id=$1 RETURNING "userId"',
        [order.requisitionId],
      );
      await record(tx, actor.id, {
        action: 'order_cancelled',
        reference: order.reference,
        owner: userId,
      });
      return (await tx.query(orders + ' WHERE o.id=$1', [id]))[0];
    });
  }
  @Get('orders/:id/receipts') @Access('self') async receipts(
    @Identity() person: IdentityInfo,
    @Param('id') id: string,
  ) {
    if (!person.can('procurement.manage') && !person.can('procurement.receive'))
      throw new ForbiddenException();
    return this.db.query(
      'SELECT * FROM procurement_receipts WHERE "orderId"=$1 ORDER BY sequence',
      [id],
    );
  }
  // Records delivered goods. Stock items go into an Inventory warehouse through the outbox, so the
  // receipt and the stock change can never disagree for long.
  @Post('orders/:id/receipts') @Access('procurement.receive') async receive(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const quantity = whole(
      body?.quantity,
      'Quantity must be a positive whole number',
      1,
      1_000_000,
    );
    const note = body.note ? text(body.note, 1000) : '';
    const warehouse =
      body.warehouseId === undefined || body.warehouseId === '' ? null : text(body.warehouseId, 64);
    const [preview] = await this.db.query(
      'SELECT r."itemId" FROM procurement_orders o JOIN procurement_requisitions r ON r.id=o."requisitionId" WHERE o.id=$1',
      [id],
    );
    if (!preview) throw new NotFoundException();
    let store: Record<string, string> | null = null;
    if (preview.itemId) {
      if (!warehouse) throw new BadRequestException('Choose the receiving warehouse');
      store = await inventory('warehouses/' + encodeURIComponent(warehouse));
      if (store.status !== 'ACTIVE') throw new ConflictException('Warehouse is closed');
    }
    return this.db.transaction(async (tx) => {
      const [order] = await tx.query('SELECT * FROM procurement_orders WHERE id=$1 FOR UPDATE', [
        id,
      ]);
      if (order.issuedBy === actor.id)
        throw new ForbiddenException('Someone other than the buyer must receive the goods');
      if (order.status !== 'ISSUED' && order.status !== 'PARTIAL')
        throw new ConflictException('Order is ' + order.status.toLowerCase());
      if (order.received + quantity > order.quantity)
        throw new ConflictException('Only ' + (order.quantity - order.received) + ' outstanding');
      const [requisition] = await tx.query(
        'SELECT "userId","itemId" FROM procurement_requisitions WHERE id=$1',
        [order.requisitionId],
      );
      const receipt = randomUUID();
      await tx.query(
        `INSERT INTO procurement_receipts(id,"orderId",quantity,"warehouseId","warehouseCode",note,"receivedBy","receivedByName")
 VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          receipt,
          id,
          quantity,
          store?.id ?? null,
          store?.code ?? null,
          note,
          actor.id,
          actor.email,
        ],
      );
      const received = order.received + quantity;
      await tx.query('UPDATE procurement_orders SET received=$2,status=$3 WHERE id=$1', [
        id,
        received,
        received === order.quantity ? 'RECEIVED' : 'PARTIAL',
      ]);
      await record(tx, actor.id, {
        action: received === order.quantity ? 'order_received' : 'order_partially_received',
        reference: order.reference,
        owner: requisition.userId,
        payload: requisition.itemId
          ? {
              receiptId: receipt,
              reference: order.reference,
              itemId: requisition.itemId,
              warehouseId: store!.id,
              quantity,
              actor: actor.id,
              actorName: actor.email,
            }
          : undefined,
      });
      return (await tx.query(orders + ' WHERE o.id=$1', [id]))[0];
    });
  }
}
const titles: Record<string, string> = {
  requisition_submitted: 'submitted',
  requisition_approved: 'approved',
  requisition_rejected: 'rejected',
  requisition_cancelled: 'cancelled',
  order_issued: 'issued',
  order_cancelled: 'cancelled',
  order_partially_received: 'partly delivered',
  order_received: 'delivered',
};
export const procurement: Service = {
  name: 'procurement',
  port: 3016,
  controller: Procurement,
  schema,
  internal: true,
  tables: [
    'procurement_suppliers',
    'procurement_requisitions',
    'procurement_orders',
    'procurement_receipts',
    events,
  ],
  worker: (db) =>
    startOutbox(db, {
      table: events,
      source: 'procurement',
      notify: 'procurement-events',
      title: (event) =>
        (event.action.startsWith('order') ? 'Purchase order ' : 'Requisition ') +
        event.reference +
        ' ' +
        (titles[event.action] ?? 'updated'),
      reviewers: (event) =>
        event.action === 'requisition_submitted' ? 'procurement-approvers' : undefined,
      forward: (event) =>
        event.payload
          ? { base: process.env.INVENTORY_SERVICE_URL, path: 'receipts', body: event.payload }
          : undefined,
    }),
  async seed(db) {
    await db.query(
      `INSERT INTO procurement_suppliers(id,code,name,contact) VALUES ('ps1','KGL-SUP','Kigali General Supplies','procurement@example.rw') ON CONFLICT DO NOTHING`,
    );
  },
};
if (import.meta.main) await start(procurement);
