import { api, page, requirePermission, serviceOnly, start } from './common.js';
const policy = {
  SUPER_ADMIN: ['*'],
  PLATFORM_ADMIN: ['users.read', 'authorization.read', 'audit.read', 'notification.manage'],
  HR_MANAGER: ['users.read', 'personnel.read', 'personnel.write'],
  DEPARTMENT_MANAGER: [],
  EMPLOYEE: [],
  RECRUITMENT_OFFICER: [],
};
export function authorization(db, users = [], secret, key) {
  const { app, router, internal } = api(secret);
  db.exec(`CREATE TABLE IF NOT EXISTS assignments(
 userId TEXT NOT NULL, roleCode TEXT NOT NULL, assignedAt TEXT DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(userId,roleCode))`);
  const assign = db.prepare('INSERT OR IGNORE INTO assignments(userId,roleCode) VALUES(?,?)');
  for (const user of users) assign.run(user.id, user.roleCode);
  const effective = (userId) => {
    const roles = db
      .prepare('SELECT roleCode FROM assignments WHERE userId=?')
      .all(userId)
      .map((r) => r.roleCode)
      .filter((code) => Object.hasOwn(policy, code));
    return {
      userId,
      roles,
      permissions: [...new Set(roles.flatMap((code) => policy[code]))],
      computedAt: new Date().toISOString(),
    };
  };
  internal.get('/users/:id/effective-permissions', serviceOnly(key), (req, res) =>
    res.json(effective(req.params.id)),
  );
  router.get('/authorization/me/permissions', (req, res) => res.json(effective(req.user.sub)));
  router.use(requirePermission('authorization.read'));
  const name = (code) => code.replaceAll('_', ' ');
  const assignments = db.prepare('SELECT rowid AS id,* FROM assignments');
  router.get(['/assignments', '/assignments/user/:id'], (req, res) =>
    res.json(
      assignments
        .all()
        .filter((a) => !req.params.id || a.userId === req.params.id)
        .map((a) => ({ ...a, id: String(a.id), status: 'ACTIVE', roleName: name(a.roleCode) })),
    ),
  );
  function catalog(req, res, items) {
    const { search = '', status, module } = req.query;
    page(
      req,
      res,
      items.filter(
        (i) =>
          (!status || status === i.status) &&
          (!module || module === i.module) &&
          (i.name + ' ' + i.code).toLowerCase().includes(String(search).toLowerCase()),
      ),
    );
  }
  router.get('/roles', (req, res) => {
    const rows = assignments.all();
    catalog(
      req,
      res,
      Object.keys(policy).map((code) => ({
        id: code,
        code,
        name: name(code),
        status: 'ACTIVE',
        isSystem: true,
        userCount: rows.filter((r) => r.roleCode === code).length,
      })),
    );
  });
  router.get('/permissions', (req, res) =>
    catalog(
      req,
      res,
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
    ),
  );
  return app;
}
if (import.meta.main) await start('authorization', 3002, authorization);
