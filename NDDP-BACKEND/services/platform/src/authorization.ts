import { Controller, Get, Param, Query } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Access, Subject, Service, start, pagination, envelope } from './platform.js';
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
  DEPARTMENT_MANAGER: ['performance.review', 'inventory.read'],
  STOREKEEPER: ['inventory.read', 'inventory.manage'],
  FLEET_MANAGER: ['fleet.manage'],
  EMPLOYEE: [],
  RECRUITMENT_OFFICER: ['recruitment.manage'],
};
type Filters = Record<string, string>;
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
  schema: `CREATE TABLE assignments(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,"userId" text NOT NULL,"roleCode" text NOT NULL,"assignedAt" timestamptz DEFAULT now(),UNIQUE("userId","roleCode"))`,
  async seed(db, user) {
    await db.query(
      'INSERT INTO assignments("userId","roleCode") VALUES($1,$2) ON CONFLICT DO NOTHING',
      [user.id, user.roleCode],
    );
  },
};
if (import.meta.main) await start(authorization);
