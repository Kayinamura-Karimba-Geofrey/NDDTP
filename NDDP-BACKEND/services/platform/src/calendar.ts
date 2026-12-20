import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Access, Subject, Service, start, pagination, envelope } from './platform.js';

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
function fields(body: Record<string, unknown>) {
  const title = typeof body?.title === 'string' ? body.title.trim() : '';
  if (!title || title.length > 160) throw new BadRequestException('Invalid event title');
  const startAt = instant(body.startAt);
  const endAt = instant(body.endAt);
  if (endAt <= startAt) throw new BadRequestException('End must follow start');
  return [title, startAt, endAt];
}
const columns = 'id,title,"startAt","endAt"';
function event(rows: unknown[]) {
  if (!rows.length) throw new NotFoundException();
  return rows[0];
}
@Controller('events')
class Calendar {
  constructor(private db: DataSource) {}
  @Get()
  @Access('self')
  async list(@Subject() owner: string, @Query() query: Record<string, string>) {
    const page = pagination(query);
    const filter = ' FROM calendar_events WHERE owner=$1 AND NOT cancelled';
    const [{ total }] = await this.db.query('SELECT count(*) AS total' + filter, [owner]);
    const rows = await this.db.query(
      'SELECT ' + columns + filter + ' ORDER BY "startAt",id LIMIT $2 OFFSET $3',
      [owner, page.limit, page.offset],
    );
    return envelope(rows, Number(total), page);
  }
  @Get(':id')
  @Access('self')
  async detail(@Subject() owner: string, @Param('id') id: string) {
    return event(
      await this.db.query(
        'SELECT ' + columns + ' FROM calendar_events WHERE owner=$1 AND id=$2 AND NOT cancelled',
        [owner, id],
      ),
    );
  }
  @Post()
  @Access('self')
  async create(@Subject() owner: string, @Body() body: Record<string, unknown>) {
    return event(
      await this.db.query(
        'INSERT INTO calendar_events (owner,id,title,"startAt","endAt") VALUES ($1,$2,$3,$4,$5) RETURNING ' +
          columns,
        [owner, randomUUID(), ...fields(body)],
      ),
    );
  }
  @Patch(':id')
  @Access('self')
  async edit(
    @Subject() owner: string,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    const cancel = body?.cancelled === true;
    const changes = cancel ? 'cancelled=true' : 'title=$3,"startAt"=$4,"endAt"=$5';
    const [rows] = await this.db.query(
      'UPDATE calendar_events SET ' +
        changes +
        ' WHERE owner=$1 AND id=$2 AND NOT cancelled RETURNING ' +
        columns +
        ',cancelled',
      [owner, id, ...(cancel ? [] : fields(body))],
    );
    return event(rows);
  }
}
export const calendar: Service = {
  name: 'calendar',
  port: 3023,
  controller: Calendar,
  tables: ['calendar_events'],
  schema: `CREATE TABLE calendar_events (
    owner text NOT NULL, id text PRIMARY KEY, title varchar(160) NOT NULL,
    "startAt" timestamptz NOT NULL, "endAt" timestamptz NOT NULL CHECK ("endAt">"startAt"),
    cancelled boolean NOT NULL DEFAULT false);
    CREATE INDEX calendar_agenda ON calendar_events(owner,"startAt",id) WHERE NOT cancelled;`,
};
if (import.meta.main) await start(calendar);
