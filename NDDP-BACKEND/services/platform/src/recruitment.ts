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
const events = 'recruitment_events';
const types = ['Permanent', 'Contract', 'Temporary'];
const closed = ['HIRED', 'REJECTED', 'WITHDRAWN'];
// Each open stage may advance one step or end in rejection. Withdrawal is handled separately.
const next: Record<string, string[]> = {
  APPLIED: ['SCREENING', 'REJECTED'],
  SCREENING: ['INTERVIEW', 'REJECTED'],
  INTERVIEW: ['OFFER', 'REJECTED'],
  OFFER: ['HIRED', 'REJECTED'],
};
const schema = `
CREATE TABLE recruitment_vacancies(
 id text PRIMARY KEY,reference text UNIQUE NOT NULL,title text NOT NULL,department text NOT NULL,location text NOT NULL,
 "employmentType" text NOT NULL,positions integer NOT NULL CHECK (positions BETWEEN 1 AND 100),
 "closingDate" date NOT NULL,description text NOT NULL,
 status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED','FILLED')),
 "createdBy" text NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE recruitment_applications(
 id text PRIMARY KEY,reference text UNIQUE NOT NULL,"vacancyId" text NOT NULL REFERENCES recruitment_vacancies(id),
 "userId" text,source text NOT NULL CHECK (source IN ('INTERNAL','EXTERNAL')),
 "candidateName" text NOT NULL,"candidateEmail" text NOT NULL,"candidatePhone" text,"coverNote" text NOT NULL,
 stage text NOT NULL CHECK (stage IN ('APPLIED','SCREENING','INTERVIEW','OFFER','HIRED','REJECTED','WITHDRAWN')),
 "submittedAt" timestamptz NOT NULL DEFAULT now(),"updatedAt" timestamptz NOT NULL DEFAULT now(),
 CHECK ((source='INTERNAL')=("userId" IS NOT NULL)));
CREATE UNIQUE INDEX recruitment_one_active ON recruitment_applications("vacancyId",lower("candidateEmail"))
 WHERE stage NOT IN ('REJECTED','WITHDRAWN');
CREATE INDEX recruitment_owner ON recruitment_applications("userId","submittedAt");
CREATE INDEX recruitment_pipeline ON recruitment_applications("vacancyId",stage);
CREATE TABLE recruitment_history(
 sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,"applicationId" text NOT NULL REFERENCES recruitment_applications(id),
 "fromStage" text,"toStage" text NOT NULL,actor text NOT NULL,note text NOT NULL,at timestamptz NOT NULL DEFAULT now());
CREATE INDEX recruitment_history_application ON recruitment_history("applicationId",sequence);
${outboxTable(events)}
`;
function text(value: unknown, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new BadRequestException('Invalid or missing text field');
  return value.trim();
}
function optional(value: unknown, max: number) {
  return value === undefined || value === null || value === '' ? '' : text(value, max);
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
function email(value: unknown) {
  const address = text(value, 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))
    throw new BadRequestException('Invalid candidate email');
  return address;
}
const reference = (prefix: string, id: string) => prefix + '-' + id.slice(0, 13).toUpperCase();
// Vacancy events go to Audit only. Application events notify internal applicants, and new
// applications notify everyone holding recruitment.manage. External candidates have no
// account, so their progress is recorded in Audit and history only.
function record(tx: EntityManager, action: string, actor: string, ref: string, owner?: string) {
  return enqueue(tx, events, { action, actor, reference: ref, owner: owner ?? undefined });
}
const vacancies = `SELECT v.id,v.reference,v.title,v.department,v.location,v."employmentType",v.positions,
 to_char(v."closingDate",'YYYY-MM-DD') AS "closingDate",v.description,v.status,v."createdAt",
 (SELECT count(*)::int FROM recruitment_applications a WHERE a."vacancyId"=v.id AND a.stage='HIRED') AS "hiredCount"
 FROM recruitment_vacancies v`;
const applications = `SELECT a.*,v.reference AS "vacancyReference",v.title AS "vacancyTitle"
 FROM recruitment_applications a JOIN recruitment_vacancies v ON v.id=a."vacancyId"`;
// Applicants see their own application without recruiters' contact data for other people.
const ownApplications = `SELECT a.id,a.reference,a."vacancyId",a.source,a.stage,a."submittedAt",a."updatedAt",a."coverNote",
 v.reference AS "vacancyReference",v.title AS "vacancyTitle"
 FROM recruitment_applications a JOIN recruitment_vacancies v ON v.id=a."vacancyId"`;
