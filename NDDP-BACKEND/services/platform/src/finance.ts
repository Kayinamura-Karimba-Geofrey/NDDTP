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
import { DataSource } from 'typeorm';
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
const columns = `*,amount::float AS amount,"unitPrice"::float AS "unitPrice","orderPrice"::float AS "orderPrice"`;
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
      ' WHERE ($1::text IS NULL OR status=$1) AND ($2::text IS NULL OR "orderId"=$2)' +
      ' AND ($3::text IS NULL OR ("recordedBy"<>$3 AND "approvedBy" IS DISTINCT FROM $3))';
    const args = [q.status || null, q.orderId || null, exclude ?? null];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM finance_invoices' + where,
      args,
    );
    const rows = await this.db.query(
      'SELECT ' +
        columns +
        ' FROM finance_invoices' +
        where +
        ` ORDER BY match,"recordedAt"${exclude ? '' : ' DESC'},id LIMIT $4 OFFSET $5`,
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
      unitPrice = whole(body.unitPrice, 'Unit price must be whole francs');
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
          quantity * unitPrice,
          match,
          actor.id,
          actor.email,
        ],
      );
      if (!row) throw new ConflictException('This supplier invoice is already recorded');
      await enqueue(tx, events, {
        action: match === 'MATCHED' ? 'invoice_recorded' : 'invoice_exception',
        actor: actor.id,
        reference: ref,
        owner: actor.id,
      });
      return (await tx.query('SELECT ' + columns + ' FROM finance_invoices WHERE id=$1', [id]))[0];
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
      return (await tx.query('SELECT ' + columns + ' FROM finance_invoices WHERE id=$1', [id]))[0];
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
