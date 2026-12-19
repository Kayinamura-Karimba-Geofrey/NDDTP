import { BadRequestException, Body, Controller, Get, Post, Query, Res } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Access, Service, start, pagination, envelope } from './platform.js';

@Controller()
class Audit {
  constructor(private db: DataSource) {}
  @Post('internal/events')
  @Access('internal')
  async ingest(
    @Body() body: Record<string, string>,
    @Res({ passthrough: true }) response: { status: (code: number) => void },
  ) {
    const { eventId, source, eventType, userId, correlationId } = body ?? {};
    if (
      ![eventId, source, eventType].every(
        (v) => typeof v === 'string' && /^[\w.-]{1,120}$/.test(v),
      ) ||
      ![userId, correlationId].every((v) => v == null || (typeof v === 'string' && v.length <= 128))
    )
      throw new BadRequestException();
    const failed = eventType.endsWith('.failed');
    const rows = await this.db.query(
      `INSERT INTO events(id,service,action,"userId","correlationId",result,severity)
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO NOTHING RETURNING id`,
      [
        eventId,
        source,
        eventType,
        userId ?? null,
        correlationId ?? null,
        failed ? 'FAILURE' : 'SUCCESS',
        eventType.endsWith('.locked') ? 'HIGH' : failed ? 'MEDIUM' : null,
      ],
    );
    response.status(rows.length ? 201 : 200);
    return { id: eventId };
  }
  @Get('audit-logs')
  @Access('audit.read')
  logs(@Query() q: Record<string, string>) {
    return this.list(q, false);
  }
  @Get('security-events')
  @Access('audit.read')
  security(@Query() q: Record<string, string>) {
    return this.list(q, true);
  }
  private async list(query: Record<string, string>, security: boolean) {
    const paging = pagination(query);
    const from = security ? ' FROM events WHERE severity IS NOT NULL' : ' FROM events';
    const fields = security ? '*,action AS "eventType", action AS summary' : '*';
    const [{ total }] = await this.db.query('SELECT count(*) AS total' + from);
    const rows = await this.db.query(
      'SELECT ' + fields + from + ' ORDER BY timestamp DESC,id LIMIT $1 OFFSET $2',
      [paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
}
export const audit: Service = {
  name: 'audit',
  controller: Audit,
  port: 3005,
  internal: true,
  tables: ['events'],
  schema: `CREATE TABLE events(id text PRIMARY KEY,timestamp timestamptz NOT NULL DEFAULT now(),service text NOT NULL,action text NOT NULL,"userId" text,"correlationId" text,result text NOT NULL,severity text);
 CREATE INDEX event_time ON events(timestamp DESC,id);
 CREATE INDEX security_time ON events(timestamp DESC,id) WHERE severity IS NOT NULL;`,
};
if (import.meta.main) await start(audit);