@Controller()
class Recruitment {
  constructor(private db: DataSource) {}
  @Get('vacancies') @Access('self') async list(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    const paging = pagination(q);
    // Everyone sees vacancies still taking applications. Recruiters can ask for all of them.
    const all = q.status === 'ALL' && person.can('recruitment.manage');
    const where = all ? '' : ' WHERE v.status=\'OPEN\' AND v."closingDate">=current_date';
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM recruitment_vacancies v' + where,
    );
    const rows = await this.db.query(
      vacancies + where + ' ORDER BY v."closingDate",v.id LIMIT $1 OFFSET $2',
      [paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('vacancies') @Access('recruitment.manage') create(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const kind = body?.employmentType ?? 'Permanent';
    if (typeof kind !== 'string' || !types.includes(kind))
      throw new BadRequestException('Invalid employment type');
    const positions = body.positions ?? 1;
    if (
      typeof positions !== 'number' ||
      !Number.isInteger(positions) ||
      positions < 1 ||
      positions > 100
    )
      throw new BadRequestException('Positions must be 1 to 100');
    const closing = date(body.closingDate);
    if (closing < new Date().toISOString().slice(0, 10))
      throw new BadRequestException('Closing date has passed');
    const values = [
      text(body.title, 160),
      text(body.department, 80),
      text(body.location, 120),
      kind,
      positions,
      closing,
      optional(body.description, 4000),
    ];
    return this.db.transaction(async (tx) => {
      const id = randomUUID(),
        ref = reference('VAC', id);
      await tx.query(
        `INSERT INTO recruitment_vacancies(id,reference,title,department,location,"employmentType",positions,"closingDate",description,"createdBy")
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, ref, ...values, actor.id],
      );
      await record(tx, 'vacancy_opened', actor.id, ref);
      return (await tx.query(vacancies + ' WHERE v.id=$1', [id]))[0];
    });
  }
  @Patch('vacancies/:id') @Access('recruitment.manage') edit(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    if (status !== 'OPEN' && status !== 'CLOSED')
      throw new BadRequestException('Set status to OPEN or CLOSED');
    return this.db.transaction(async (tx) => {
      const [item] = await tx.query(
        'SELECT reference,status FROM recruitment_vacancies WHERE id=$1 FOR UPDATE',
        [id],
      );
      if (!item) throw new NotFoundException();
      if (item.status === 'FILLED') throw new ConflictException('Vacancy is already filled');
      if (item.status !== status) {
        await tx.query('UPDATE recruitment_vacancies SET status=$2 WHERE id=$1', [id, status]);
        const action = status === 'OPEN' ? 'vacancy_reopened' : 'vacancy_closed';
        await record(tx, action, actor.id, item.reference);
      }
      return (await tx.query(vacancies + ' WHERE v.id=$1', [id]))[0];
    });
  }
  @Get('applications/me') @Access('self') async mine(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    const paging = pagination(q);
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM recruitment_applications WHERE "userId"=$1',
      [person.id],
    );
    const rows = await this.db.query(
      ownApplications +
        ' WHERE a."userId"=$1 ORDER BY a."submittedAt" DESC,a.id LIMIT $2 OFFSET $3',
      [person.id, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Get('applications') @Access('recruitment.manage') async pipeline(@Query() q: QueryParams) {
    const paging = pagination(q);
    const where =
      ' WHERE ($1::text IS NULL OR a."vacancyId"=$1) AND ($2::text IS NULL OR a.stage=$2)';
    const args = [q.vacancyId || null, q.stage || null];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM recruitment_applications a' + where,
      args,
    );
    const rows = await this.db.query(
      applications + where + ' ORDER BY a."updatedAt" DESC,a.id LIMIT $3 OFFSET $4',
      [...args, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Get('applications/:id/history') @Access('self') async history(
    @Identity() person: IdentityInfo,
    @Param('id') id: string,
  ) {
    const [item] = await this.db.query(
      'SELECT "userId" FROM recruitment_applications WHERE id=$1',
      [id],
    );
    if (!item || (item.userId !== person.id && !person.can('recruitment.manage')))
      throw new NotFoundException();
    // Recruiters' notes stay internal to recruitment.
    const notes = person.can('recruitment.manage') ? 'note' : "'' AS note";
    return this.db.query(
      `SELECT sequence::text AS id,"fromStage","toStage",${notes},at FROM recruitment_history WHERE "applicationId"=$1 ORDER BY sequence`,
      [id],
    );
  }
  @Post('applications') @Access('self') apply(
    @Identity() person: IdentityInfo,
    @Body() body: Input,
  ) {
    const vacancyId = text(body?.vacancyId);
    // A recruiter records an external candidate by giving their contact details.
    const external = body.candidateEmail !== undefined;
    if (external && !person.can('recruitment.manage')) throw new ForbiddenException();
    const candidate = external
      ? {
          name: text(body.candidateName, 160),
          email: email(body.candidateEmail),
          phone: optional(body.candidatePhone, 40) || null,
        }
      : { name: person.email, email: person.email.toLowerCase(), phone: null };
    const note = optional(body.coverNote, 2000);
    return this.db.transaction(async (tx) => {
      // Shares the vacancy lock with hiring and closing, so no one applies to a vacancy as it closes.
      const [vacancy] = await tx.query(
        `SELECT status,"closingDate">=current_date AS current FROM recruitment_vacancies WHERE id=$1 FOR SHARE`,
        [vacancyId],
      );
      if (!vacancy) throw new NotFoundException('Vacancy not found');
      if (vacancy.status !== 'OPEN' || !vacancy.current)
        throw new ConflictException('Vacancy is not accepting applications');
      const id = randomUUID(),
        ref = reference('APP', id);
      const [created] = await tx.query(
        `INSERT INTO recruitment_applications(id,reference,"vacancyId","userId",source,"candidateName","candidateEmail","candidatePhone","coverNote",stage)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'APPLIED') ON CONFLICT DO NOTHING RETURNING id`,
        [
          id,
          ref,
          vacancyId,
          external ? null : person.id,
          external ? 'EXTERNAL' : 'INTERNAL',
          candidate.name,
          candidate.email,
          candidate.phone,
          note,
        ],
      );
      if (!created) throw new ConflictException('This candidate already has an active application');
      await tx.query(
        `INSERT INTO recruitment_history("applicationId","fromStage","toStage",actor,note) VALUES($1,NULL,'APPLIED',$2,'')`,
        [id, person.id],
      );
      await record(tx, 'application_submitted', person.id, ref, external ? undefined : person.id);
      return (
        await tx.query((external ? applications : ownApplications) + ' WHERE a.id=$1', [id])
      )[0];
    });
  }
  @Patch('applications/:id/stage') @Access('self') move(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const stage = body?.stage;
    if (
      typeof stage !== 'string' ||
      !['WITHDRAWN', ...closed, ...Object.keys(next)].includes(stage)
    )
      throw new BadRequestException('Invalid stage');
    const note = optional(body.note, 2000);
    const recruiter = actor.can('recruitment.manage');
    return this.db.transaction(async (tx) => {
      const [found] = await tx.query(
        'SELECT "vacancyId","userId" FROM recruitment_applications WHERE id=$1',
        [id],
      );
      const owner = !!found && found.userId === actor.id;
      if (!found || (!owner && !recruiter)) throw new NotFoundException();
      // Lock the vacancy before the application so hiring cannot exceed its positions.
      const [vacancy] = await tx.query(
        'SELECT reference,positions,status FROM recruitment_vacancies WHERE id=$1 FOR UPDATE',
        [found.vacancyId],
      );
      const [item] = await tx.query(
        'SELECT * FROM recruitment_applications WHERE id=$1 FOR UPDATE',
        [id],
      );
      if (closed.includes(item.stage)) throw new ConflictException('Application is already closed');
      if (stage === 'WITHDRAWN') {
        // Internal applicants withdraw themselves; recruiters withdraw external candidates.
        if (item.source === 'INTERNAL' ? !owner : !recruiter) throw new ForbiddenException();
      } else {
        if (!recruiter || owner)
          throw new ForbiddenException('Another recruiter must move your application');
        if (!next[item.stage].includes(stage))
          throw new ConflictException('Cannot move from ' + item.stage + ' to ' + stage);
      }
      let filled = false;
      if (stage === 'HIRED') {
        const [{ hired }] = await tx.query(
          `SELECT count(*)::int AS hired FROM recruitment_applications WHERE "vacancyId"=$1 AND stage='HIRED'`,
          [item.vacancyId],
        );
        if (hired >= vacancy.positions) throw new ConflictException('All positions are filled');
        filled = hired + 1 === vacancy.positions;
      }
      await tx.query('UPDATE recruitment_applications SET stage=$2,"updatedAt"=now() WHERE id=$1', [
        id,
        stage,
      ]);
      await tx.query(
        `INSERT INTO recruitment_history("applicationId","fromStage","toStage",actor,note) VALUES($1,$2,$3,$4,$5)`,
        [id, item.stage, stage, actor.id, note],
      );
      await record(tx, 'application_' + stage.toLowerCase(), actor.id, item.reference, item.userId);
      if (filled) {
        await tx.query(`UPDATE recruitment_vacancies SET status='FILLED' WHERE id=$1`, [
          item.vacancyId,
        ]);
        await record(tx, 'vacancy_filled', actor.id, vacancy.reference);
      }
      return (await tx.query((owner ? ownApplications : applications) + ' WHERE a.id=$1', [id]))[0];
    });
  }
}
export const recruitment: Service = {
  name: 'recruitment',
  port: 3007,
  controller: Recruitment,
  schema,
  internal: true,
  tables: ['recruitment_vacancies', 'recruitment_applications', 'recruitment_history', events],
  worker: (db) =>
    startOutbox(db, {
      table: events,
      source: 'recruitment',
      notify: 'recruitment-events',
      title: (event) =>
        'Application ' + event.reference + ' ' + event.action.replace('application_', ''),
      reviewers: (event) =>
        event.action === 'application_submitted' ? 'recruitment-managers' : undefined,
    }),
  async seed(db) {
    await db.query(
      `INSERT INTO recruitment_vacancies(id,reference,title,department,location,"employmentType",positions,"closingDate",description,"createdBy")
 VALUES ('rv1','VAC-DEMO-0001','Network Engineer','IT','Kigali','Permanent',2,current_date+60,'Development vacancy','seed')
 ON CONFLICT DO NOTHING`,
    );
  },
};
if (import.meta.main) await start(recruitment);
