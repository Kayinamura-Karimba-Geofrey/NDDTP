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
const events = 'inventory_events';
const kinds = ['RECEIPT', 'ISSUE', 'TRANSFER', 'ADJUSTMENT'];
// Quantities are whole units. Stock rows can never go below zero.
const schema = `
CREATE TABLE inventory_warehouses(
 id text PRIMARY KEY,code text UNIQUE NOT NULL,name text NOT NULL,location text NOT NULL,
 status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CLOSED')),"createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE inventory_items(
 id text PRIMARY KEY,code text UNIQUE NOT NULL,name text NOT NULL,category text NOT NULL,unit text NOT NULL,
 "reorderLevel" integer NOT NULL DEFAULT 0 CHECK ("reorderLevel">=0),
 status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','RETIRED')),"createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE inventory_stock(
 "itemId" text NOT NULL REFERENCES inventory_items(id),"warehouseId" text NOT NULL REFERENCES inventory_warehouses(id),
 quantity integer NOT NULL DEFAULT 0 CHECK (quantity>=0),PRIMARY KEY("itemId","warehouseId"));
CREATE TABLE inventory_requests(
 id text PRIMARY KEY,reference text UNIQUE NOT NULL,"itemId" text NOT NULL REFERENCES inventory_items(id),
 quantity integer NOT NULL CHECK (quantity>0),purpose text NOT NULL,"userId" text NOT NULL,"userName" text NOT NULL,
 status text NOT NULL CHECK (status IN ('PENDING','FULFILLED','REJECTED','CANCELLED')),
 "warehouseId" text REFERENCES inventory_warehouses(id),"decidedBy" text,comments text,"decidedAt" timestamptz,
 "submittedAt" timestamptz NOT NULL DEFAULT now());
CREATE INDEX inventory_request_owner ON inventory_requests("userId","submittedAt");
CREATE INDEX inventory_request_queue ON inventory_requests(status,"submittedAt");
CREATE TABLE inventory_movements(
 sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,id text UNIQUE NOT NULL,reference text UNIQUE NOT NULL,
 kind text NOT NULL CHECK (kind IN ('RECEIPT','ISSUE','TRANSFER','ADJUSTMENT')),"itemId" text NOT NULL REFERENCES inventory_items(id),
 "fromWarehouseId" text REFERENCES inventory_warehouses(id),"toWarehouseId" text REFERENCES inventory_warehouses(id),
 quantity integer NOT NULL CHECK (quantity>0),note text NOT NULL,"requestId" text REFERENCES inventory_requests(id),
 actor text NOT NULL,"actorName" text NOT NULL,at timestamptz NOT NULL DEFAULT now(),
 CHECK ("fromWarehouseId" IS NOT NULL OR "toWarehouseId" IS NOT NULL));
CREATE INDEX inventory_movement_item ON inventory_movements("itemId",sequence);
${outboxTable(events)}
`;
function text(value: unknown, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new BadRequestException('Invalid or missing text field');
  return value.trim();
}
function code(value: unknown) {
  const result = text(value, 32).toUpperCase();
  if (!/^[A-Z0-9_-]+$/.test(result)) throw new BadRequestException('Invalid code');
  return result;
}
function count(value: unknown, message: string, min = 1) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > 1_000_000)
    throw new BadRequestException(message);
  return value;
}
// Stock movements go to Audit only. Request events notify the requester, and new requests
// notify everyone holding inventory.manage.
function record(tx: EntityManager, action: string, actor: string, ref: string, owner?: string) {
  return enqueue(tx, events, { action, actor, reference: ref, owner });
}
// Locks the stock rows a movement touches, in a fixed order so concurrent transfers cannot deadlock.
async function lockStock(tx: EntityManager, item: string, warehouses: string[]) {
  const ids = [...new Set(warehouses)].sort();
  for (const id of ids)
    await tx.query(
      'INSERT INTO inventory_stock("itemId","warehouseId") VALUES($1,$2) ON CONFLICT DO NOTHING',
      [item, id],
    );
  const rows: { warehouseId: string; quantity: number }[] = await tx.query(
    'SELECT "warehouseId",quantity FROM inventory_stock WHERE "itemId"=$1 AND "warehouseId"=ANY($2) ORDER BY "warehouseId" FOR UPDATE',
    [item, ids],
  );
  return new Map(rows.map((r) => [r.warehouseId, r.quantity]));
}
type Move = {
  kind: string;
  item: string;
  quantity: number;
  from?: string;
  to?: string;
  note: string;
  request?: string;
  // Goods already delivered through Procurement are recorded even if the item or warehouse
  // was retired or closed after the delivery was checked.
  delivered?: { id: string; reference: string };
};
async function move(tx: EntityManager, actor: { id: string; email: string }, m: Move) {
  const [item] = await tx.query('SELECT status FROM inventory_items WHERE id=$1', [m.item]);
  if (!item) throw new NotFoundException('Item not found');
  if (m.to && m.delivered) {
    const [target] = await tx.query('SELECT 1 FROM inventory_warehouses WHERE id=$1', [m.to]);
    if (!target) throw new NotFoundException('Warehouse not found');
  } else if (m.to) {
    if (item.status !== 'ACTIVE') throw new ConflictException('Item is retired');
    const [target] = await tx.query('SELECT status FROM inventory_warehouses WHERE id=$1', [m.to]);
    if (!target) throw new NotFoundException('Warehouse not found');
    if (target.status !== 'ACTIVE') throw new ConflictException('Warehouse is closed');
  }
  if (m.from) {
    const [source] = await tx.query('SELECT 1 FROM inventory_warehouses WHERE id=$1', [m.from]);
    if (!source) throw new NotFoundException('Warehouse not found');
  }
  const stock = await lockStock(
    tx,
    m.item,
    [m.from, m.to].filter((w): w is string => !!w),
  );
  if (m.from && stock.get(m.from)! < m.quantity)
    throw new ConflictException('Only ' + stock.get(m.from) + ' in stock');
  if (m.from)
    await tx.query(
      'UPDATE inventory_stock SET quantity=quantity-$3 WHERE "itemId"=$1 AND "warehouseId"=$2',
      [m.item, m.from, m.quantity],
    );
  if (m.to)
    await tx.query(
      'UPDATE inventory_stock SET quantity=quantity+$3 WHERE "itemId"=$1 AND "warehouseId"=$2',
      [m.item, m.to, m.quantity],
    );
  const id = m.delivered?.id ?? randomUUID(),
    ref = 'MV-' + id.slice(0, 13).toUpperCase();
  await tx.query(
    `INSERT INTO inventory_movements(id,reference,kind,"itemId","fromWarehouseId","toWarehouseId",quantity,note,"requestId",actor,"actorName")
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      id,
      ref,
      m.kind,
      m.item,
      m.from ?? null,
      m.to ?? null,
      m.quantity,
      m.note,
      m.request ?? null,
      actor.id,
      actor.email,
    ],
  );
  await record(tx, m.kind.toLowerCase(), actor.id, ref);
  return id;
}
const movements = `SELECT m.id,m.reference,m.kind,m."itemId",i.code AS "itemCode",i.name AS "itemName",i.unit,
 m."fromWarehouseId",f.code AS "fromWarehouse",m."toWarehouseId",t.code AS "toWarehouse",m.quantity,m.note,m."requestId",
 m."actorName",m.at FROM inventory_movements m JOIN inventory_items i ON i.id=m."itemId"
 LEFT JOIN inventory_warehouses f ON f.id=m."fromWarehouseId" LEFT JOIN inventory_warehouses t ON t.id=m."toWarehouseId"`;
const requests = `SELECT r.*,i.code AS "itemCode",i.name AS "itemName",i.unit,w.code AS "warehouseCode"
 FROM inventory_requests r JOIN inventory_items i ON i.id=r."itemId" LEFT JOIN inventory_warehouses w ON w.id=r."warehouseId"`;
@Controller()
class Inventory {
  constructor(private db: DataSource) {}
  // Procurement checks an item, and where goods will be stored, before recording a delivery.
  @Get('internal/items/:id') @Access('internal') async internalItem(@Param('id') id: string) {
    const [item] = await this.db.query(
      'SELECT id,code,name,unit,status FROM inventory_items WHERE id=$1',
      [id],
    );
    if (!item) throw new NotFoundException('Item not found');
    return item;
  }
  @Get('internal/warehouses/:id') @Access('internal') async internalWarehouse(
    @Param('id') id: string,
  ) {
    const [store] = await this.db.query(
      'SELECT id,code,name,status FROM inventory_warehouses WHERE id=$1',
      [id],
    );
    if (!store) throw new NotFoundException('Warehouse not found');
    return store;
  }
  // Goods received through Procurement. Idempotent by receipt ID, since the outbox may resend.
  @Post('internal/receipts') @Access('internal') receive(@Body() body: Input) {
    const receipt = text(body?.receiptId, 64),
      reference = text(body.reference, 64),
      quantity = count(body.quantity, 'Quantity must be a positive whole number');
    const m: Move = {
      kind: 'RECEIPT',
      item: text(body.itemId),
      to: text(body.warehouseId),
      quantity,
      note: 'Purchase order ' + reference,
      delivered: { id: receipt, reference },
    };
    const actor = { id: text(body.actor, 64), email: text(body.actorName, 200) };
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [receipt]);
      const [done] = await tx.query(movements + ' WHERE m.id=$1', [receipt]);
      if (done) return done;
      await move(tx, actor, m);
      return (await tx.query(movements + ' WHERE m.id=$1', [receipt]))[0];
    });
  }
  @Get('warehouses') @Access('self') warehouses(
    @Identity() person: IdentityInfo,
    @Query('status') status?: string,
  ) {
    const all = status === 'ALL' && person.can('inventory.manage');
    return this.db.query(
      'SELECT * FROM inventory_warehouses' +
        (all ? '' : " WHERE status='ACTIVE'") +
        ' ORDER BY code',
    );
  }
  @Post('warehouses') @Access('inventory.manage') async createWarehouse(@Body() body: Input) {
    const [item] = await this.db.query(
      'INSERT INTO inventory_warehouses(id,code,name,location) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *',
      [randomUUID(), code(body?.code), text(body.name, 120), text(body.location, 160)],
    );
    if (!item) throw new ConflictException('Warehouse code already exists');
    return item;
  }
  @Patch('warehouses/:id') @Access('inventory.manage') async editWarehouse(
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    if (body?.status !== 'ACTIVE' && body?.status !== 'CLOSED')
      throw new BadRequestException('Set status to ACTIVE or CLOSED');
    const [rows] = await this.db.query(
      'UPDATE inventory_warehouses SET status=$2 WHERE id=$1 RETURNING *',
      [id, body.status],
    );
    if (!rows.length) throw new NotFoundException();
    return rows[0];
  }
  @Get('items') @Access('self') items(
    @Identity() person: IdentityInfo,
    @Query('status') status?: string,
  ) {
    const all = status === 'ALL' && person.can('inventory.manage');
    return this.db.query(
      'SELECT * FROM inventory_items' +
        (all ? '' : " WHERE status='ACTIVE'") +
        ' ORDER BY name,code',
    );
  }
  @Post('items') @Access('inventory.manage') async createItem(@Body() body: Input) {
    const [item] = await this.db.query(
      `INSERT INTO inventory_items(id,code,name,category,unit,"reorderLevel") VALUES($1,$2,$3,$4,$5,$6)
 ON CONFLICT DO NOTHING RETURNING *`,
      [
        randomUUID(),
        code(body?.code),
        text(body.name, 160),
        body.category ? text(body.category, 80) : 'General',
        text(body.unit, 20),
        count(body.reorderLevel ?? 0, 'Reorder level must be a whole number', 0),
      ],
    );
    if (!item) throw new ConflictException('Item code already exists');
    return item;
  }
  @Patch('items/:id') @Access('inventory.manage') async editItem(
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    if (status !== undefined && status !== 'ACTIVE' && status !== 'RETIRED')
      throw new BadRequestException('Set status to ACTIVE or RETIRED');
    const level =
      body?.reorderLevel === undefined
        ? null
        : count(body.reorderLevel, 'Reorder level must be a whole number', 0);
    if (status === undefined && level === null)
      throw new BadRequestException('Change the status or the reorder level');
    const [rows] = await this.db.query(
      'UPDATE inventory_items SET status=coalesce($2,status),"reorderLevel"=coalesce($3,"reorderLevel") WHERE id=$1 RETURNING *',
      [id, status ?? null, level],
    );
    if (!rows.length) throw new NotFoundException();
    return rows[0];
  }
  @Get('stock-levels') @Access('inventory.read') async levels(@Query() q: QueryParams) {
    const paging = pagination(q);
    const filter = q.low === 'true' ? ' WHERE total<"reorderLevel"' : '';
    const base = `WITH levels AS (SELECT i.id,i.code,i.name,i.category,i.unit,i."reorderLevel",i.status,
 coalesce(sum(s.quantity),0)::int AS total,
 coalesce(json_agg(json_build_object('warehouseId',w.id,'warehouse',w.code,'quantity',s.quantity) ORDER BY w.code)
  FILTER (WHERE s.quantity>0),'[]') AS warehouses
 FROM inventory_items i LEFT JOIN inventory_stock s ON s."itemId"=i.id LEFT JOIN inventory_warehouses w ON w.id=s."warehouseId"
 GROUP BY i.id)`;
    const [{ total }] = await this.db.query(
      base + ' SELECT count(*) AS total FROM levels' + filter,
    );
    const rows = await this.db.query(
      base +
        ' SELECT *,total<"reorderLevel" AS low FROM levels' +
        filter +
        ' ORDER BY name,id LIMIT $1 OFFSET $2',
      [paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Get('movements') @Access('inventory.read') async history(@Query() q: QueryParams) {
    const paging = pagination(q);
    const where =
      ' WHERE ($1::text IS NULL OR m."itemId"=$1) AND ($2::text IS NULL OR m.kind=$2) AND ($3::text IS NULL OR m."fromWarehouseId"=$3 OR m."toWarehouseId"=$3)';
    const args = [q.itemId || null, q.kind || null, q.warehouseId || null];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM inventory_movements m' + where,
      args,
    );
    const rows = await this.db.query(
      movements + where + ' ORDER BY m.sequence DESC LIMIT $4 OFFSET $5',
      [...args, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('movements') @Access('inventory.manage') createMovement(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const kind = body?.kind;
    if (typeof kind !== 'string' || !kinds.includes(kind))
      throw new BadRequestException('Invalid kind');
    const item = text(body.itemId);
    const note = body.note ? text(body.note, 1000) : '';
    let m: Move;
    if (kind === 'ADJUSTMENT') {
      // Adjustments correct counts and always need a reason.
      const delta = body.delta;
      if (
        typeof delta !== 'number' ||
        !Number.isInteger(delta) ||
        delta === 0 ||
        Math.abs(delta) > 1_000_000
      )
        throw new BadRequestException('Adjustment must be a non-zero whole number');
      const warehouse = text(body.warehouseId);
      m = {
        kind,
        item,
        quantity: Math.abs(delta),
        ...(delta > 0 ? { to: warehouse } : { from: warehouse }),
        note: text(body.note, 1000),
      };
    } else {
      const quantity = count(body.quantity, 'Quantity must be a positive whole number');
      const from = kind === 'RECEIPT' ? undefined : text(body.fromWarehouseId);
      const to = kind === 'ISSUE' ? undefined : text(body.toWarehouseId);
      if (from && from === to) throw new BadRequestException('Choose two different warehouses');
      m = { kind, item, quantity, from, to, note };
    }
    return this.db.transaction(async (tx) => {
      const id = await move(tx, actor, m);
      return (await tx.query(movements + ' WHERE m.id=$1', [id]))[0];
    });
  }
  @Get('requests/me') @Access('self') mine(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.list(q, person.id);
  }
  @Get('requests/pending') @Access('inventory.manage') pending(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.list({ ...q, status: 'PENDING' }, undefined, person.id);
  }
  @Get('requests') @Access('inventory.manage') all(@Query() q: QueryParams) {
    return this.list(q);
  }
  private async list(q: QueryParams, user?: string, exclude?: string) {
    const paging = pagination(q);
    const where =
      ' WHERE ($1::text IS NULL OR r."userId"=$1) AND ($2::text IS NULL OR r.status=$2) AND ($3::text IS NULL OR r."userId"<>$3)';
    const args = [user ?? null, q.status || null, exclude ?? null];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM inventory_requests r' + where,
      args,
    );
    const rows = await this.db.query(
      requests +
        where +
        ' ORDER BY r."submittedAt"' +
        (exclude ? '' : ' DESC') +
        ',r.id LIMIT $4 OFFSET $5',
      [...args, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('requests') @Access('self') request(@Identity() person: IdentityInfo, @Body() body: Input) {
    const itemId = text(body?.itemId),
      quantity = count(body.quantity, 'Quantity must be a positive whole number'),
      purpose = text(body.purpose, 1000);
    return this.db.transaction(async (tx) => {
      const [item] = await tx.query('SELECT status FROM inventory_items WHERE id=$1', [itemId]);
      if (!item) throw new NotFoundException('Item not found');
      if (item.status !== 'ACTIVE') throw new ConflictException('Item is retired');
      const id = randomUUID(),
        ref = 'RQ-' + id.slice(0, 13).toUpperCase();
      await tx.query(
        `INSERT INTO inventory_requests(id,reference,"itemId",quantity,purpose,"userId","userName",status)
 VALUES($1,$2,$3,$4,$5,$6,$7,'PENDING')`,
        [id, ref, itemId, quantity, purpose, person.id, person.email],
      );
      await record(tx, 'request_submitted', person.id, ref, person.id);
      return (await tx.query(requests + ' WHERE r.id=$1', [id]))[0];
    });
  }
  @Patch('requests/:id') @Access('self') decide(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    if (status !== 'FULFILLED' && status !== 'REJECTED' && status !== 'CANCELLED')
      throw new BadRequestException('Invalid status');
    const comments = body.comments ? text(body.comments, 1000) : null;
    const warehouse = status === 'FULFILLED' ? text(body.warehouseId) : null;
    return this.db.transaction(async (tx) => {
      const [item] = await tx.query('SELECT * FROM inventory_requests WHERE id=$1 FOR UPDATE', [
        id,
      ]);
      const owner = !!item && item.userId === actor.id;
      if (!item || (!owner && !actor.can('inventory.manage'))) throw new NotFoundException();
      if (status === 'CANCELLED' ? !owner : owner)
        throw new ForbiddenException(
          status === 'CANCELLED' ? undefined : 'Another storekeeper must handle your request',
        );
      if (item.status !== 'PENDING')
        throw new ConflictException('Request is ' + item.status.toLowerCase());
      if (status === 'FULFILLED')
        // Issuing and closing the request happen together, or not at all.
        await move(tx, actor, {
          kind: 'ISSUE',
          item: item.itemId,
          quantity: item.quantity,
          from: warehouse!,
          note: 'Request ' + item.reference,
          request: id,
        });
      await tx.query(
        'UPDATE inventory_requests SET status=$2,"warehouseId"=$3,"decidedBy"=$4,comments=$5,"decidedAt"=now() WHERE id=$1',
        [id, status, warehouse, status === 'CANCELLED' ? null : actor.email, comments],
      );
      await record(tx, 'request_' + status.toLowerCase(), actor.id, item.reference, item.userId);
      return (await tx.query(requests + ' WHERE r.id=$1', [id]))[0];
    });
  }
}
export const inventory: Service = {
  name: 'inventory',
  port: 3014,
  controller: Inventory,
  schema,
  internal: true,
  tables: [
    'inventory_warehouses',
    'inventory_items',
    'inventory_stock',
    'inventory_requests',
    'inventory_movements',
    events,
  ],
  worker: (db) =>
    startOutbox(db, {
      table: events,
      source: 'inventory',
      notify: 'inventory-events',
      title: (event) =>
        'Stock request ' + event.reference + ' ' + event.action.replace('request_', ''),
      reviewers: (event) =>
        event.action === 'request_submitted' ? 'inventory-managers' : undefined,
    }),
  async seed(db) {
    await db.query(
      `INSERT INTO inventory_warehouses(id,code,name,location) VALUES ('iw1','KGL-MAIN','Kigali main store','Kigali') ON CONFLICT DO NOTHING;
 INSERT INTO inventory_items(id,code,name,category,unit,"reorderLevel") VALUES ('ii1','PPR-A4','A4 paper','Office','ream',20) ON CONFLICT DO NOTHING;`,
    );
  },
};
if (import.meta.main) await start(inventory);
