import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Access, Subject, Service, start, pagination, envelope } from './platform.js';
const valid = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 200;
type Input = Record<string, unknown>;
@Controller()
class Notification {
  constructor(private db: DataSource) {}
  private async deliver(source: string, body: string, event: Input) {
    const { eventId, title, recipient } = event ?? {};
    if (!valid(eventId) || !valid(title) || !valid(recipient)) throw new BadRequestException();
    await this.db.query(
      `INSERT INTO messages(id,recipient,title,body,"createdAt",sender)
 SELECT $1,$2,$3,$4,now(),$5
 WHERE NOT EXISTS (SELECT 1 FROM preferences WHERE "userId"=$2 AND settings->>'inAppEnabled'='false')
 ON CONFLICT(id) DO NOTHING`,
      [source + ':' + eventId + ':' + recipient, recipient, title, body, source],
    );
    return { accepted: true };
  }
  @Post('internal/leave-events')
  @Access('internal')
  receive(@Body() event: Input) {
    return this.deliver('leave', 'Open Leave to review the request.', event);
  }
  @Post('internal/performance-events')
  @Access('internal')
  receivePerformance(@Body() event: Input) {
    return this.deliver('performance', 'Open Performance to view the review.', event);
  }
  @Post('internal/recruitment-events')
  @Access('internal')
  receiveRecruitment(@Body() event: Input) {
    return this.deliver('recruitment', 'Open Recruitment to view the application.', event);
  }
  @Post('internal/welfare-events')
  @Access('internal')
  receiveWelfare(@Body() event: Input) {
    return this.deliver('welfare', 'Open Welfare to view the request.', event);
  }
  @Post('internal/authorization-events')
  @Access('internal')
  receiveAuthorization(@Body() event: Input) {
    return this.deliver('authorization', 'Sign in again for the change to take effect.', event);
  }
  @Post('internal/finance-events')
  @Access('internal')
  receiveFinance(@Body() event: Input) {
    return this.deliver('finance', 'Open Finance to view the invoice.', event);
  }
  @Post('internal/procurement-events')
  @Access('internal')
  receiveProcurement(@Body() event: Input) {
    return this.deliver('procurement', 'Open Procurement to view the purchase.', event);
  }
  @Post('internal/visitor-events')
  @Access('internal')
  receiveVisitor(@Body() event: Input) {
    return this.deliver('visitor', 'Open Visitors to view the visit.', event);
  }
  @Post('internal/fleet-events')
  @Access('internal')
  receiveFleet(@Body() event: Input) {
    return this.deliver('fleet', 'Open Fleet to view the trip.', event);
  }
  @Post('internal/inventory-events')
  @Access('internal')
  receiveInventory(@Body() event: Input) {
    return this.deliver('inventory', 'Open Inventory to view the request.', event);
  }
  @Post('internal/training-events')
  @Access('internal')
  receiveTraining(@Body() event: Input) {
    return this.deliver('training', 'Open Training to view the course.', event);
  }
  @Get('preferences')
  @Access('self')
  async preferences(@Subject() user: string) {
    const [row] = await this.db.query('SELECT settings FROM preferences WHERE "userId"=$1', [user]);
    return row?.settings ?? {};
  }
  @Post('preferences')
  @Access('self')
  @HttpCode(200)
  async update(@Subject() user: string, @Body() body: Input) {
    const settings: Input = {};
    for (const field of [
      'emailEnabled',
      'smsEnabled',
      'pushEnabled',
      'inAppEnabled',
      'emergencyOverride',
      'quietHoursStart',
      'quietHoursEnd',
      'preferredLanguage',
    ]) {
      const value = body?.[field];
      if (value === undefined) continue;
      if (
        field.startsWith('quiet')
          ? typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)
          : field === 'preferredLanguage'
            ? typeof value !== 'string' || value.length > 60
            : typeof value !== 'boolean'
      )
        throw new BadRequestException();
      settings[field] = value;
    }
    const [row] = await this.db.query(
      `INSERT INTO preferences("userId",settings) VALUES($1,$2)
 ON CONFLICT("userId") DO UPDATE SET settings=preferences.settings||excluded.settings RETURNING settings`,
      [user, settings],
    );
    return row.settings;
  }
  @Get('notifications/inbox')
  @Access('self')
  async inbox(@Subject() user: string, @Query() query: Record<string, string>) {
    const paging = pagination(query);
    const [{ total, unread }] = await this.db.query(
      'SELECT count(*) AS total,count(*) FILTER (WHERE "isRead"=0) AS unread FROM messages WHERE recipient=$1',
      [user],
    );
    const rows = await this.db.query(
      `SELECT *, 'IN_APP' AS channel,CASE WHEN sender IN ('leave','training','performance','recruitment','welfare','inventory','fleet','authorization','procurement','finance','visitor') THEN sender ELSE 'notification' END AS "sourceService"  FROM messages WHERE recipient=$1 ORDER BY "createdAt" DESC,id LIMIT $2 OFFSET $3`,
      [user, paging.limit, paging.offset],
    );
    return { ...envelope(rows, Number(total), paging), unreadCount: Number(unread) };
  }
  @Post('notifications/:id/read')
  @Access('self')
  @HttpCode(204)
  async markRead(@Param('id') id: string, @Subject() user: string) {
    const [, count] = await this.db.query(
      'UPDATE messages SET "isRead"=1 WHERE id=$1 AND recipient=$2',
      [id, user],
    );
    if (!count) throw new NotFoundException();
  }
  private async list(kind: string) {
    const rows: { record: Input }[] = await this.db.query(
      'SELECT record FROM publications WHERE kind=$1 ORDER BY sequence DESC',
      [kind],
    );
    return rows.map((r) => r.record);
  }
  @Get('announcements') @Access('self') announcements() {
    return this.list('announcements');
  }
  @Get('templates') @Access('notification.manage') templates() {
    return this.list('templates');
  }
  @Get('broadcasts') @Access('notification.manage') broadcasts() {
    return this.list('broadcasts');
  }
  @Get('delivery-logs') @Access('notification.manage') logs() {
    return this.db.query(
      `SELECT id,recipient,"createdAt" AS "sentTime","createdAt" AS "deliveredTime","isRead" AS opened,'IN_APP' AS channel,'DELIVERED' AS status,'notification' AS service FROM messages ORDER BY "createdAt" DESC,id LIMIT 100`,
    );
  }
  private async save(kind: string, item: Input) {
    await this.db.query('INSERT INTO publications(id,kind,record) VALUES($1,$2,$3)', [
      item.id,
      kind,
      item,
    ]);
    return item;
  }
  @Post('templates')
  @Access('notification.manage')
  template(@Body() input: Input) {
    const { name, code, subject, body = '' } = input ?? {};
    if (!valid(name) || !valid(code) || typeof subject !== 'string' || typeof body !== 'string')
      throw new BadRequestException();
    return this.save('templates', {
      name,
      code,
      subject,
      body,
      id: randomUUID(),
      createdAt: new Date(),
      channel: 'IN_APP',
    });
  }
  @Post('announcements')
  @Access('notification.manage')
  announce(@Body() input: Input) {
    const { title, body = '', priority = 'Normal', category, expiryDate, audience } = input ?? {};
    if (
      !valid(title) ||
      !valid(priority) ||
      !valid(category) ||
      !valid(expiryDate) ||
      audience !== 'ALL' ||
      typeof body !== 'string'
    )
      throw new BadRequestException();
    return this.save('announcements', {
      title,
      body,
      priority,
      category,
      expiryDate,
      audience,
      id: randomUUID(),
      publishDate: new Date(),
      status: 'PUBLISHED',
    });
  }
  @Post('broadcasts')
  @Access('notification.manage')
  broadcast(@Subject() user: string, @Body() input: Input) {
    const { title, body = '', recipientIds } = input ?? {};
    if (
      !valid(title) ||
      typeof body !== 'string' ||
      !Array.isArray(recipientIds) ||
      !recipientIds.length ||
      recipientIds.length > 250 ||
      !recipientIds.every(valid)
    )
      throw new BadRequestException();
    return this.db.transaction(async (db) => {
      const sentAt = new Date();
      const rows = await db.query(
        `INSERT INTO messages(id,recipient,title,body,"createdAt",sender)
 SELECT gen_random_uuid()::text,recipient,$2,$3,$4,$5 FROM unnest($1::text[]) AS targets(recipient)
 LEFT JOIN preferences ON "userId"=recipient WHERE (settings->>'inAppEnabled') IS DISTINCT FROM 'false' RETURNING id`,
        [[...new Set(recipientIds)], title, body, sentAt, user],
      );
      const item = {
        id: randomUUID(),
        title,
        body,
        audience: 'Selected users',
        channels: 'IN_APP',
        sentAt,
        recipients: rows.length,
        status: rows.length ? 'DELIVERED' : 'CANCELLED',
      };
      await db.query("INSERT INTO publications(id,kind,record) VALUES($1,'broadcasts',$2)", [
        item.id,
        item,
      ]);
      return item;
    });
  }
}
export const notifications: Service = {
  name: 'notification',
  internal: true,
  port: 3004,
  controller: Notification,
  tables: ['messages', 'preferences', 'publications'],
  schema: `CREATE TABLE messages(id text PRIMARY KEY,recipient text NOT NULL,title text NOT NULL,body text NOT NULL,"createdAt" timestamptz NOT NULL,"isRead" integer NOT NULL DEFAULT 0,sender text NOT NULL);
 CREATE INDEX inbox ON messages(recipient,"createdAt" DESC,id);
 CREATE TABLE preferences("userId" text PRIMARY KEY,settings jsonb NOT NULL);
 CREATE TABLE publications(sequence bigint GENERATED ALWAYS AS IDENTITY,id text PRIMARY KEY,kind text NOT NULL,record jsonb NOT NULL);`,
};
if (import.meta.main) await start(notifications);
