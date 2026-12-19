import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Access, Subject, Service, start, pagination, envelope } from './platform.js';
const statuses = [
  'ACTIVE',
  'ON_LEAVE',
  'IN_TRAINING',
  'SUSPENDED',
  'RETIRED',
  'SEPARATED',
  'PENDING',
];
const required = ['firstName', 'lastName', 'employeeNumber', 'serviceNumber'];
const fields = [
  ...required,
  'email',
  'rank',
  'unit',
  'department',
  'position',
  'branch',
  'hireDate',
  'serviceStatus',
  'workLocation',
  'employmentType',
  'phone',
];
const related: Record<string, string[]> = {
  units: ['code', 'name'],
  positions: ['code', 'name'],
  qualifications: ['name', 'institution'],
  transfers: ['newDepartment', 'effectiveDate'],
  promotions: ['newPosition', 'effectiveDate'],
  skills: ['skill', 'level'],
  awards: ['title', 'date'],
  documents: ['name', 'type'],
  dependents: ['name', 'relationship'],
  'emergency-contacts': ['name', 'phone'],
};
const valid = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= 250;
type Input = Record<string, unknown>;
async function history(
  db: EntityManager,
  id: string,
  event: string,
  description: string,
  user: string,
) {
  await db.query(
    'INSERT INTO history(id,"personnelId","eventType",description,"eventDate","performedBy") VALUES($1,$2,$3,$4,now(),$5)',
    [randomUUID(), id, event, description, user],
  );
}
const resource = ':kind(' + Object.keys(related).join('|') + ')';
@Controller()
class Personnel {
  constructor(private db: DataSource) {}
  @Get('personnel')
  @Access('personnel.read')
  async list(@Query() query: Record<string, string>) {
    const paging = pagination(query);
    const { serviceStatus = '', search = '' } = query;
    if (typeof serviceStatus !== 'string' || typeof search !== 'string')
      throw new BadRequestException();
    const filter = ` FROM staff WHERE ($1='' OR record->>'serviceStatus'=$1) AND strpos(lower(concat_ws(' ',record->>'firstName',record->>'lastName',"employeeNumber","serviceNumber",record->>'email')),lower($2))>0`;
    const [{ total }] = await this.db.query('SELECT count(*) AS total' + filter, [
      serviceStatus,
      search,
    ]);
    const rows: { record: Input }[] = await this.db.query(
      'SELECT record' + filter + ' ORDER BY "employeeNumber" LIMIT $3 OFFSET $4',
      [serviceStatus, search, paging.limit, paging.offset],
    );
    return envelope(
      rows.map((r) => r.record),
      Number(total),
      paging,
    );
  }
  @Get('personnel/:id')
  @Access('personnel.read')
  async detail(@Param('id') id: string) {
    const [row] = await this.db.query('SELECT record FROM staff WHERE id=$1', [id]);
    if (!row) throw new NotFoundException();
    return row.record;
  }
  @Get('personnel/:id/service-history')
  @Access('personnel.read')
  async serviceHistory(@Param('id') id: string) {
    await this.detail(id);
    return {
      data: await this.db.query(
        'SELECT * FROM history WHERE "personnelId"=$1 ORDER BY sequence DESC',
        [id],
      ),
    };
  }
  @Post('personnel')
  @Access('personnel.write')
  create(@Body() input: Input, @Subject() user: string) {
    return this.save(input, user);
  }
  @Put('personnel/:id')
  @Access('personnel.write')
  update(@Param('id') id: string, @Body() input: Input, @Subject() user: string) {
    return this.save(input, user, id);
  }
  private async save(body: Input, user: string, existingId?: string) {
    const changes = fields.filter((k) => Object.hasOwn(body ?? {}, k));
    if (!changes.length) throw new BadRequestException();
    try {
      return await this.db.transaction(async (db) => {
        const id = existingId ?? randomUUID();
        let item: Record<string, string> = {
          id,
          createdAt: new Date().toISOString(),
          serviceStatus: 'ACTIVE',
        };
        if (existingId) {
          const [row] = await db.query('SELECT record FROM staff WHERE id=$1 FOR UPDATE', [id]);
          if (!row) throw new NotFoundException();
          item = row.record;
        }
        for (const key of changes) {
          const value = body[key];
          if (typeof value !== 'string' || value.length > 250) throw new BadRequestException();
          item[key] = value.trim();
        }
        if (!required.every((k) => valid(item[k])) || !statuses.includes(item.serviceStatus))
          throw new BadRequestException();
        const sql = existingId
          ? 'UPDATE staff SET "serviceNumber"=$2,"employeeNumber"=$3,record=$4 WHERE id=$1'
          : 'INSERT INTO staff VALUES($1,$2,$3,$4)';
        await db.query(sql, [id, item.serviceNumber, item.employeeNumber, item]);
        await history(db, id, existingId ? 'UPDATED' : 'CREATED', changes.join(', '), user);
        return item;
      });
    } catch (e) {
      if (e instanceof QueryFailedError && (e.driverError as { code?: string }).code === '23505')
        throw new ConflictException();
      throw e;
    }
  }
  @Get(resource)
  @Access('personnel.read')
  async records(@Param('kind') kind: string) {
    const rows: { record: Input }[] = await this.db.query(
      'SELECT record FROM related WHERE kind=$1 ORDER BY sequence DESC',
      [kind],
    );
    return rows.map((r) => r.record);
  }
  @Post(resource)
  @Access('personnel.write')
  async add(@Param('kind') kind: string, @Body() body: Input, @Subject() user: string) {
    if (
      !related[kind]?.every((k) => valid(body?.[k])) ||
      !Object.values(body).every(
        (v) =>
          typeof v === 'boolean' ||
          typeof v === 'number' ||
          (typeof v === 'string' && v.length <= 500),
      )
    )
      throw new BadRequestException();
    const id = ['units', 'positions'].includes(kind) ? null : body.personnelId;
    return this.db.transaction(async (db) => {
      if (id !== null) {
        if (!valid(id) || !(await db.query('SELECT id FROM staff WHERE id=$1', [id])).length)
          throw new BadRequestException();
        await history(db, id, kind, 'Record added', user);
      }
      const item = { ...body, id: randomUUID(), personnelId: id };
      await db.query('INSERT INTO related(id,kind,"personnelId",record) VALUES($1,$2,$3,$4)', [
        item.id,
        kind,
        id,
        item,
      ]);
      return item;
    });
  }
}
export const personnel: Service = {
  name: 'personnel',
  port: 3006,
  controller: Personnel,
  tables: ['staff', 'related', 'history'],
  schema: `CREATE TABLE staff(id text PRIMARY KEY,"serviceNumber" text NOT NULL,"employeeNumber" text NOT NULL,record jsonb NOT NULL);
 CREATE UNIQUE INDEX staff_service ON staff(lower("serviceNumber"));
 CREATE UNIQUE INDEX staff_employee ON staff(lower("employeeNumber"));
 CREATE TABLE related(sequence bigint GENERATED ALWAYS AS IDENTITY,id text PRIMARY KEY,kind text NOT NULL,"personnelId" text REFERENCES staff(id),record jsonb NOT NULL);
 CREATE INDEX related_kind ON related(kind,sequence DESC);
 CREATE TABLE history(sequence bigint GENERATED ALWAYS AS IDENTITY,id text PRIMARY KEY,"personnelId" text NOT NULL REFERENCES staff(id),"eventType" text,description text,"eventDate" timestamptz,"performedBy" text);
 CREATE INDEX history_person ON history("personnelId",sequence DESC);`,
  async seed(db, u) {
    const {
      id,
      serviceNumber,
      employeeNumber,
      firstName,
      lastName,
      email,
      rank,
      jobTitle,
      departmentCode,
    } = u;
    await db.query('INSERT INTO staff VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING', [
      id,
      serviceNumber,
      employeeNumber,
      {
        id,
        userId: id,
        serviceNumber,
        employeeNumber,
        firstName,
        lastName,
        email,
        rank,
        position: jobTitle,
        department: departmentCode,
        serviceStatus: 'ACTIVE',
      },
    ]);
  },
};
if (import.meta.main) await start(personnel);
