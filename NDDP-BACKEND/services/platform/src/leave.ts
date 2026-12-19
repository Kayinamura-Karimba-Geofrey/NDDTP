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
  Subject,
  start,
  pagination,
  envelope,
} from './platform.js';
import { record, startDelivery } from './leave-events.js';

type Input = Record<string, unknown>;
type QueryParams = Record<string, string>;
const schema = `
CREATE TABLE leave_types(id text PRIMARY KEY,code text UNIQUE NOT NULL,name text NOT NULL,"maxDays" integer NOT NULL CHECK ("maxDays" BETWEEN 0 AND 366),"isPaid" boolean NOT NULL,description text NOT NULL);
CREATE TABLE leave_holidays(date date PRIMARY KEY,name text NOT NULL);
CREATE TABLE leave_requests(
 id text PRIMARY KEY,"requestNumber" text UNIQUE NOT NULL,"userId" text NOT NULL,"employeeName" text NOT NULL,
 "leaveTypeId" text NOT NULL REFERENCES leave_types(id),"startDate" date NOT NULL,"endDate" date NOT NULL,
 duration text NOT NULL,"totalDays" real NOT NULL CHECK ("totalDays">0),reason text NOT NULL,
 status text NOT NULL CHECK (status IN ('PENDING_APPROVAL','APPROVED','REJECTED','CANCELLED')),
 "submittedAt" timestamptz NOT NULL DEFAULT now(),"approverName" text,comments text,"decidedAt" timestamptz);
CREATE INDEX leave_owner ON leave_requests("userId","startDate");
CREATE INDEX leave_queue ON leave_requests(status,"submittedAt");
CREATE TABLE leave_adjustments(id text PRIMARY KEY,owner text NOT NULL,year integer NOT NULL,kind text NOT NULL REFERENCES leave_types(id),days real NOT NULL,reason text NOT NULL,actor text NOT NULL);
CREATE TABLE leave_events(sequence bigint GENERATED ALWAYS AS IDENTITY,id text PRIMARY KEY,action text NOT NULL,actor text NOT NULL,owner text,reference text NOT NULL,created timestamptz DEFAULT now(),retry_at timestamptz DEFAULT now(),delivered timestamptz);
CREATE INDEX leave_pending_events ON leave_events(retry_at) WHERE delivered IS NULL;
`;
function text(value: unknown, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new BadRequestException('Invalid or missing text field');
  return value.trim();
}
function date(value: unknown) {
  const day = text(value, 10);
  if (
    !/^\d{4}-\d\d-\d\d$/.test(day) ||
    !Number.isFinite(Date.parse(day)) ||
    new Date(day).toISOString().slice(0, 10) !== day
  )
    throw new BadRequestException('Use a valid calendar date');
  return day;
}
function yearOf(value: unknown) {
  const year = Number(value ?? new Date().getUTCFullYear());
  if (!Number.isInteger(year) || year < 2000 || year > 9999)
    throw new BadRequestException('Invalid leave year');
  return year;
}
async function lock(tx: EntityManager, user: string) {
  // All balance-changing transactions serialize on the employee, including simultaneous submissions.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [user]);
}
async function balances(db: EntityManager, year: number, user?: string) {
  return db.query(
    `WITH people AS (
 SELECT $1::text AS owner WHERE $1 IS NOT NULL
 UNION SELECT "userId" FROM leave_requests WHERE $1 IS NULL
 UNION SELECT owner FROM leave_adjustments WHERE $1 IS NULL),
 usage AS (SELECT "userId", "leaveTypeId",sum("totalDays") FILTER(WHERE status='APPROVED') used,
 sum("totalDays") FILTER(WHERE status='PENDING_APPROVAL') pending
 FROM leave_requests WHERE extract(year FROM "startDate")=$2 AND ($1 IS NULL OR "userId"=$1) GROUP BY 1,2),
 adjustment AS (SELECT owner,kind,sum(days) delta FROM leave_adjustments WHERE year=$2 GROUP BY 1,2)
 SELECT p.owner||':'||t.id||':'||$2::int AS id,p.owner AS "userId",$2::int AS year,t.id AS "leaveTypeId",
 json_build_object('id',t.id,'name',t.name) AS "leaveType",t."maxDays"+coalesce(a.delta,0) AS "totalDays",
 coalesce(u.used,0) AS "usedDays",coalesce(u.pending,0) AS "pendingDays",
 t."maxDays"+coalesce(a.delta,0)-coalesce(u.used,0)-coalesce(u.pending,0) AS "availableDays"
 FROM people p CROSS JOIN leave_types t LEFT JOIN usage u ON u."userId"=p.owner AND u."leaveTypeId"=t.id
 LEFT JOIN adjustment a ON a.owner=p.owner AND a.kind=t.id ORDER BY p.owner,t.name`,
    [user ?? null, year],
  );
}
async function balance(tx: EntityManager, user: string, year: number, kind: string) {
  const rows: { leaveTypeId: string; availableDays: number }[] = await balances(tx, year, user);
  const found = rows.find((r) => r.leaveTypeId === kind);
  if (!found) throw new BadRequestException('Unknown leave type');
  return found.availableDays;
}
const selection = `SELECT r.*,to_char(r."startDate",'YYYY-MM-DD') AS "startDate",to_char(r."endDate",'YYYY-MM-DD') AS "endDate",t.name AS "leaveTypeName" FROM leave_requests r JOIN leave_types t ON r."leaveTypeId"=t.id`;
@Controller()
class Leave {
  constructor(private db: DataSource) {}
  @Get('leave-types') @Access('self') types() {
    return this.db.query('SELECT * FROM leave_types ORDER BY name');
  }
  @Post('leave-types') @Access('leave.manage') createType(
    @Subject() actor: string,
    @Body() body: Input,
  ) {
    const code = text(body?.code, 32).toUpperCase(),
      name = text(body.name),
      days = body.maxDays,
      paid = body.paid ?? true;
    if (
      !/^[A-Z0-9_-]+$/.test(code) ||
      typeof days !== 'number' ||
      !Number.isInteger(days) ||
      days < 0 ||
      days > 366 ||
      typeof paid !== 'boolean'
    )
      throw new BadRequestException('Invalid leave type');
    return this.db.transaction(async (tx) => {
      const [item] = await tx.query(
        'INSERT INTO leave_types VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING *',
        [randomUUID(), code, name, days, paid, body.description ? text(body.description, 500) : ''],
      );
      if (!item) throw new ConflictException('Leave code already exists');
      await record(tx, 'type_created', actor, item.id);
      return item;
    });
  }
  @Get('public-holidays') @Access('self') holidays() {
    return this.db.query(
      "SELECT to_char(date,'YYYY-MM-DD') AS date,name FROM leave_holidays ORDER BY date",
    );
  }
  @Post('public-holidays') @Access('leave.manage') holiday(
    @Subject() actor: string,
    @Body() input: Input,
  ) {
    const day = date(input?.date);
    return this.db.transaction(async (tx) => {
      const [item] = await tx.query(
        'INSERT INTO leave_holidays VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING name',
        [day, text(input.name)],
      );
      if (!item) throw new ConflictException('Holiday already exists');
      await record(tx, 'holiday_created', actor, day);
      return { ...item, date: day };
    });
  }
  @Get('leave-balances/me') @Access('self') mine(
    @Subject() user: string,
    @Query('year') year?: string,
  ) {
    return balances(this.db.manager, yearOf(year), user);
  }
  @Get('leave-balances') @Access('leave.manage') all(
    @Query('year') year?: string,
    @Query('userId') user?: string,
  ) {
    return balances(this.db.manager, yearOf(year), user);
  }
  @Post('leave-balances/adjust')
  @Access('leave.manage')
  adjust(@Subject() actor: string, @Body() body: Input) {
    const user = text(body?.userId),
      kind = text(body.leaveTypeId),
      year = yearOf(body.year),
      days = body.daysToAdjust;
    if (actor === user) throw new ForbiddenException('Another manager must adjust your balance');
    if (
      typeof days !== 'number' ||
      !Number.isInteger(days * 2) ||
      days === 0 ||
      Math.abs(days) > 366
    )
      throw new BadRequestException('Use half or whole days');
    return this.db.transaction(async (tx) => {
      await lock(tx, user);
      const availableDays = (await balance(tx, user, year, kind)) + days;
      if (availableDays < 0) throw new ConflictException('Adjustment would overdraw the balance');
      const id = randomUUID();
      await tx.query('INSERT INTO leave_adjustments VALUES($1,$2,$3,$4,$5,$6,$7)', [
        id,
        user,
        year,
        kind,
        days,
        text(body.reason, 500),
        actor,
      ]);
      await record(tx, 'balance_adjusted', actor, id, user);
      return { id, availableDays };
    });
  }
  @Get('leave-requests/me') @Access('self') personal(
    @Subject() id: string,
    @Query() q: QueryParams,
  ) {
    return this.list(q, id);
  }
  @Get('leave-requests') @Access('leave.approve') requests(@Query() q: QueryParams) {
    return this.list(q);
  }
  @Get('leave-requests/pending-approvals') @Access('leave.approve') pending(
    @Subject() id: string,
    @Query() q: QueryParams,
  ) {
    return this.list({ ...q, status: 'PENDING_APPROVAL' }, undefined, id);
  }
  private async list(q: QueryParams, user?: string, exclude?: string) {
    const paging = pagination(q);
    const where =
      ' WHERE ($1::text IS NULL OR r."userId"=$1) AND ($2::text IS NULL OR r.status=$2) AND ($3::text IS NULL OR r."userId"<>$3)';
    const args = [user ?? null, q.status || null, exclude ?? null];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM leave_requests r' + where,
      args,
    );
    const rows = await this.db.query(
      selection + where + ' ORDER BY r."submittedAt" DESC LIMIT $4 OFFSET $5',
      [...args, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('leave-requests')
  @Access('self')
  submit(@Identity() person: IdentityInfo, @Body() body: Input) {
    const start = date(body?.startDate),
      end = date(body.endDate),
      kind = text(body.leaveTypeId),
      duration = body.duration ?? 'Full Day';
    const year = yearOf(start.slice(0, 4));
    if (end < start || end.slice(0, 4) !== start.slice(0, 4))
      throw new BadRequestException('Choose consecutive dates within one calendar year');
    if (
      !['Full Day', 'Half Day (AM)', 'Half Day (PM)'].includes(String(duration)) ||
      typeof duration !== 'string' ||
      (duration !== 'Full Day' && start !== end)
    )
      throw new BadRequestException('Half days require a single date');
    const reason = body.reason ? text(body.reason, 1000) : '';
    return this.db.transaction(async (tx) => {
      await lock(tx, person.id);
      const [{ days }] = await tx.query(
        `SELECT count(*)::int AS days FROM generate_series(0,$2::date-$1::date) n
 WHERE extract(isodow FROM $1::date+n)<=5 AND NOT EXISTS(SELECT FROM leave_holidays WHERE date=$1::date+n)`,
        [start, end],
      );
      if (!days) throw new BadRequestException('No working days in this period');
      const total = duration === 'Full Day' ? days : 0.5;
      const [overlap] = await tx.query(
        `SELECT id FROM leave_requests WHERE "userId"=$1 AND status IN ('APPROVED','PENDING_APPROVAL')
 AND "startDate"<=$3 AND "endDate">=$2 AND (duration='Full Day' OR $4='Full Day' OR duration=$4) LIMIT 1`,
        [person.id, start, end, duration],
      );
      if (overlap) throw new ConflictException('Leave dates overlap an existing request');
      if (total > (await balance(tx, person.id, year, kind)))
        throw new ConflictException('Insufficient available days');
      const id = randomUUID(),
        reference = 'LV-' + id.slice(0, 13).toUpperCase();
      await tx.query(
        `INSERT INTO leave_requests(id,"requestNumber","userId","employeeName","leaveTypeId","startDate","endDate",duration,"totalDays",reason,status)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'PENDING_APPROVAL')`,
        [id, reference, person.id, person.email, kind, start, end, duration, total, reason],
      );
      await record(tx, 'submitted', person.id, reference, person.id);
      return (await tx.query(selection + ' WHERE r.id=$1', [id]))[0];
    });
  }
  @Patch('leave-requests/:id/status')
  @Access('self')
  decide(@Identity() actor: IdentityInfo, @Param('id') id: string, @Body() body: Input) {
    const status = body?.status;
    if (status !== 'APPROVED' && status !== 'REJECTED' && status !== 'CANCELLED')
      throw new BadRequestException('Invalid decision');
    if (status !== 'CANCELLED' && !actor.can('leave.approve')) throw new ForbiddenException();
    return this.db.transaction(async (tx) => {
      const [item] = await tx.query('SELECT * FROM leave_requests WHERE id=$1 FOR UPDATE', [id]);
      if (!item) throw new NotFoundException();
      if (status === 'CANCELLED' ? item.userId !== actor.id : item.userId === actor.id)
        throw new ForbiddenException();
      if (item.status !== 'PENDING_APPROVAL')
        throw new ConflictException('Request is already closed');
      await lock(tx, item.userId);
      await tx.query(
        'UPDATE leave_requests SET status=$2,"approverName"=$3,comments=$4,"decidedAt"=now() WHERE id=$1',
        [
          id,
          status,
          status === 'CANCELLED' ? null : actor.email,
          body.comments ? text(body.comments, 500) : null,
        ],
      );
      await record(tx, status.toLowerCase(), actor.id, item.requestNumber, item.userId);
      return (await tx.query(selection + ' WHERE r.id=$1', [id]))[0];
    });
  }
}
export const leave: Service = {
  name: 'leave',
  port: 3008,
  worker: startDelivery,
  controller: Leave,
  schema,
  internal: true,
  tables: ['leave_types', 'leave_holidays', 'leave_requests', 'leave_adjustments', 'leave_events'],
  async seed(db) {
    await db.query(
      `INSERT INTO leave_types VALUES ('lt1','ANNUAL','Annual Leave',30,true,'Development allowance'),('lt2','SICK','Sick Leave',15,true,'Development allowance') ON CONFLICT DO NOTHING`,
    );
  },
};
if (import.meta.main) await start(leave);
