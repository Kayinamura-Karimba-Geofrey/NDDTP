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
const events = 'visitor_events';
const idTypes = ['NATIONAL_ID', 'PASSPORT', 'OTHER'];
// Employees host visitors at a site. Security officers approve visits, check visitors in and out
// at the gate, and keep the denied list. Nobody approves or admits their own visitor, and a
// denied visitor is refused both at approval and at the gate. Identity numbers stay in this
// service: audit records and notifications carry only visit references.
const schema = `
CREATE TABLE visitor_sites(
 id text PRIMARY KEY,code text UNIQUE NOT NULL,name text NOT NULL,location text NOT NULL,
 active boolean NOT NULL DEFAULT true,"createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE visitor_visits(
 id text PRIMARY KEY,reference text UNIQUE NOT NULL,"siteId" text NOT NULL REFERENCES visitor_sites(id),
 "hostId" text NOT NULL,"hostName" text NOT NULL,"visitorName" text NOT NULL,organisation text,
 "idType" text NOT NULL CHECK ("idType" IN ('NATIONAL_ID','PASSPORT','OTHER')),"idNumber" text NOT NULL,
 purpose text NOT NULL,"startAt" timestamptz NOT NULL,"endAt" timestamptz NOT NULL,
 status text NOT NULL CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED','CHECKED_IN','CHECKED_OUT')),
 "decidedBy" text,"decidedByName" text,comments text,"decidedAt" timestamptz,badge text,
 "checkedInBy" text,"checkedInAt" timestamptz,"checkedOutBy" text,"checkedOutAt" timestamptz,
 "submittedAt" timestamptz NOT NULL DEFAULT now(),CHECK ("endAt">"startAt"),
 CHECK (status NOT IN ('CHECKED_IN','CHECKED_OUT') OR badge IS NOT NULL));
CREATE INDEX visitor_visit_host ON visitor_visits("hostId","submittedAt");
CREATE INDEX visitor_visit_queue ON visitor_visits(status,"startAt");
CREATE INDEX visitor_visit_person ON visitor_visits("idType","idNumber");
CREATE UNIQUE INDEX visitor_badge_in_use ON visitor_visits("siteId",badge) WHERE status='CHECKED_IN';
CREATE TABLE visitor_denied(
 id text PRIMARY KEY,"idType" text NOT NULL,"idNumber" text NOT NULL,name text NOT NULL,reason text NOT NULL,
 active boolean NOT NULL DEFAULT true,"addedBy" text NOT NULL,"addedByName" text NOT NULL,
 "addedAt" timestamptz NOT NULL DEFAULT now(),"liftedBy" text,"liftedByName" text,"liftedAt" timestamptz);
CREATE UNIQUE INDEX visitor_denied_active ON visitor_denied("idType","idNumber") WHERE active;
${outboxTable(events)}
`;
function text(value: unknown, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new BadRequestException('Invalid or missing text field');
  return value.trim();
}
function optional(value: unknown, max = 200) {
  return value === undefined || value === null || value === '' ? null : text(value, max);
}
function instant(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  )
    throw new BadRequestException('Expected a UTC timestamp');
  return value;
}
// One person is one identity document: the type plus the number without spaces, in capitals.
function identity(body: Input) {
  const idType = body?.idType;
  if (typeof idType !== 'string' || !idTypes.includes(idType))
    throw new BadRequestException('Invalid identity document type');
  const idNumber = text(body.idNumber, 40).replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z0-9-]{4,40}$/.test(idNumber))
    throw new BadRequestException('Identity numbers use letters, digits and hyphens');
  return { idType, idNumber };
}
function record(tx: EntityManager, action: string, actor: string, ref: string, owner?: string) {
  return enqueue(tx, events, { action, actor, reference: ref, owner });
}
// Whether a person is on the active denied list.
const deniedFlag = `EXISTS (SELECT 1 FROM visitor_denied d WHERE d.active AND d."idType"=v."idType" AND d."idNumber"=v."idNumber") AS denied`;
const visits = `SELECT v.*,s.code AS "siteCode",s.name AS "siteName",${deniedFlag}
 FROM visitor_visits v JOIN visitor_sites s ON s.id=v."siteId"`;
// Hosts see their visits without the denied flag: whether someone is denied is for security only.
const hostVisits = `SELECT v.*,s.code AS "siteCode",s.name AS "siteName"
 FROM visitor_visits v JOIN visitor_sites s ON s.id=v."siteId"`;
