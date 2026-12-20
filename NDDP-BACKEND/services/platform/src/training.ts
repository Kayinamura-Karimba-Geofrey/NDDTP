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
const modes = ['Classroom', 'Online', 'Blended', 'Field'];
const schema = `
CREATE TABLE training_courses(
 id text PRIMARY KEY,code text UNIQUE NOT NULL,title text NOT NULL,category text NOT NULL,
 "deliveryMode" text NOT NULL,"durationDays" integer NOT NULL CHECK ("durationDays" BETWEEN 1 AND 365),
 capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 1000),description text NOT NULL,
 status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED')),
 "createdBy" text NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE training_enrollments(
 id text PRIMARY KEY,"courseId" text NOT NULL REFERENCES training_courses(id),"userId" text NOT NULL,
 "userName" text NOT NULL,status text NOT NULL CHECK (status IN ('ENROLLED','COMPLETED','WITHDRAWN')),
 "enrolledAt" timestamptz NOT NULL DEFAULT now(),"completedAt" timestamptz,"completedBy" text,
 score integer CHECK (score BETWEEN 0 AND 100),"withdrawnAt" timestamptz);
CREATE UNIQUE INDEX training_one_active ON training_enrollments("courseId","userId") WHERE status='ENROLLED';
CREATE INDEX training_owner ON training_enrollments("userId","enrolledAt");
CREATE INDEX training_roster ON training_enrollments("courseId",status);
`;
const events = 'training_events';
// Course events go to Audit only. Enrolment events also notify the enrolled person,
// and training managers hear about new enrolments.
function record(
  tx: EntityManager,
  action: string,
  actor: string,
  reference: string,
  code: string,
  owner?: string,
) {
  return enqueue(tx, events, {
    action,
    actor,
    reference,
    owner,
    title: 'Training ' + code + ' ' + action.replaceAll('_', ' '),
  });
}
function text(value: unknown, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new BadRequestException('Invalid or missing text field');
  return value.trim();
}
function whole(value: unknown, min: number, max: number, message: string) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new BadRequestException(message);
  return value;
}
function course(body: Input) {
  const code = text(body?.code, 32).toUpperCase();
  if (!/^[A-Z0-9_-]+$/.test(code)) throw new BadRequestException('Invalid course code');
  const mode = body.deliveryMode ?? 'Classroom';
  if (typeof mode !== 'string' || !modes.includes(mode))
    throw new BadRequestException('Invalid delivery mode');
  return [
    code,
    text(body.title, 160),
    body.category ? text(body.category, 80) : 'General',
    mode,
    whole(body.durationDays ?? 1, 1, 365, 'Duration must be 1 to 365 days'),
    whole(body.capacity, 1, 1000, 'Capacity must be 1 to 1000 seats'),
    body.description ? text(body.description, 1000) : '',
  ] as const;
}
// Seat usage counts active enrolments only; completed and withdrawn ones free the seat.
const catalog = `SELECT c.*,(SELECT count(*)::int FROM training_enrollments e WHERE e."courseId"=c.id AND e.status='ENROLLED') AS "enrolledCount" FROM training_courses c`;
const selection = `SELECT e.*,c.code AS "courseCode",c.title AS "courseTitle" FROM training_enrollments e JOIN training_courses c ON c.id=e."courseId"`;
@Controller()
class Training {
  constructor(private db: DataSource) {}
  @Get('courses') @Access('self') async courses(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    const paging = pagination(q);
    // Only managers can see archived courses.
    const all = q.status === 'ALL' && person.can('training.manage');
    const where = all ? '' : " WHERE c.status='ACTIVE'";
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM training_courses c' + where,
    );
    const rows = await this.db.query(
      catalog + where + ' ORDER BY c.title,c.id LIMIT $1 OFFSET $2',
      [paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('courses') @Access('training.manage') async create(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const fields = course(body);
    return this.db.transaction(async (tx) => {
      const [item] = await tx.query(
        `INSERT INTO training_courses(id,code,title,category,"deliveryMode","durationDays",capacity,description,"createdBy")
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING *`,
        [randomUUID(), ...fields, actor.id],
      );
      if (!item) throw new ConflictException('Course code already exists');
      await record(tx, 'course_created', actor.id, item.code, item.code);
      return { ...item, enrolledCount: 0 };
    });
  }
  @Patch('courses/:id') @Access('training.manage') edit(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    if (status !== 'ARCHIVED' && status !== 'ACTIVE')
      throw new BadRequestException('Set status to ACTIVE or ARCHIVED');
    return this.db.transaction(async (tx) => {
      const [item] = await tx.query(
        'SELECT code,status FROM training_courses WHERE id=$1 FOR UPDATE',
        [id],
      );
      if (!item) throw new NotFoundException();
      if (item.status !== status) {
        await tx.query('UPDATE training_courses SET status=$2 WHERE id=$1', [id, status]);
        const action = status === 'ARCHIVED' ? 'course_archived' : 'course_reopened';
        await record(tx, action, actor.id, item.code, item.code);
      }
      return (await tx.query(catalog + ' WHERE c.id=$1', [id]))[0];
    });
  }
  @Get('enrollments/me') @Access('self') mine(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.list(q, person.id);
  }
  @Get('enrollments') @Access('training.manage') roster(@Query() q: QueryParams) {
    return this.list(q);
  }
  private async list(q: QueryParams, user?: string) {
    const paging = pagination(q);
    const where =
      ' WHERE ($1::text IS NULL OR e."userId"=$1) AND ($2::text IS NULL OR e.status=$2) AND ($3::text IS NULL OR e."courseId"=$3)';
    const args = [user ?? null, q.status || null, q.courseId || null];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM training_enrollments e' + where,
      args,
    );
    const rows = await this.db.query(
      selection + where + ' ORDER BY e."enrolledAt" DESC,e.id LIMIT $4 OFFSET $5',
      [...args, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('enrollments') @Access('self') enroll(
    @Identity() person: IdentityInfo,
    @Body() body: Input,
  ) {
    const courseId = text(body?.courseId);
    return this.db.transaction(async (tx) => {
      // Locking the course serializes seat allocation for simultaneous enrolments.
      const [item] = await tx.query(
        'SELECT code,status,capacity FROM training_courses WHERE id=$1 FOR UPDATE',
        [courseId],
      );
      if (!item) throw new NotFoundException('Course not found');
      if (item.status !== 'ACTIVE') throw new ConflictException('Course is not open');
      const [{ taken, mine }] = await tx.query(
        `SELECT count(*)::int AS taken,count(*) FILTER (WHERE "userId"=$2)::int AS mine
 FROM training_enrollments WHERE "courseId"=$1 AND status='ENROLLED'`,
        [courseId, person.id],
      );
      if (mine) throw new ConflictException('Already enrolled in this course');
      if (taken >= item.capacity) throw new ConflictException('Course is full');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO training_enrollments(id,"courseId","userId","userName",status) VALUES($1,$2,$3,$4,'ENROLLED')`,
        [id, courseId, person.id, person.email],
      );
      await record(tx, 'enrolled', person.id, id, item.code, person.id);
      return (await tx.query(selection + ' WHERE e.id=$1', [id]))[0];
    });
  }
  @Patch('enrollments/:id/status') @Access('self') decide(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    if (status !== 'COMPLETED' && status !== 'WITHDRAWN')
      throw new BadRequestException('Invalid status');
    const score =
      status === 'COMPLETED' && body.score !== undefined
        ? whole(body.score, 0, 100, 'Score must be 0 to 100')
        : null;
    return this.db.transaction(async (tx) => {
      const [item] = await tx.query('SELECT * FROM training_enrollments WHERE id=$1 FOR UPDATE', [
        id,
      ]);
      const owner = item?.userId === actor.id;
      // Hide other people's enrolments from non-managers.
      if (!item || (!owner && !actor.can('training.manage'))) throw new NotFoundException();
      // Owners withdraw themselves; only another manager may record their completion.
      if (status === 'WITHDRAWN' ? !owner : owner) throw new ForbiddenException();
      if (item.status !== 'ENROLLED') throw new ConflictException('Enrollment is already closed');
      await tx.query(
        status === 'WITHDRAWN'
          ? `UPDATE training_enrollments SET status='WITHDRAWN',"withdrawnAt"=now() WHERE id=$1`
          : `UPDATE training_enrollments SET status='COMPLETED',"completedAt"=now(),"completedBy"=$2,score=$3 WHERE id=$1`,
        status === 'WITHDRAWN' ? [id] : [id, actor.email, score],
      );
      const result = (await tx.query(selection + ' WHERE e.id=$1', [id]))[0];
      await record(tx, status.toLowerCase(), actor.id, id, result.courseCode, item.userId);
      return result;
    });
  }
}
export const training: Service = {
  name: 'training',
  port: 3011,
  controller: Training,
  schema,
  tables: ['training_courses', 'training_enrollments'],
  internal: true,
  upgrades: [
    {
      name: 'Events',
      up: outboxTable(events, 'title text NOT NULL,'),
      down: 'DROP TABLE ' + events,
    },
  ],
  worker: (db) =>
    startOutbox(db, {
      table: events,
      source: 'training',
      notify: 'training-events',
      title: (event) => event.title ?? 'Training update',
      reviewers: (event) => (event.action === 'enrolled' ? 'training-managers' : undefined),
    }),
  async seed(db) {
    await db.query(
      `INSERT INTO training_courses(id,code,title,category,"deliveryMode","durationDays",capacity,description,"createdBy")
 VALUES ('tc1','FIRST-AID','First Aid Refresher','Medical','Classroom',2,20,'Development course','seed'),
 ('tc2','CYBER-101','Cyber Security Awareness','Security','Online',1,200,'Development course','seed')
 ON CONFLICT DO NOTHING`,
    );
  },
};
if (import.meta.main) await start(training);
