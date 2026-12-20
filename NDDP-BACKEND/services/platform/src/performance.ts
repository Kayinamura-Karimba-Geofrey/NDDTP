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
const events = 'performance_events';
const schema = `
CREATE TABLE performance_cycles(
 id text PRIMARY KEY,name text UNIQUE NOT NULL,"startDate" date NOT NULL,"endDate" date NOT NULL CHECK ("endDate">="startDate"),
 status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),"createdBy" text NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE performance_objectives(
 id text PRIMARY KEY,"userId" text NOT NULL,"userName" text NOT NULL,title text NOT NULL,description text NOT NULL,
 "dueDate" date NOT NULL,progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
 status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','COMPLETED','CANCELLED')),
 "createdAt" timestamptz NOT NULL DEFAULT now(),"updatedAt" timestamptz NOT NULL DEFAULT now());
CREATE INDEX performance_objective_owner ON performance_objectives("userId","dueDate");
CREATE TABLE performance_reviews(
 id text PRIMARY KEY,"reviewNumber" text UNIQUE NOT NULL,"cycleId" text NOT NULL REFERENCES performance_cycles(id),
 "userId" text NOT NULL,"userName" text NOT NULL,"selfAssessment" text NOT NULL,"selfRating" integer NOT NULL CHECK ("selfRating" BETWEEN 1 AND 5),
 status text NOT NULL CHECK (status IN ('PENDING_REVIEW','COMPLETED')),"submittedAt" timestamptz NOT NULL DEFAULT now(),
 "reviewerId" text,"reviewerName" text,rating integer CHECK (rating BETWEEN 1 AND 5),"reviewerComments" text,"reviewedAt" timestamptz,
 UNIQUE("cycleId","userId"));
CREATE INDEX performance_review_queue ON performance_reviews(status,"submittedAt");
${outboxTable(events)}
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
function rating(value: unknown) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 5)
    throw new BadRequestException('Rating must be 1 to 5');
  return value;
}
// Cycle changes go to Audit only. Review events also notify the employee, and new
// submissions notify everyone holding performance.review.
function record(
  tx: EntityManager,
  action: string,
  actor: string,
  reference: string,
  owner?: string,
) {
  return enqueue(tx, events, { action, actor, reference, owner });
}
const objectiveColumns = `id,"userId","userName",title,description,to_char("dueDate",'YYYY-MM-DD') AS "dueDate",progress,status,"createdAt","updatedAt"`;
const cycleColumns = `id,name,to_char("startDate",'YYYY-MM-DD') AS "startDate",to_char("endDate",'YYYY-MM-DD') AS "endDate",status,"createdAt"`;
const reviews = `SELECT r.*,c.name AS "cycleName" FROM performance_reviews r JOIN performance_cycles c ON c.id=r."cycleId"`;
@Controller()
class Performance {
  constructor(private db: DataSource) {}
  @Get('cycles') @Access('self') cycles() {
    return this.db.query(
      'SELECT ' + cycleColumns + ' FROM performance_cycles ORDER BY "startDate" DESC,name',
    );
  }
  @Post('cycles') @Access('performance.manage') createCycle(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const name = text(body?.name, 120),
      startDate = date(body.startDate),
      endDate = date(body.endDate);
    if (endDate < startDate) throw new BadRequestException('End must not precede start');
    return this.db.transaction(async (tx) => {
      const [item] = await tx.query(
        `INSERT INTO performance_cycles(id,name,"startDate","endDate","createdBy") VALUES($1,$2,$3,$4,$5)
 ON CONFLICT DO NOTHING RETURNING ` + cycleColumns,
        [randomUUID(), name, startDate, endDate, actor.id],
      );
      if (!item) throw new ConflictException('A cycle with this name already exists');
      await record(tx, 'cycle_opened', actor.id, item.id);
      return item;
    });
  }
  @Patch('cycles/:id') @Access('performance.manage') editCycle(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    if (status !== 'OPEN' && status !== 'CLOSED')
      throw new BadRequestException('Set status to OPEN or CLOSED');
    return this.db.transaction(async (tx) => {
      // Waits for in-flight submissions, which hold a share lock on the cycle.
      const [item] = await tx.query(
        'SELECT status FROM performance_cycles WHERE id=$1 FOR UPDATE',
        [id],
      );
      if (!item) throw new NotFoundException();
      if (item.status !== status) {
        await tx.query('UPDATE performance_cycles SET status=$2 WHERE id=$1', [id, status]);
        await record(tx, status === 'OPEN' ? 'cycle_reopened' : 'cycle_closed', actor.id, id);
      }
      return (
        await tx.query('SELECT ' + cycleColumns + ' FROM performance_cycles WHERE id=$1', [id])
      )[0];
    });
  }
  @Get('objectives/me') @Access('self') myObjectives(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.objectives(q, person.id);
  }
  @Get('objectives') @Access('performance.review') teamObjectives(@Query() q: QueryParams) {
    return this.objectives(q, q.userId || undefined);
  }
  private async objectives(q: QueryParams, user?: string) {
    const paging = pagination(q);
    const where =
      ' FROM performance_objectives WHERE ($1::text IS NULL OR "userId"=$1) AND ($2::text IS NULL OR status=$2)';
    const args = [user ?? null, q.status || null];
    const [{ total }] = await this.db.query('SELECT count(*) AS total' + where, args);
    const rows = await this.db.query(
      'SELECT ' + objectiveColumns + where + ' ORDER BY "dueDate",id LIMIT $3 OFFSET $4',
      [...args, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('objectives') @Access('self') async createObjective(
    @Identity() person: IdentityInfo,
    @Body() body: Input,
  ) {
    const [item] = await this.db.query(
      `INSERT INTO performance_objectives(id,"userId","userName",title,description,"dueDate")
 VALUES($1,$2,$3,$4,$5,$6) RETURNING ` + objectiveColumns,
      [
        randomUUID(),
        person.id,
        person.email,
        text(body?.title, 160),
        body.description ? text(body.description, 1000) : '',
        date(body.dueDate),
      ],
    );
    return item;
  }
  @Patch('objectives/:id') @Access('self') async editObjective(
    @Identity() person: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const cancel = body?.status === 'CANCELLED';
    const progress = body?.progress;
    if (
      !cancel &&
      (typeof progress !== 'number' ||
        !Number.isInteger(progress) ||
        progress < 0 ||
        progress > 100)
    )
      throw new BadRequestException('Set progress from 0 to 100, or status CANCELLED');
    // Reaching 100% completes the objective. Only the owner can change it, and only while active.
    const [rows] = await this.db.query(
      `UPDATE performance_objectives SET ` +
        (cancel
          ? `status='CANCELLED'`
          : `progress=$3,status=CASE WHEN $3=100 THEN 'COMPLETED' ELSE 'ACTIVE' END`) +
        `,"updatedAt"=now() WHERE id=$1 AND "userId"=$2 AND status='ACTIVE' RETURNING ` +
        objectiveColumns,
      cancel ? [id, person.id] : [id, person.id, progress],
    );
    if (rows.length) return rows[0];
    const [found] = await this.db.query(
      'SELECT status FROM performance_objectives WHERE id=$1 AND "userId"=$2',
      [id, person.id],
    );
    if (!found) throw new NotFoundException();
    throw new ConflictException('Objective is already closed');
  }
  @Get('reviews/me') @Access('self') myReviews(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.reviews(q, person.id);
  }
  @Get('reviews/pending') @Access('performance.review') pending(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.reviews({ ...q, status: 'PENDING_REVIEW' }, undefined, person.id);
  }
  @Get('reviews') @Access('performance.manage') allReviews(@Query() q: QueryParams) {
    return this.reviews(q);
  }
  private async reviews(q: QueryParams, user?: string, exclude?: string) {
    const paging = pagination(q);
    const where =
      ' WHERE ($1::text IS NULL OR r."userId"=$1) AND ($2::text IS NULL OR r.status=$2) AND ($3::text IS NULL OR r."userId"<>$3) AND ($4::text IS NULL OR r."cycleId"=$4)';
    const args = [user ?? null, q.status || null, exclude ?? null, q.cycleId || null];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM performance_reviews r' + where,
      args,
    );
    const rows = await this.db.query(
      reviews + where + ' ORDER BY r."submittedAt" DESC,r.id LIMIT $5 OFFSET $6',
      [...args, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('reviews') @Access('self') submit(@Identity() person: IdentityInfo, @Body() body: Input) {
    const cycleId = text(body?.cycleId),
      assessment = text(body.selfAssessment, 4000),
      selfRating = rating(body.selfRating);
    return this.db.transaction(async (tx) => {
      const [cycle] = await tx.query(
        'SELECT status FROM performance_cycles WHERE id=$1 FOR SHARE',
        [cycleId],
      );
      if (!cycle) throw new NotFoundException('Review cycle not found');
      if (cycle.status !== 'OPEN') throw new ConflictException('Review cycle is closed');
      const id = randomUUID(),
        reference = 'PR-' + id.slice(0, 13).toUpperCase();
      const [created] = await tx.query(
        `INSERT INTO performance_reviews(id,"reviewNumber","cycleId","userId","userName","selfAssessment","selfRating",status)
 VALUES($1,$2,$3,$4,$5,$6,$7,'PENDING_REVIEW') ON CONFLICT DO NOTHING RETURNING id`,
        [id, reference, cycleId, person.id, person.email, assessment, selfRating],
      );
      if (!created) throw new ConflictException('You already submitted a review for this cycle');
      await record(tx, 'review_submitted', person.id, reference, person.id);
      return (await tx.query(reviews + ' WHERE r.id=$1', [id]))[0];
    });
  }
  @Patch('reviews/:id') @Access('performance.review') complete(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const score = rating(body?.rating),
      comments = text(body.comments, 4000);
    return this.db.transaction(async (tx) => {
      const [item] = await tx.query('SELECT * FROM performance_reviews WHERE id=$1 FOR UPDATE', [
        id,
      ]);
      if (!item) throw new NotFoundException();
      if (item.userId === actor.id) throw new ForbiddenException('Another reviewer must rate you');
      if (item.status !== 'PENDING_REVIEW')
        throw new ConflictException('Review is already complete');
      await tx.query(
        `UPDATE performance_reviews SET status='COMPLETED',"reviewerId"=$2,"reviewerName"=$3,rating=$4,"reviewerComments"=$5,"reviewedAt"=now() WHERE id=$1`,
        [id, actor.id, actor.email, score, comments],
      );
      await record(tx, 'review_completed', actor.id, item.reviewNumber, item.userId);
      return (await tx.query(reviews + ' WHERE r.id=$1', [id]))[0];
    });
  }
}
export const performance: Service = {
  name: 'performance',
  port: 3012,
  controller: Performance,
  schema,
  internal: true,
  tables: ['performance_cycles', 'performance_objectives', 'performance_reviews', events],
  worker: (db) =>
    startOutbox(db, {
      table: events,
      source: 'performance',
      notify: 'performance-events',
      title: (event) =>
        'Performance review ' + event.reference + ' ' + event.action.replace('review_', ''),
      reviewers: (event) =>
        event.action === 'review_submitted' ? 'performance-reviewers' : undefined,
    }),
  async seed(db) {
    await db.query(
      `INSERT INTO performance_cycles(id,name,"startDate","endDate","createdBy")
 VALUES ('pc1','Development annual review','2026-01-01','2026-12-31','seed') ON CONFLICT DO NOTHING`,
    );
  },
};
if (import.meta.main) await start(performance);