const earlyArrival = 60 * 60_000;
@Controller()
class Visitor {
  constructor(private db: DataSource) {}
  @Get('sites') @Access('self') sites(
    @Identity() person: IdentityInfo,
    @Query('status') status?: string,
  ) {
    const all = status === 'ALL' && person.can('visitor.manage');
    return this.db.query(
      'SELECT * FROM visitor_sites' + (all ? '' : ' WHERE active') + ' ORDER BY active DESC,code',
    );
  }
  @Post('sites') @Access('visitor.manage') async createSite(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const code = text(body?.code, 20).toUpperCase();
    if (!/^[A-Z0-9-]{2,20}$/.test(code))
      throw new BadRequestException('Codes use letters, digits and hyphens');
    return this.db.transaction(async (tx) => {
      const [site] = await tx.query(
        `INSERT INTO visitor_sites(id,code,name,location) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *`,
        [randomUUID(), code, text(body.name), text(body.location)],
      );
      if (!site) throw new ConflictException('This site code is taken');
      await record(tx, 'site_created', actor.id, code);
      return site;
    });
  }
  @Patch('sites/:id') @Access('visitor.manage') async editSite(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    if (typeof body?.active !== 'boolean')
      throw new BadRequestException('Active must be true or false');
    return this.db.transaction(async (tx) => {
      // An UPDATE with RETURNING comes back from TypeORM as [rows, count].
      const [[site]] = await tx.query(
        'UPDATE visitor_sites SET active=$2 WHERE id=$1 RETURNING *',
        [id, body.active],
      );
      if (!site) throw new NotFoundException();
      await record(tx, body.active ? 'site_opened' : 'site_closed', actor.id, site.code);
      return site;
    });
  }
  @Get('summary') @Access('visitor.manage') async summary() {
    const rows = await this.db.query(
      `SELECT s.id AS "siteId",s.code,s.name,
 count(v.id) FILTER (WHERE v.status='CHECKED_IN')::int AS "onSite",
 count(v.id) FILTER (WHERE v.status='APPROVED' AND v."endAt">now() AND v."startAt"<now()+interval '1 day')::int AS expected,
 count(v.id) FILTER (WHERE v.status='PENDING')::int AS pending
 FROM visitor_sites s LEFT JOIN visitor_visits v ON v."siteId"=s.id
 WHERE s.active GROUP BY s.id ORDER BY s.code`,
    );
    return rows;
  }
  @Get('visits/me') @Access('self') async mine(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    const paging = pagination(q);
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM visitor_visits WHERE "hostId"=$1',
      [person.id],
    );
    const rows = await this.db.query(
      hostVisits + ' WHERE v."hostId"=$1 ORDER BY v."submittedAt" DESC,v.id LIMIT $2 OFFSET $3',
      [person.id, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  // Approval queue: soonest first, without the officer's own visitors.
  @Get('visits/pending') @Access('visitor.manage') pending(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.list({ ...q, status: 'PENDING' }, person.id);
  }
  // The gate: approved visitors due within the hour or already expected, and who is on site.
  @Get('visits/arrivals') @Access('visitor.manage') arrivals(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.list({ ...q, status: 'APPROVED', due: '1' }, person.id);
  }
  @Get('visits/on-site') @Access('visitor.manage') onSite(@Query() q: QueryParams) {
    return this.list({ ...q, status: 'CHECKED_IN' });
  }
  @Get('visits') @Access('visitor.manage') all(@Query() q: QueryParams) {
    return this.list(q, undefined, true);
  }
  private async list(q: QueryParams, exclude?: string, latest = false) {
    const paging = pagination(q);
    const where =
      ' WHERE ($1::text IS NULL OR v.status=$1) AND ($2::text IS NULL OR v."siteId"=$2)' +
      ' AND ($3::text IS NULL OR v."hostId"<>$3)' +
      ` AND ($4::text IS NULL OR (v."startAt"<=now()+interval '1 hour' AND v."endAt">now()))` +
      ' AND ($5::text IS NULL OR v."visitorName" ILIKE $5 OR v.reference ILIKE $5)';
    const search = q.search ? '%' + q.search.replace(/[%_\\]/g, '\\$&') + '%' : null;
    const args = [q.status || null, q.siteId || null, exclude ?? null, q.due || null, search];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM visitor_visits v' + where,
      args,
    );
    const order = latest ? ' ORDER BY v."startAt" DESC,v.id' : ' ORDER BY v."startAt",v.id';
    const rows = await this.db.query(visits + where + order + ' LIMIT $6 OFFSET $7', [
      ...args,
      paging.limit,
      paging.offset,
    ]);
    return envelope(rows, Number(total), paging);
  }
  @Post('visits') @Access('self') request(@Identity() person: IdentityInfo, @Body() body: Input) {
    const startAt = instant(body?.startAt),
      endAt = instant(body.endAt);
    const from = Date.parse(startAt),
      to = Date.parse(endAt);
    if (to <= from) throw new BadRequestException('End must be after start');
    if (to - from > 7 * 86_400_000) throw new BadRequestException('Visits last at most 7 days');
    if (to <= Date.now()) throw new BadRequestException('The visit must not have ended');
    const { idType, idNumber } = identity(body);
    const values = [
      text(body.siteId, 64),
      text(body.visitorName, 120),
      optional(body.organisation, 120),
      idType,
      idNumber,
      text(body.purpose, 1000),
    ];
    return this.db.transaction(async (tx) => {
      const [site] = await tx.query('SELECT active FROM visitor_sites WHERE id=$1', [values[0]]);
      if (!site?.active) throw new BadRequestException('Unknown or closed site');
      const id = randomUUID(),
        ref = 'VR-' + id.slice(0, 13).toUpperCase();
      await tx.query(
        `INSERT INTO visitor_visits(id,reference,"siteId","visitorName",organisation,"idType","idNumber",purpose,
 "hostId","hostName","startAt","endAt",status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'PENDING')`,
        [id, ref, ...values, person.id, person.email, startAt, endAt],
      );
      await record(tx, 'visit_submitted', person.id, ref, person.id);
      return (await tx.query(hostVisits + ' WHERE v.id=$1', [id]))[0];
    });
  }
  // Hosts cancel; security officers approve, reject, check in and check out.
  @Patch('visits/:id') @Access('self') decide(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    const flow: Record<string, string[]> = {
      APPROVED: ['PENDING'],
      REJECTED: ['PENDING'],
      CANCELLED: ['PENDING', 'APPROVED'],
      CHECKED_IN: ['APPROVED'],
      CHECKED_OUT: ['CHECKED_IN'],
    };
    if (typeof status !== 'string' || !Object.hasOwn(flow, status))
      throw new BadRequestException('Invalid status');
    const comments = optional(body.comments, 1000);
    const badge = status === 'CHECKED_IN' ? text(body.badge, 20).toUpperCase() : null;
    return this.db.transaction(async (tx) => {
      const [visit] = await tx.query('SELECT * FROM visitor_visits WHERE id=$1 FOR UPDATE', [id]);
      const host = !!visit && visit.hostId === actor.id;
      if (!visit || (!host && !actor.can('visitor.manage'))) throw new NotFoundException();
      if (!flow[status].includes(visit.status))
        throw new ConflictException('Visit is ' + visit.status.toLowerCase().replace('_', ' '));
      if (status === 'CANCELLED' ? !host : host)
        throw new ForbiddenException(
          status === 'CANCELLED' ? undefined : 'Another security officer must handle your visitor',
        );
      const now = Date.now();
      if (status === 'APPROVED' || status === 'CHECKED_IN') {
        if (new Date(visit.endAt).getTime() <= now)
          throw new ConflictException('The visit has ended');
        // Checked again at the gate, so a denial added after approval still stops the visitor.
        const [denied] = await tx.query(
          'SELECT id FROM visitor_denied WHERE active AND "idType"=$1 AND "idNumber"=$2',
          [visit.idType, visit.idNumber],
        );
        if (denied) throw new ConflictException('This visitor is on the denied list');
      }
      if (status === 'CHECKED_IN') {
        if (new Date(visit.startAt).getTime() - earlyArrival > now)
          throw new ConflictException('Check-in opens an hour before the visit');
        // Two guards handing out the same badge at once: one waits for the other.
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          'visitor-badge:' + visit.siteId + ':' + badge,
        ]);
        const [taken] = await tx.query(
          `SELECT 1 FROM visitor_visits WHERE "siteId"=$1 AND badge=$2 AND status='CHECKED_IN'`,
          [visit.siteId, badge],
        );
        if (taken) throw new ConflictException('Badge ' + badge + ' is already in use');
        await tx.query(
          `UPDATE visitor_visits SET status='CHECKED_IN',badge=$2,"checkedInBy"=$3,"checkedInAt"=now() WHERE id=$1`,
          [id, badge, actor.email],
        );
      } else if (status === 'CHECKED_OUT')
        await tx.query(
          `UPDATE visitor_visits SET status='CHECKED_OUT',"checkedOutBy"=$2,"checkedOutAt"=now() WHERE id=$1`,
          [id, actor.email],
        );
      else if (status === 'CANCELLED')
        await tx.query(`UPDATE visitor_visits SET status='CANCELLED' WHERE id=$1`, [id]);
      else
        await tx.query(
          `UPDATE visitor_visits SET status=$2,"decidedBy"=$3,"decidedByName"=$4,comments=$5,"decidedAt"=now() WHERE id=$1`,
          [id, status, actor.id, actor.email, comments],
        );
      await record(
        tx,
        'visit_' + status.toLowerCase(),
        actor.id,
        visit.reference,
        status === 'CANCELLED' ? undefined : visit.hostId,
      );
      return (await tx.query((host ? hostVisits : visits) + ' WHERE v.id=$1', [id]))[0];
    });
  }
  @Get('denied') @Access('visitor.manage') async denied(@Query() q: QueryParams) {
    const paging = pagination(q);
    const where = q.status === 'ALL' ? '' : ' WHERE active';
    const [{ total }] = await this.db.query('SELECT count(*) AS total FROM visitor_denied' + where);
    const rows = await this.db.query(
      'SELECT * FROM visitor_denied' +
        where +
        ' ORDER BY active DESC,"addedAt" DESC,id LIMIT $1 OFFSET $2',
      [paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('denied') @Access('visitor.manage') deny(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const { idType, idNumber } = identity(body);
    const name = text(body.name, 120),
      reason = text(body.reason, 1000);
    return this.db.transaction(async (tx) => {
      const id = randomUUID();
      const [entry] = await tx.query(
        `INSERT INTO visitor_denied(id,"idType","idNumber",name,reason,"addedBy","addedByName")
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING *`,
        [id, idType, idNumber, name, reason, actor.id, actor.email],
      );
      if (!entry) throw new ConflictException('This person is already on the denied list');
      await record(tx, 'visitor_denied', actor.id, 'DN-' + id.slice(0, 13).toUpperCase());
      return entry;
    });
  }
  // Lifting a denial takes a second officer.
  @Patch('denied/:id') @Access('visitor.manage') lift(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    if (body?.active !== false) throw new BadRequestException('Set active to false to lift');
    return this.db.transaction(async (tx) => {
      const [entry] = await tx.query('SELECT * FROM visitor_denied WHERE id=$1 FOR UPDATE', [id]);
      if (!entry) throw new NotFoundException();
      if (!entry.active) throw new ConflictException('This denial is already lifted');
      if (entry.addedBy === actor.id)
        throw new ForbiddenException('Another security officer must lift your denial');
      const [[row]] = await tx.query(
        `UPDATE visitor_denied SET active=false,"liftedBy"=$2,"liftedByName"=$3,"liftedAt"=now() WHERE id=$1 RETURNING *`,
        [id, actor.id, actor.email],
      );
      await record(tx, 'visitor_cleared', actor.id, 'DN-' + id.slice(0, 13).toUpperCase());
      return row;
    });
  }
}
const titles: Record<string, string> = {
  visit_submitted: 'Visit request {} submitted',
  visit_approved: 'Visit request {} approved',
  visit_rejected: 'Visit request {} rejected',
  visit_checked_in: 'Your visitor for {} has arrived',
  visit_checked_out: 'Your visitor for {} has left',
};
export const visitor: Service = {
  name: 'visitor',
  port: 3021,
  controller: Visitor,
  schema,
  internal: true,
  tables: ['visitor_sites', 'visitor_visits', 'visitor_denied', events],
  worker: (db) =>
    startOutbox(db, {
      table: events,
      source: 'visitor',
      notify: 'visitor-events',
      title: (event) =>
        (titles[event.action] ?? 'Visit request {} updated').replace('{}', event.reference),
      reviewers: (event) => (event.action === 'visit_submitted' ? 'visitor-officers' : undefined),
    }),
  async seed(db) {
    await db.query(
      `INSERT INTO visitor_sites(id,code,name,location)
 VALUES ('vs1','HQ-KIMIHURURA','Ministry of Defence headquarters','Kimihurura, Kigali') ON CONFLICT DO NOTHING`,
    );
  },
};
if (import.meta.main) await start(visitor);
