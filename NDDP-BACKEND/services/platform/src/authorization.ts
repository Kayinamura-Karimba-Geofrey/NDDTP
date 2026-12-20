import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  Access,
  Identity,
  IdentityInfo,
  Subject,
  Service,
  start,
  pagination,
  envelope,
} from './platform.js';
import { enqueue, outboxTable, startOutbox } from './outbox.js';
const events = 'authorization_events';
const policy: Record<string, string[]> = {
  SUPER_ADMIN: ['*'],
  PLATFORM_ADMIN: ['users.read', 'authorization.read', 'audit.read', 'notification.manage'],
  HR_MANAGER: [
    'users.read',
    'personnel.read',
    'personnel.write',
    'leave.approve',
    'leave.manage',
    'training.manage',
    'performance.manage',
    'performance.review',
    'recruitment.manage',
    'welfare.manage',
  ],
  DEPARTMENT_MANAGER: ['performance.review', 'inventory.read', 'procurement.approve'],
  STOREKEEPER: ['inventory.read', 'inventory.manage', 'procurement.receive'],
  PROCUREMENT_OFFICER: ['procurement.manage', 'inventory.read'],
  FINANCE_OFFICER: ['finance.manage', 'finance.pay'],
  FINANCE_MANAGER: ['finance.manage', 'finance.approve'],
  FLEET_MANAGER: ['fleet.manage'],
  SECURITY_OFFICER: ['visitor.manage'],
  EMPLOYEE: [],
  RECRUITMENT_OFFICER: ['recruitment.manage'],
};
type Filters = Record<string, string>;
// Validates an assignment change. Nobody changes their own roles, so an administrator cannot
// escalate or lock themselves out.
function change(actor: IdentityInfo, body: Record<string, unknown>) {
  const userId = body?.userId,
    roleCode = body?.roleCode;
  if (typeof userId !== 'string' || !userId.trim() || userId.length > 64)
    throw new BadRequestException('Invalid user');
  if (typeof roleCode !== 'string' || !Object.hasOwn(policy, roleCode))
    throw new BadRequestException('Unknown role');
  if (userId === actor.id)
    throw new ForbiddenException('Another administrator must change your roles');
  return { userId, roleCode };
}
function catalog<T extends { code: string; name: string; status: string; module?: string }>(
  query: Filters,
  items: T[],
) {
  const paging = pagination(query);
  const { status, module, search = '' } = query;
  const matched = items.filter(
    (i) =>
      (!status || status === i.status) &&
      (!module || module === i.module) &&
      (i.name + ' ' + i.code).toLowerCase().includes(String(search).toLowerCase()),
  );
  return envelope(
    matched.slice(paging.offset, paging.offset + paging.limit),
    matched.length,
    paging,
  );
}
@Controller()
class Authorization {
  constructor(private db: DataSource) {}
  @Get('internal/users/:id/effective-permissions')
  @Access('internal')
  async effective(@Param('id') userId: string) {
    const rows: { roleCode: string }[] = await this.db.query(
      'SELECT "roleCode" FROM assignments WHERE "userId"=$1 ORDER BY id',
      [userId],
    );
    const roles = rows.map((r) => r.roleCode).filter((code) => Object.hasOwn(policy, code));
    return {
      userId,
      roles,
      permissions: [...new Set(roles.flatMap((code) => policy[code]))],
      computedAt: new Date().toISOString(),
    };
  }
  private async holders(permission: string) {
    const roles = Object.keys(policy).filter((code) =>
      policy[code].some((p) => p === '*' || p === permission),
    );
    const rows: { userId: string }[] = await this.db.query(
      'SELECT DISTINCT "userId" FROM assignments WHERE "roleCode"=ANY($1)',
      [roles],
    );
    return rows.map((r) => r.userId);
  }
  @Get('internal/leave-approvers')
  @Access('internal')
  leaveApprovers() {
    return this.holders('leave.approve');
  }
  @Get('internal/performance-reviewers')
  @Access('internal')
  performanceReviewers() {
    return this.holders('performance.review');
  }
  @Get('internal/recruitment-managers')
  @Access('internal')
  recruitmentManagers() {
    return this.holders('recruitment.manage');
  }
  @Get('internal/welfare-managers')
  @Access('internal')
  welfareManagers() {
    return this.holders('welfare.manage');
  }
  @Get('internal/finance-approvers')
  @Access('internal')
  financeApprovers() {
    return this.holders('finance.approve');
  }
  @Get('internal/finance-payers')
  @Access('internal')
  financePayers() {
    return this.holders('finance.pay');
  }
  @Get('internal/procurement-approvers')
  @Access('internal')
  procurementApprovers() {
    return this.holders('procurement.approve');
  }
  @Get('internal/visitor-officers')
  @Access('internal')
  visitorOfficers() {
    return this.holders('visitor.manage');
  }
  @Get('internal/fleet-managers')
  @Access('internal')
  fleetManagers() {
    return this.holders('fleet.manage');
  }
  @Get('internal/inventory-managers')
  @Access('internal')
  inventoryManagers() {
    return this.holders('inventory.manage');
  }
  @Get('internal/training-managers')
  @Access('internal')
  trainingManagers() {
    return this.holders('training.manage');
  }
  @Get('authorization/me/permissions') @Access('self') self(@Subject() id: string) {
    return this.effective(id);
  }
  @Get(['assignments', 'assignments/user/:id'])
  @Access('authorization.read')
  assignments(@Param('id') id?: string) {
    return this.db.query(
      `SELECT *, 'ACTIVE' AS status,replace("roleCode",'_',' ') AS "roleName" FROM assignments WHERE ($1::text IS NULL OR "userId"=$1) ORDER BY id`,
      [id ?? null],
    );
  }
  // authorization.manage is held only through SUPER_ADMIN's wildcard. Changes apply when the user's
  // next access token is issued, within the access token lifetime.
  @Post('assignments')
  @Access('authorization.manage')
  grant(@Identity() actor: IdentityInfo, @Body() body: Record<string, unknown>) {
    const { userId, roleCode } = change(actor, body);
    return this.db.transaction(async (tx) => {
      const [row] = await tx.query(
        `INSERT INTO assignments("userId","roleCode") VALUES($1,$2) ON CONFLICT DO NOTHING
 RETURNING *,'ACTIVE' AS status,replace("roleCode",'_',' ') AS "roleName"`,
        [userId, roleCode],
      );
      if (!row) throw new ConflictException('The user already holds this role');
      await enqueue(tx, events, {
        action: 'role_granted',
        actor: actor.id,
        reference: roleCode,
        owner: userId,
      });
      return row;
    });
  }
  @Post('assignments/revoke')
  @Access('authorization.manage')
  revoke(@Identity() actor: IdentityInfo, @Body() body: Record<string, unknown>) {
    const { userId, roleCode } = change(actor, body);
    return this.db.transaction(async (tx) => {
      // Serialize revocations so two administrators cannot remove each other at once.
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('authorization_assignments'))");
      const [rows] = await tx.query(
        'DELETE FROM assignments WHERE "userId"=$1 AND "roleCode"=$2 RETURNING id',
        [userId, roleCode],
      );
      if (!rows.length) throw new NotFoundException('The user does not hold this role');
      if (roleCode === 'SUPER_ADMIN') {
        const [{ left }] = await tx.query(
          `SELECT count(*)::int AS left FROM assignments WHERE "roleCode"='SUPER_ADMIN'`,
        );
        if (!left) throw new ConflictException('At least one super administrator must remain');
      }
      await enqueue(tx, events, {
        action: 'role_revoked',
        actor: actor.id,
        reference: roleCode,
        owner: userId,
      });
      return { userId, roleCode, status: 'REVOKED' };
    });
  }
  @Get('roles')
  @Access('authorization.read')
  async roles(@Query() q: Filters) {
    const rows: { code: string; total: number }[] = await this.db.query(
      'SELECT "roleCode" AS code,count(*)::int AS total FROM assignments GROUP BY "roleCode"',
    );
    return catalog(
      q,
      Object.keys(policy).map((code) => ({
        id: code,
        code,
        name: code.replaceAll('_', ' '),
        status: 'ACTIVE',
        isSystem: true,
        userCount: rows.find((r) => r.code === code)?.total ?? 0,
      })),
    );
  }
  @Get('permissions')
  @Access('authorization.read')
  permissions(@Query() q: Filters) {
    return catalog(
      q,
      [...new Set(Object.values(policy).flat())].map((code) => {
        const [module, action = '*'] = code.split('.');
        return {
          id: code,
          code,
          name: code,
          module,
          action,
          resource: module,
          status: 'ACTIVE',
          permissionType: action === 'read' ? 'READ' : 'ADMIN',
        };
      }),
    );
  }
}
export const authorization: Service = {
  name: 'authorization',
  controller: Authorization,
  port: 3002,
  internal: true,
  tables: ['assignments'],
  upgrades: [{ name: 'Events', up: outboxTable(events), down: 'DROP TABLE ' + events }],
  worker: (db) =>
    startOutbox(db, {
      table: events,
      source: 'authorization',
      notify: 'authorization-events',
      title: (event) =>
        'Role ' + event.reference.replaceAll('_', ' ') + ' ' + event.action.replace('role_', ''),
    }),
  schema: `CREATE TABLE assignments(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,"userId" text NOT NULL,"roleCode" text NOT NULL,"assignedAt" timestamptz DEFAULT now(),UNIQUE("userId","roleCode"))`,
  async seed(db, user) {
    await db.query(
      'INSERT INTO assignments("userId","roleCode") VALUES($1,$2) ON CONFLICT DO NOTHING',
      [user.id, user.roleCode],
    );
  },
};
if (import.meta.main) await start(authorization);
