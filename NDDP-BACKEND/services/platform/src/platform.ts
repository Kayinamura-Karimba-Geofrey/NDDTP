import 'reflect-metadata';
import {
  BadRequestException,
  ServiceUnavailableException,
  Controller,
  Get,
  Module,
  UnauthorizedException,
  SetMetadata,
  ExecutionContext,
  Type,
  ForbiddenException,
  createParamDecorator,
} from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { DataSource, QueryRunner, EntityManager } from 'typeorm';
import helmet from 'helmet';
import { timingSafeEqual } from 'node:crypto';

export type Seed = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  employeeNumber: string;
  departmentCode: string;
  roleCode: string;
  rank: string;
  jobTitle: string;
  serviceNumber: string;
};
export interface Service {
  name: string;
  port: number;
  controller: Type;
  schema: string;
  tables: string[];
  internal?: boolean;
  // Later schema changes, applied in order after the initial schema. Never edit one once released.
  upgrades?: { name: string; up: string; down: string }[];
  worker?: (db: DataSource) => void;
  seed?: (manager: EntityManager, user: Seed) => Promise<void>;
}
export const Access = (permission: string) => SetMetadata('permission', permission);
export const Identity = createParamDecorator((_, ctx) => ctx.switchToHttp().getRequest().identity);
export type IdentityInfo = { id: string; email: string; can: (permission: string) => boolean };
export const Subject = createParamDecorator((_, ctx) => ctx.switchToHttp().getRequest().subject);
@Controller('health')
class Health {
  constructor(private db: DataSource) {}
  @Get('live') @Access('public') live() {
    return { status: 'ok' };
  }
  @Get('ready') @Access('public') async ready() {
    await this.db.query('SELECT 1');
    return this.live();
  }
}
@Module({})
class PlatformModule {}
export function pagination(query: Record<string, string>) {
  const page = Number(query.page ?? 1),
    limit = Number(query.limit ?? 20),
    offset = (page - 1) * limit;
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isInteger(page) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    page < 1
  )
    throw new BadRequestException();
  return { page, limit, offset };
}
export function envelope(
  data: unknown[],
  total: number,
  { page, limit }: ReturnType<typeof pagination>,
) {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return {
    data,
    meta: {
      page,
      limit,
      total,
      totalPages,
      hasPreviousPage: page > 1,
      hasNextPage: page < totalPages,
    },
  };
}
export function database(service: Service, url: string) {
  if (!url) throw Error('DATABASE_URL is required');
  class InitialSchema {
    name = service.name + 'Initial1790000000000';
    async up(runner: QueryRunner) {
      await runner.query(service.schema);
    }
    async down(runner: QueryRunner) {
      for (const table of [...service.tables].reverse())
        await runner.query('DROP TABLE "' + table + '"');
    }
  }
  const upgrades = (service.upgrades ?? []).map(({ name, up, down }, index) => {
    if (!/^[A-Za-z]+$/.test(name)) throw Error('Invalid upgrade name');
    return class {
      name = service.name + name + (1790000000001 + index);
      async up(runner: QueryRunner) {
        await runner.query(up);
      }
      async down(runner: QueryRunner) {
        await runner.query(down);
      }
    };
  });
  return new DataSource({
    type: 'postgres',
    url,
    migrations: [InitialSchema, ...upgrades],
    migrationsTableName: service.name + '_migrations',
    synchronize: false,
  });
}
export async function importLegacy(db: DataSource, service: Service, file: string) {
  const { DatabaseSync } = await import('node:sqlite');
  const source = new DatabaseSync(file, { readOnly: true });
  try {
    await db.transaction(async (manager) => {
      for (const table of service.tables) {
        const columns: string[] = (
          await manager.query(
            "SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=$1 AND is_identity='NO' ORDER BY ordinal_position",
            [table],
          )
        ).map((r: { column_name: string }) => r.column_name);
        const names = columns.map((c) => '"' + c + '"').join(',');
        const params = columns.map((_, i) => '$' + (i + 1)).join(',');
        for (const row of source
          .prepare('SELECT * FROM "' + table + '" ORDER BY rowid')
          .iterate()) {
          if (columns.some((c) => !Object.hasOwn(row, c)))
            throw Error('Unexpected legacy schema: ' + table);
          await manager.query(
            'INSERT INTO "' + table + '" (' + names + ') VALUES (' + params + ')',
            columns.map((c) => row[c]),
          );
        }
      }
    });
  } finally {
    source.close();
  }
}
async function verifySession(authorization: string) {
  const base = process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:3001/api/v1';
  try {
    const response = await fetch(base.replace(/\/$/, '') + '/auth/session-status', {
      headers: { authorization },
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    if (response.status === 401) throw new UnauthorizedException();
    if (!response.ok || (await response.json())?.data?.active !== true)
      throw new ServiceUnavailableException();
  } catch (error) {
    if (error instanceof UnauthorizedException) throw error;
    throw new ServiceUnavailableException('Session verification unavailable');
  }
}
export async function createApp(
  service: Service,
  db: DataSource,
  secret: string,
  key = '',
  checkSession = verifySession,
) {
  if (!secret || secret.length < 32 || (service.internal && key.length < 32))
    throw Error('Missing or short service secret');
  const app = await NestFactory.create(
    {
      module: PlatformModule,
      controllers: [Health, service.controller],
      providers: [{ provide: DataSource, useValue: db }],
    },
    { logger: ['error'] },
  );
  app.setGlobalPrefix('api/v1');
  app.use(helmet());
  const jwt = new JwtService({ secret });
  const reflector = new Reflector();
  app.useGlobalGuards({
    async canActivate(ctx: ExecutionContext) {
      const http = ctx.switchToHttp(),
        req = http.getRequest();
      http.getResponse().set('Cache-Control', 'no-store');
      const permission = reflector.get<string>('permission', ctx.getHandler());
      if (permission === 'public') return true;
      if (permission === 'internal') {
        const given = Buffer.from(req.get('x-internal-service-key') ?? ''),
          expected = Buffer.from(key);
        if (
          !service.internal ||
          given.length !== expected.length ||
          !timingSafeEqual(given, expected)
        )
          throw new ForbiddenException();
        return true;
      }
      let claims;
      try {
        claims = jwt.verify(req.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1], {
          algorithms: ['HS256'],
          issuer: process.env.JWT_ISSUER || 'nddtp-auth-service',
          audience: process.env.JWT_AUDIENCE || 'nddtp-platform',
        });
        if (
          claims.type !== 'access' ||
          !claims.exp ||
          typeof claims.sub !== 'string' ||
          !claims.sub
        )
          throw Error();
      } catch {
        throw new UnauthorizedException();
      }
      await checkSession(req.get('authorization'));
      req.subject = claims.sub;
      const can = (name: string) =>
        (Array.isArray(claims.roles) && claims.roles.includes('SUPER_ADMIN')) ||
        (Array.isArray(claims.permissions) && claims.permissions.includes(name));
      req.identity = { id: claims.sub, email: claims.email ?? claims.sub, can };
      return permission === 'self' || (!!permission && can(permission));
    },
  });
  return app;
}
export async function start(service: Service) {
  const env = process.env;
  const db = await database(service, env.DATABASE_URL ?? '').initialize();
  try {
    await db.runMigrations();
    if (process.argv[2] === 'import') {
      if (!process.argv[3]) throw Error('Provide the SQLite file path');
      await importLegacy(db, service, process.argv[3]);
      await db.destroy();
      return;
    }
    if (env.SEED_DEMO === 'true') {
      if (env.NODE_ENV !== 'development') throw Error('Demo seeds require development mode');
      const path = '../../../shared-seeds/demo-users.ts';
      const { DEMO_USERS } = await import(path);
      if (service.seed)
        await db.transaction(async (manager) => {
          for (const user of DEMO_USERS) await service.seed!(manager, user);
        });
    }
    const app = await createApp(
      service,
      db,
      env.JWT_ACCESS_SECRET || env.JWT_SECRET || '',
      env.INTERNAL_SERVICE_KEY,
    );
    app.enableShutdownHooks();
    app.useLogger(['error', 'warn', 'log']);
    await app.listen(Number(env.PORT || service.port), env.HOST || '127.0.0.1');
    service.worker?.(db);
  } catch (error) {
    await db.destroy();
    throw error;
  }
}
