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
  Put,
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
import { lookup } from './peers.js';

type Input = Record<string, unknown>;
type QueryParams = Record<string, string>;
type Order = {
  id: string;
  reference: string;
  status: string;
  quantity: number;
  received: number;
  unitPrice: number;
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  description: string;
  unit: string;
};
const events = 'finance_events';
// Accounts payable. Supplier invoices are matched against Procurement orders: never more units
// than were delivered, and a price that differs from the order is an exception needing a reason.
// Whoever records, approves and pays an invoice are three different people.
const schema = `
CREATE TABLE finance_invoices(
 id text PRIMARY KEY,reference text UNIQUE NOT NULL,"orderId" text NOT NULL,"orderReference" text NOT NULL,
 "supplierId" text NOT NULL,"supplierCode" text NOT NULL,"supplierName" text NOT NULL,"invoiceNumber" text NOT NULL,
 "invoiceDate" date NOT NULL,description text NOT NULL,unit text NOT NULL,
 quantity integer NOT NULL CHECK (quantity>0),"unitPrice" bigint NOT NULL CHECK ("unitPrice">=0),
 "orderPrice" bigint NOT NULL,amount bigint NOT NULL CHECK (amount=quantity*"unitPrice"),
 match text NOT NULL CHECK (match IN ('MATCHED','EXCEPTION')),
 status text NOT NULL CHECK (status IN ('RECORDED','APPROVED','REJECTED','PAID')),
 "recordedBy" text NOT NULL,"recordedByName" text NOT NULL,"recordedAt" timestamptz NOT NULL DEFAULT now(),
 "approvedBy" text,"approvedByName" text,comments text,"decidedAt" timestamptz,
 "paidBy" text,"paidByName" text,"paymentReference" text,"paidAt" timestamptz,
 UNIQUE("supplierId","invoiceNumber"));
CREATE INDEX finance_invoice_order ON finance_invoices("orderId") WHERE status<>'REJECTED';
CREATE INDEX finance_invoice_status ON finance_invoices(status,"recordedAt");
${outboxTable(events)}
`;
// Budgets per cost centre and fiscal year (1 July to 30 June, labelled by the year it starts).
// Every invoice is charged to a cost centre; together the invoices that are not rejected never
// exceed the budget, so recording an invoice reserves its amount and rejecting it releases it.
const budgets = `
CREATE TABLE finance_cost_centres(
 id text PRIMARY KEY,code text UNIQUE NOT NULL,name text NOT NULL,active boolean NOT NULL DEFAULT true,
 "createdBy" text NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE finance_budgets(
 "costCentreId" text NOT NULL REFERENCES finance_cost_centres(id),"fiscalYear" integer NOT NULL,
 amount bigint NOT NULL CHECK (amount>=0),"updatedBy" text NOT NULL,"updatedByName" text NOT NULL,
 "updatedAt" timestamptz NOT NULL DEFAULT now(),PRIMARY KEY("costCentreId","fiscalYear"));
CREATE TABLE finance_allocations(
 "invoiceId" text PRIMARY KEY REFERENCES finance_invoices(id),
 "costCentreId" text NOT NULL REFERENCES finance_cost_centres(id),"fiscalYear" integer NOT NULL);
CREATE INDEX finance_allocation_budget ON finance_allocations("costCentreId","fiscalYear");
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
function day(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\d$/.test(value) ||
    new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value
  )
    throw new BadRequestException('Expected a date');
  if (value > new Date().toISOString().slice(0, 10))
    throw new BadRequestException('Invoice date cannot be in the future');
  return value;
}
function label(year: number) {
  return year + '/' + String((year + 1) % 100).padStart(2, '0');
}
function fiscalYear(date: string) {
  const [year, month] = date.split('-').map(Number);
  return month >= 7 ? year : year - 1;
}
const columns = `i.*,i.amount::float AS amount,"unitPrice"::float AS "unitPrice","orderPrice"::float AS "orderPrice",
 a."costCentreId",c.code AS "costCentreCode",c.name AS "costCentreName",a."fiscalYear"`;
const invoices = `finance_invoices i LEFT JOIN finance_allocations a ON a."invoiceId"=i.id
 LEFT JOIN finance_cost_centres c ON c.id=a."costCentreId"`;
// What the invoices charged to one budget take from it: reserved while recorded or approved,
// spent once paid.
const usage = `SELECT coalesce(sum(i.amount) FILTER (WHERE i.status IN ('RECORDED','APPROVED')),0)::float AS committed,
 coalesce(sum(i.amount) FILTER (WHERE i.status='PAID'),0)::float AS spent
 FROM finance_allocations a JOIN finance_invoices i ON i.id=a."invoiceId"
 WHERE a."costCentreId"=$1 AND a."fiscalYear"=$2`;
const budgetLock = (costCentreId: string, year: number) =>
  'finance-budget:' + costCentreId + ':' + year;
@Controller()
class Finance {
  constructor(private db: DataSource) {}
  // Delivered orders, with what remains to be invoiced, for the invoice form.
  @Get('billable-orders') @Access('finance.manage') async billable() {
    const orders = await lookup<Order[]>('procurement', 'orders');
    const invoiced: { orderId: string; units: number }[] = await this.db.query(
      `SELECT "orderId",sum(quantity)::int AS units FROM finance_invoices WHERE status<>'REJECTED' AND "orderId"=ANY($1) GROUP BY "orderId"`,
      [orders.map((o) => o.id)],
    );
    return orders
      .map((o) => ({
        ...o,
        invoiced: invoiced.find((i) => i.orderId === o.id)?.units ?? 0,
      }))
      .map((o) => ({ ...o, uninvoiced: o.received - o.invoiced }))
      .filter((o) => o.uninvoiced > 0);
  }
  @Get('summary') @Access('finance.manage') async summary() {
    const rows = await this.db.query(
      `SELECT status,count(*)::int AS count,coalesce(sum(amount),0)::float AS amount FROM finance_invoices GROUP BY status`,
    );
    const [{ exceptions }] = await this.db.query(
      `SELECT count(*)::int AS exceptions FROM finance_invoices WHERE status='RECORDED' AND match='EXCEPTION'`,
    );
    return { byStatus: rows, exceptions };
  }
  @Get('invoices') @Access('finance.manage') async invoices(@Query() q: QueryParams) {
    return this.list(q);
  }
  @Get('invoices/pending') @Access('finance.approve') pending(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.list({ ...q, status: 'RECORDED' }, person.id);
  }
  @Get('invoices/payable') @Access('finance.pay') payable(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.list({ ...q, status: 'APPROVED' }, person.id);
  }
  // Price exceptions come first. Queues leave out invoices the viewer may not act on because of
  // an earlier step.
  private async list(q: QueryParams, exclude?: string) {
    const paging = pagination(q);
    const where =
      ' WHERE ($1::text IS NULL OR i.status=$1) AND ($2::text IS NULL OR "orderId"=$2)' +
      ' AND ($3::text IS NULL OR ("recordedBy"<>$3 AND "approvedBy" IS DISTINCT FROM $3))';
    const args = [q.status || null, q.orderId || null, exclude ?? null];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM finance_invoices i' + where,
      args,
    );
    const rows = await this.db.query(
      'SELECT ' +
        columns +
        ' FROM ' +
        invoices +
        where +
        ` ORDER BY match,"recordedAt"${exclude ? '' : ' DESC'},i.id LIMIT $4 OFFSET $5`,
      [...args, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('invoices') @Access('finance.manage') async record(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const orderId = text(body?.orderId, 64),
      invoiceNumber = text(body.invoiceNumber, 64),
      invoiceDate = day(body.invoiceDate),
      quantity = whole(body.quantity, 'Quantity must be a positive whole number', 1, 1_000_000),
      unitPrice = whole(body.unitPrice, 'Unit price must be whole francs'),
      costCentreId = text(body.costCentreId, 64),
      year = fiscalYear(invoiceDate),
      amount = quantity * unitPrice;
    const order = await lookup<Order>('procurement', 'orders/' + encodeURIComponent(orderId));
    return this.db.transaction(async (tx) => {
      // Serialize invoices for one order so together they never exceed what was delivered.
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['finance:' + orderId]);
      const [{ units }] = await tx.query(
        `SELECT coalesce(sum(quantity),0)::int AS units FROM finance_invoices WHERE "orderId"=$1 AND status<>'REJECTED'`,
        [orderId],
      );
      if (units + quantity > order.received)
        throw new ConflictException(
          'Only ' + Math.max(order.received - units, 0) + ' delivered units are not yet invoiced',
        );
      await this.reserve(tx, costCentreId, year, amount);
      const id = randomUUID(),
        ref = 'INV-' + id.slice(0, 13).toUpperCase();
      const match = unitPrice === order.unitPrice ? 'MATCHED' : 'EXCEPTION';
      const [row] = await tx.query(
        `INSERT INTO finance_invoices(id,reference,"orderId","orderReference","supplierId","supplierCode","supplierName",
 "invoiceNumber","invoiceDate",description,unit,quantity,"unitPrice","orderPrice",amount,match,status,"recordedBy","recordedByName")
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'RECORDED',$17,$18)
 ON CONFLICT DO NOTHING RETURNING id`,
        [
          id,
          ref,
          orderId,
          order.reference,
          order.supplierId,
          order.supplierCode,
          order.supplierName,
          invoiceNumber,
          invoiceDate,
          order.description,
          order.unit,
          quantity,
          unitPrice,
          order.unitPrice,
          amount,
          match,
          actor.id,
          actor.email,
        ],
      );
      if (!row) throw new ConflictException('This supplier invoice is already recorded');
      await tx.query(
        'INSERT INTO finance_allocations("invoiceId","costCentreId","fiscalYear") VALUES($1,$2,$3)',
        [id, costCentreId, year],
      );
      await enqueue(tx, events, {
        action: match === 'MATCHED' ? 'invoice_recorded' : 'invoice_exception',
        actor: actor.id,
        reference: ref,
        owner: actor.id,
      });
      return (
        await tx.query('SELECT ' + columns + ' FROM ' + invoices + ' WHERE i.id=$1', [id])
      )[0];
    });
  }
  // Checks that the budget has room, holding its lock until the transaction ends.
  private async reserve(tx: EntityManager, costCentreId: string, year: number, amount: number) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [budgetLock(costCentreId, year)]);
    const [centre] = await tx.query('SELECT * FROM finance_cost_centres WHERE id=$1', [
      costCentreId,
    ]);
    if (!centre?.active) throw new BadRequestException('Unknown or closed cost centre');
    const [budget] = await tx.query(
      'SELECT amount::float AS amount FROM finance_budgets WHERE "costCentreId"=$1 AND "fiscalYear"=$2',
      [costCentreId, year],
    );
    if (!budget)
      throw new ConflictException('No budget is set for ' + centre.code + ' in ' + label(year));
    const [{ committed, spent }] = await tx.query(usage, [costCentreId, year]);
    const available = budget.amount - committed - spent;
    if (amount > available)
      throw new ConflictException(
        'Only ' + available + ' francs remain in the ' + centre.code + ' budget for ' + label(year),
      );
  }
  @Get('cost-centres') @Access('finance.manage') centres() {
    return this.db.query('SELECT * FROM finance_cost_centres ORDER BY active DESC,code');
  }
  @Post('cost-centres') @Access('finance.approve') async createCentre(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const code = text(body?.code, 20).toUpperCase(),
      name = text(body.name);
    if (!/^[A-Z0-9-]{2,20}$/.test(code))
      throw new BadRequestException('Codes use letters, digits and hyphens');
    return this.db.transaction(async (tx) => {
      const [row] = await tx.query(
        `INSERT INTO finance_cost_centres(id,code,name,"createdBy") VALUES($1,$2,$3,$4)
 ON CONFLICT DO NOTHING RETURNING *`,
        [randomUUID(), code, name, actor.id],
      );
      if (!row) throw new ConflictException('This cost centre code is taken');
      await enqueue(tx, events, {
        action: 'cost_centre_created',
        actor: actor.id,
        reference: code,
      });
      return row;
    });
  }
  @Patch('cost-centres/:id') @Access('finance.approve') async updateCentre(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const name = body?.name === undefined ? null : text(body.name);
    if (body?.active !== undefined && typeof body.active !== 'boolean')
      throw new BadRequestException('Active must be true or false');
    const active = (body?.active as boolean | undefined) ?? null;
    return this.db.transaction(async (tx) => {
      // An UPDATE with RETURNING comes back from TypeORM as [rows, count].
      const [[row]] = await tx.query(
        `UPDATE finance_cost_centres SET name=coalesce($2::text,name),active=coalesce($3::boolean,active) WHERE id=$1 RETURNING *`,
        [id, name, active],
      );
      if (!row) throw new NotFoundException();
      await enqueue(tx, events, {
        action: 'cost_centre_updated',
        actor: actor.id,
        reference: row.code,
      });
      return row;
    });
  }
  // Each cost centre's budget for one fiscal year, with what invoices have reserved and spent.
  @Get('budgets') @Access('finance.manage') async budgets(@Query() q: QueryParams) {
    const year = q.fiscalYear
      ? Number(q.fiscalYear)
      : fiscalYear(new Date().toISOString().slice(0, 10));
    if (!Number.isInteger(year) || year < 2000 || year > 2100)
      throw new BadRequestException('Invalid fiscal year');
    const rows = await this.db.query(
      `SELECT c.id AS "costCentreId",c.code,c.name,c.active,b.amount::float AS amount,b."updatedByName",b."updatedAt",
 coalesce(u.committed,0)::float AS committed,coalesce(u.spent,0)::float AS spent
 FROM finance_cost_centres c LEFT JOIN finance_budgets b ON b."costCentreId"=c.id AND b."fiscalYear"=$1
 LEFT JOIN LATERAL (SELECT sum(i.amount) FILTER (WHERE i.status IN ('RECORDED','APPROVED')) AS committed,
  sum(i.amount) FILTER (WHERE i.status='PAID') AS spent
  FROM finance_allocations a JOIN finance_invoices i ON i.id=a."invoiceId"
  WHERE a."costCentreId"=c.id AND a."fiscalYear"=$1) u ON true
 WHERE b.amount IS NOT NULL OR c.active ORDER BY c.code`,
      [year],
    );
    return {
      fiscalYear: year,
      label: label(year),
      data: rows.map((r: { amount: number | null; committed: number; spent: number }) => ({
        ...r,
        available: r.amount === null ? null : r.amount - r.committed - r.spent,
      })),
    };
  }
  // Sets a budget; it can never drop below what invoices already reserved or spent.
  @Put('budgets') @Access('finance.approve') async setBudget(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const costCentreId = text(body?.costCentreId, 64),
      year = whole(body.fiscalYear, 'Invalid fiscal year', 2000, 2100),
      amount = whole(body.amount, 'Budgets are whole francs', 0, 1e15);
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        budgetLock(costCentreId, year),
      ]);
      const [centre] = await tx.query('SELECT * FROM finance_cost_centres WHERE id=$1', [
        costCentreId,
      ]);
      if (!centre) throw new BadRequestException('Unknown cost centre');
      const [{ committed, spent }] = await tx.query(usage, [costCentreId, year]);
      if (amount < committed + spent)
        throw new ConflictException(
          'Invoices already take ' + (committed + spent) + ' francs of this budget',
        );
      await tx.query(
        `INSERT INTO finance_budgets("costCentreId","fiscalYear",amount,"updatedBy","updatedByName") VALUES($1,$2,$3,$4,$5)
 ON CONFLICT("costCentreId","fiscalYear") DO UPDATE SET amount=$3,"updatedBy"=$4,"updatedByName"=$5,"updatedAt"=now()`,
        [costCentreId, year, amount, actor.id, actor.email],
      );
      await enqueue(tx, events, {
        action: 'budget_set',
        actor: actor.id,
        reference: centre.code + ' ' + label(year),
      });
      return { costCentreId, code: centre.code, fiscalYear: year, amount, committed, spent };
    });
  }
  @Patch('invoices/:id') @Access('self') async decide(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    if (status !== 'APPROVED' && status !== 'REJECTED' && status !== 'PAID')
      throw new BadRequestException('Invalid status');
    const needed = status === 'PAID' ? 'finance.pay' : 'finance.approve';
    if (!actor.can(needed)) throw new ForbiddenException();
    const comments = body.comments ? text(body.comments, 1000) : null;
    const payment = status === 'PAID' ? text(body.paymentReference, 64) : null;
    return this.db.transaction(async (tx) => {
      const [invoice] = await tx.query('SELECT * FROM finance_invoices WHERE id=$1 FOR UPDATE', [
        id,
      ]);
      if (!invoice) throw new NotFoundException();
      const from = status === 'PAID' ? 'APPROVED' : 'RECORDED';
      if (invoice.status !== from)
        throw new ConflictException('Invoice is ' + invoice.status.toLowerCase());
      if (invoice.recordedBy === actor.id || invoice.approvedBy === actor.id)
        throw new ForbiddenException(
          status === 'PAID'
            ? 'Someone who neither recorded nor approved it must pay'
            : 'Someone other than the recorder must decide',
        );
      if (status === 'APPROVED' && invoice.match === 'EXCEPTION' && !comments)
        throw new BadRequestException('Explain why the price differs from the order');
      if (status === 'PAID')
        await tx.query(
          `UPDATE finance_invoices SET status='PAID',"paidBy"=$2,"paidByName"=$3,"paymentReference"=$4,"paidAt"=now() WHERE id=$1`,
          [id, actor.id, actor.email, payment],
        );
      else
        await tx.query(
          `UPDATE finance_invoices SET status=$2,"approvedBy"=$3,"approvedByName"=$4,comments=$5,"decidedAt"=now() WHERE id=$1`,
          [id, status, actor.id, actor.email, comments],
        );
      await enqueue(tx, events, {
        action: 'invoice_' + status.toLowerCase(),
        actor: actor.id,
        reference: invoice.reference,
        owner: invoice.recordedBy,
      });
      return (
        await tx.query('SELECT ' + columns + ' FROM ' + invoices + ' WHERE i.id=$1', [id])
      )[0];
    });
  }
}
const titles: Record<string, string> = {
  invoice_recorded: 'recorded',
  invoice_exception: 'recorded with a price exception',
  invoice_approved: 'approved',
  invoice_rejected: 'rejected',
  invoice_paid: 'paid',
};
export const finance: Service = {
  name: 'finance',
  port: 3020,
  controller: Finance,
  schema,
  internal: true,
  tables: ['finance_invoices', events],
  upgrades: [
    {
      name: 'Budgets',
      up: budgets,
      down: 'DROP TABLE finance_allocations;DROP TABLE finance_budgets;DROP TABLE finance_cost_centres',
    },
  ],
  worker: (db) =>
    startOutbox(db, {
      table: events,
      source: 'finance',
      notify: 'finance-events',
      title: (event) => 'Invoice ' + event.reference + ' ' + (titles[event.action] ?? 'updated'),
      reviewers: (event) =>
        event.action === 'invoice_recorded' || event.action === 'invoice_exception'
          ? 'finance-approvers'
          : event.action === 'invoice_approved'
            ? 'finance-payers'
            : undefined,
    }),
};
if (import.meta.main) await start(finance);
