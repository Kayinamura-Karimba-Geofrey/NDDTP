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
const events = 'welfare_events';
const categories = ['FINANCIAL', 'EMERGENCY', 'EDUCATION', 'HOUSING', 'HEALTH'];
// Amounts are whole Rwandan francs.
const schema = `
CREATE TABLE welfare_programs(
 id text PRIMARY KEY,code text UNIQUE NOT NULL,name text NOT NULL,category text NOT NULL,description text NOT NULL,
 budget bigint NOT NULL CHECK (budget>=0),"maxAward" bigint NOT NULL CHECK ("maxAward">0),
 status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CLOSED')),
 "createdBy" text NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE welfare_requests(
 id text PRIMARY KEY,reference text UNIQUE NOT NULL,"programId" text NOT NULL REFERENCES welfare_programs(id),
 "userId" text NOT NULL,"userName" text NOT NULL,amount bigint NOT NULL CHECK (amount>0),reason text NOT NULL,
 urgent boolean NOT NULL DEFAULT false,
 status text NOT NULL CHECK (status IN ('PENDING','APPROVED','REJECTED','PAID','CANCELLED')),
 "approvedAmount" bigint CHECK ("approvedAmount">0 AND "approvedAmount"<=amount),
 "reviewerName" text,comments text,"decidedAt" timestamptz,"paidBy" text,"paidAt" timestamptz,
 "submittedAt" timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX welfare_one_pending ON welfare_requests("programId","userId") WHERE status='PENDING';
CREATE INDEX welfare_owner ON welfare_requests("userId","submittedAt");
CREATE INDEX welfare_queue ON welfare_requests(status,urgent,"submittedAt");
${outboxTable(events)}
`;
function text(value: unknown, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new BadRequestException('Invalid or missing text field');
  return value.trim();
}
function money(value: unknown, message: string, min = 1) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > 1e12)
    throw new BadRequestException(message);
  return value;
}
// Program events go to Audit only. Request events notify the requester, and new requests
// notify everyone holding welfare.manage. Notices carry the reference, never the reason.
function record(tx: EntityManager, action: string, actor: string, ref: string, owner?: string) {
  return enqueue(tx, events, { action, actor, reference: ref, owner });
}
const committed = `(SELECT coalesce(sum(r."approvedAmount"),0) FROM welfare_requests r
 WHERE r."programId"=p.id AND r.status IN ('APPROVED','PAID'))`;
const publicPrograms = `SELECT p.id,p.code,p.name,p.category,p.description,p."maxAward"::float8 AS "maxAward",p.status FROM welfare_programs p`;
const managedPrograms = `SELECT p.id,p.code,p.name,p.category,p.description,p."maxAward"::float8 AS "maxAward",p.status,
 p.budget::float8 AS budget,${committed}::float8 AS committed,(p.budget-${committed})::float8 AS remaining FROM welfare_programs p`;
const requests = `SELECT r.id,r.reference,r."programId",r."userId",r."userName",r.amount::float8 AS amount,r.reason,r.urgent,
 r.status,r."approvedAmount"::float8 AS "approvedAmount",r."reviewerName",r.comments,r."decidedAt",r."paidAt",r."submittedAt",
 p.name AS "programName",p.code AS "programCode" FROM welfare_requests r JOIN welfare_programs p ON p.id=r."programId"`;
