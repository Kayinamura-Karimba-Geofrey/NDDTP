import {
  Controller,
  Get,
  Param,
  Query,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Access, Subject, Service, start, pagination, envelope } from './platform.js';

const department = (id: string) => ({ id, code: id, name: id });
const profile = (row: { departmentId: string }) => ({
  ...row,
  department: department(row.departmentId),
});
@Controller()
class Directory {
  constructor(private db: DataSource) {}
  private async lookup(id: string) {
    const [row] = await this.db.query('SELECT * FROM profiles WHERE id=$1', [id]);
    if (!row) throw new NotFoundException();
    return profile(row);
  }
  @Get('users/me') @Access('self') me(@Subject() id: string) {
    return this.lookup(id);
  }
  @Get('users/:id') @Access('users.read') user(@Param('id') id: string) {
    return this.lookup(id);
  }
  @Get('users') @Access('users.read') async users(@Query() query: Record<string, string>) {
    const paging = pagination(query);
    const { status = '', departmentId = '', search = '' } = query;
    const args = [status, departmentId, search];
    if (!args.every((v) => typeof v === 'string')) throw new BadRequestException();
    const filter = ` FROM profiles WHERE ($1='' OR status=$1) AND ($2='' OR "departmentId"=$2)
 AND strpos(lower("firstName"||' '||"lastName"||' '||email||' '||"employeeNumber"),lower($3))>0`;
    const [{ total }] = await this.db.query('SELECT count(*) AS total' + filter, args);
    const rows = await this.db.query(
      'SELECT *' + filter + ' ORDER BY "lastName",id LIMIT $4 OFFSET $5',
      [...args, paging.limit, paging.offset],
    );
    return envelope(rows.map(profile), Number(total), paging);
  }
  @Get('departments') @Access('users.read') async departments(
    @Query() query: Record<string, string>,
  ) {
    const paging = pagination(query);
    const [{ total }] = await this.db.query(
      'SELECT count(DISTINCT "departmentId") AS total FROM profiles',
    );
    const rows = await this.db.query(
      'SELECT DISTINCT "departmentId" FROM profiles ORDER BY "departmentId" LIMIT $1 OFFSET $2',
      [paging.limit, paging.offset],
    );
    return envelope(
      rows.map((r: { departmentId: string }) => department(r.departmentId)),
      Number(total),
      paging,
    );
  }
}
export const directory: Service = {
  name: 'user',
  port: 3003,
  controller: Directory,
  tables: ['profiles'],
  schema: `CREATE TABLE profiles(id text PRIMARY KEY,email text UNIQUE NOT NULL,"firstName" text NOT NULL,"lastName" text NOT NULL,
 "employeeNumber" text UNIQUE NOT NULL,rank text,"jobTitle" text,"departmentId" text NOT NULL,
 status text NOT NULL DEFAULT 'ACTIVE',"createdAt" timestamptz DEFAULT now());
 CREATE INDEX profile_order ON profiles("lastName",id);`,
  async seed(db, u) {
    await db.query(
      'INSERT INTO profiles(id,email,"firstName","lastName","employeeNumber",rank,"jobTitle","departmentId") VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',
      [
        u.id,
        u.email,
        u.firstName,
        u.lastName,
        u.employeeNumber,
        u.rank,
        u.jobTitle,
        u.departmentCode,
      ],
    );
  },
};
if (import.meta.main) await start(directory);