@Controller()
class Welfare {
  constructor(private db: DataSource) {}
  @Get('programs') @Access('self') programs(
    @Identity() person: IdentityInfo,
    @Query('status') status?: string,
  ) {
    // Budgets are for welfare managers; everyone else sees active programs and award limits.
    if (person.can('welfare.manage'))
      return this.db.query(
        managedPrograms +
          (status === 'ALL' ? '' : " WHERE p.status='ACTIVE'") +
          ' ORDER BY p.name,p.id',
      );
    return this.db.query(publicPrograms + " WHERE p.status='ACTIVE' ORDER BY p.name,p.id");
  }
  @Post('programs') @Access('welfare.manage') create(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const code = text(body?.code, 32).toUpperCase();
    if (!/^[A-Z0-9_-]+$/.test(code)) throw new BadRequestException('Invalid program code');
    const category = body.category ?? 'FINANCIAL';
    if (typeof category !== 'string' || !categories.includes(category))
      throw new BadRequestException('Invalid category');
    const budget = money(body.budget, 'Budget must be a whole amount', 0);
    const maxAward = money(body.maxAward, 'Maximum award must be a positive whole amount');
    const values = [
      code,
      text(body.name, 160),
      category,
      body.description ? text(body.description, 2000) : '',
      budget,
      maxAward,
    ];
    return this.db.transaction(async (tx) => {
      const id = randomUUID();
      const [created] = await tx.query(
        `INSERT INTO welfare_programs(id,code,name,category,description,budget,"maxAward","createdBy")
 VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id`,
        [id, ...values, actor.id],
      );
      if (!created) throw new ConflictException('Program code already exists');
      await record(tx, 'program_created', actor.id, code);
      return (await tx.query(managedPrograms + ' WHERE p.id=$1', [id]))[0];
    });
  }
  @Patch('programs/:id') @Access('welfare.manage') edit(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    if (status !== undefined && status !== 'ACTIVE' && status !== 'CLOSED')
      throw new BadRequestException('Set status to ACTIVE or CLOSED');
    const budget =
      body?.budget === undefined
        ? undefined
        : money(body.budget, 'Budget must be a whole amount', 0);
    if (status === undefined && budget === undefined)
      throw new BadRequestException('Change the status or the budget');
    return this.db.transaction(async (tx) => {
      // Approvals hold the same lock, so the budget cannot drop below what they commit.
      const [item] = await tx.query(
        `SELECT p.code,p.status,${committed}::float8 AS committed FROM welfare_programs p WHERE p.id=$1 FOR UPDATE`,
        [id],
      );
      if (!item) throw new NotFoundException();
      if (budget !== undefined) {
        if (budget < item.committed)
          throw new ConflictException('Budget is below the amount already approved');
        await tx.query('UPDATE welfare_programs SET budget=$2 WHERE id=$1', [id, budget]);
        await record(tx, 'budget_changed', actor.id, item.code);
      }
      if (status !== undefined && status !== item.status) {
        await tx.query('UPDATE welfare_programs SET status=$2 WHERE id=$1', [id, status]);
        await record(
          tx,
          status === 'CLOSED' ? 'program_closed' : 'program_reopened',
          actor.id,
          item.code,
        );
      }
      return (await tx.query(managedPrograms + ' WHERE p.id=$1', [id]))[0];
    });
  }
  @Get('requests/me') @Access('self') mine(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.list(q, person.id);
  }
  @Get('requests/pending') @Access('welfare.manage') pending(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.list({ ...q, status: 'PENDING' }, undefined, person.id);
  }
  @Get('requests') @Access('welfare.manage') all(@Query() q: QueryParams) {
    return this.list(q);
  }
  private async list(q: QueryParams, user?: string, exclude?: string) {
    const paging = pagination(q);
    const where =
      ' WHERE ($1::text IS NULL OR r."userId"=$1) AND ($2::text IS NULL OR r.status=$2) AND ($3::text IS NULL OR r."userId"<>$3) AND ($4::text IS NULL OR r."programId"=$4)';
    const args = [user ?? null, q.status || null, exclude ?? null, q.programId || null];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM welfare_requests r' + where,
      args,
    );
    // Urgent requests come first in review queues.
    const order = exclude
      ? ' ORDER BY r.urgent DESC,r."submittedAt",r.id'
      : ' ORDER BY r."submittedAt" DESC,r.id';
    const rows = await this.db.query(requests + where + order + ' LIMIT $5 OFFSET $6', [
      ...args,
      paging.limit,
      paging.offset,
    ]);
    return envelope(rows, Number(total), paging);
  }
  @Post('requests') @Access('self') submit(@Identity() person: IdentityInfo, @Body() body: Input) {
    const programId = text(body?.programId);
    const amount = money(body.amount, 'Amount must be a positive whole amount');
    const reason = text(body.reason, 4000);
    const urgent = body.urgent ?? false;
    if (typeof urgent !== 'boolean') throw new BadRequestException('Urgent must be true or false');
    return this.db.transaction(async (tx) => {
      const [program] = await tx.query(
        `SELECT status,"maxAward"::float8 AS "maxAward" FROM welfare_programs WHERE id=$1 FOR SHARE`,
        [programId],
      );
      if (!program) throw new NotFoundException('Program not found');
      if (program.status !== 'ACTIVE') throw new ConflictException('Program is closed');
      if (amount > program.maxAward)
        throw new BadRequestException('Amount exceeds the program maximum of ' + program.maxAward);
      const id = randomUUID(),
        ref = 'WF-' + id.slice(0, 13).toUpperCase();
      const [created] = await tx.query(
        `INSERT INTO welfare_requests(id,reference,"programId","userId","userName",amount,reason,urgent,status)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,'PENDING') ON CONFLICT DO NOTHING RETURNING id`,
        [id, ref, programId, person.id, person.email, amount, reason, urgent],
      );
      if (!created)
        throw new ConflictException('You already have a pending request for this program');
      await record(tx, 'request_submitted', person.id, ref, person.id);
      return (await tx.query(requests + ' WHERE r.id=$1', [id]))[0];
    });
  }
  @Patch('requests/:id/status') @Access('self') decide(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    if (!['APPROVED', 'REJECTED', 'PAID', 'CANCELLED'].includes(String(status)))
      throw new BadRequestException('Invalid status');
    const comments = body.comments ? text(body.comments, 2000) : null;
    const manager = actor.can('welfare.manage');
    return this.db.transaction(async (tx) => {
      const [found] = await tx.query(
        'SELECT "programId","userId" FROM welfare_requests WHERE id=$1',
        [id],
      );
      const owner = !!found && found.userId === actor.id;
      if (!found || (!owner && !manager)) throw new NotFoundException();
      if (status === 'CANCELLED' ? !owner : !manager || owner)
        throw new ForbiddenException(
          status === 'CANCELLED' ? undefined : 'Another manager must decide your request',
        );
      // Lock the program first: approvals across requests serialize on its budget.
      const [program] = await tx.query(
        `SELECT p.budget::float8 AS budget,${committed}::float8 AS committed FROM welfare_programs p WHERE p.id=$1 FOR UPDATE`,
        [found.programId],
      );
      const [item] = await tx.query('SELECT * FROM welfare_requests WHERE id=$1 FOR UPDATE', [id]);
      const from = status === 'PAID' ? 'APPROVED' : 'PENDING';
      if (item.status !== from)
        throw new ConflictException('Request is ' + item.status.toLowerCase());
      if (status === 'APPROVED') {
        const approved =
          body.approvedAmount === undefined
            ? Number(item.amount)
            : money(body.approvedAmount, 'Approved amount must be a positive whole amount');
        if (approved > Number(item.amount))
          throw new BadRequestException('Approved amount exceeds the request');
        if (approved > program.budget - program.committed)
          throw new ConflictException('Program budget is insufficient');
        await tx.query(
          `UPDATE welfare_requests SET status='APPROVED',"approvedAmount"=$2,"reviewerName"=$3,comments=$4,"decidedAt"=now() WHERE id=$1`,
          [id, approved, actor.email, comments],
        );
      } else if (status === 'REJECTED') {
        await tx.query(
          `UPDATE welfare_requests SET status='REJECTED',"reviewerName"=$2,comments=$3,"decidedAt"=now() WHERE id=$1`,
          [id, actor.email, comments],
        );
      } else if (status === 'PAID') {
        await tx.query(
          `UPDATE welfare_requests SET status='PAID',"paidBy"=$2,"paidAt"=now() WHERE id=$1`,
          [id, actor.email],
        );
      } else {
        await tx.query(
          `UPDATE welfare_requests SET status='CANCELLED',"decidedAt"=now() WHERE id=$1`,
          [id],
        );
      }
      await record(
        tx,
        'request_' + String(status).toLowerCase(),
        actor.id,
        item.reference,
        item.userId,
      );
      return (await tx.query(requests + ' WHERE r.id=$1', [id]))[0];
    });
  }
}
export const welfare: Service = {
  name: 'welfare',
  port: 3009,
  controller: Welfare,
  schema,
  internal: true,
  tables: ['welfare_programs', 'welfare_requests', events],
  worker: (db) =>
    startOutbox(db, {
      table: events,
      source: 'welfare',
      notify: 'welfare-events',
      title: (event) =>
        'Welfare request ' + event.reference + ' ' + event.action.replace('request_', ''),
      reviewers: (event) => (event.action === 'request_submitted' ? 'welfare-managers' : undefined),
    }),
  async seed(db) {
    await db.query(
      `INSERT INTO welfare_programs(id,code,name,category,description,budget,"maxAward","createdBy")
 VALUES ('wp1','HARDSHIP','Hardship Fund','EMERGENCY','Development program',5000000,500000,'seed')
 ON CONFLICT DO NOTHING`,
    );
  },
};
if (import.meta.main) await start(welfare);
