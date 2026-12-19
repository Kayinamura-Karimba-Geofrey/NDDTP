import { api, page, requirePermission, start } from './common.js';
export function directory(db, users = [], secret) {
  const { app, router } = api(secret);
  db.exec(`CREATE TABLE IF NOT EXISTS profiles (
 id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, firstName TEXT NOT NULL, lastName TEXT NOT NULL,
 employeeNumber TEXT UNIQUE NOT NULL, rank TEXT, jobTitle TEXT, departmentId TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'ACTIVE', createdAt TEXT DEFAULT CURRENT_TIMESTAMP)`);
  const insert = db.prepare(
    'INSERT OR IGNORE INTO profiles(id,email,firstName,lastName,employeeNumber,rank,jobTitle,departmentId) VALUES(?,?,?,?,?,?,?,?)',
  );
  for (const u of users)
    insert.run(
      u.id,
      u.email,
      u.firstName,
      u.lastName,
      u.employeeNumber,
      u.rank,
      u.jobTitle,
      u.departmentCode,
    );
  const department = (id) => ({ id, code: id, name: id });
  const profile = (row) => ({ ...row, department: department(row.departmentId) });
  function lookup(id, res) {
    const row = db.prepare('SELECT * FROM profiles WHERE id=?').get(id);
    return row ? res.json(profile(row)) : res.sendStatus(404);
  }
  router.get('/users/me', (req, res) => lookup(req.user.sub, res));
  const read = requirePermission('users.read');
  router.get('/users/:id', read, (req, res) => lookup(req.params.id, res));
  router.get('/users', read, (req, res) => {
    const { search = '', departmentId = '', status = '' } = req.query;
    if (![search, departmentId, status].every((s) => typeof s === 'string'))
      return res.sendStatus(400);
    const rows = db
      .prepare(
        `SELECT * FROM profiles WHERE (?='' OR status=?) AND (?='' OR departmentId=?)
 AND instr(lower(firstName||' '||lastName||' '||email||' '||employeeNumber),lower(?))>0 ORDER BY lastName,id`,
      )
      .all(status, status, departmentId, departmentId, search);
    page(req, res, rows.map(profile));
  });
  router.get('/departments', read, (req, res) =>
    page(
      req,
      res,
      db
        .prepare('SELECT DISTINCT departmentId FROM profiles ORDER BY departmentId')
        .all()
        .map((r) => department(r.departmentId)),
    ),
  );
  return app;
}
if (import.meta.main) await start('user', 3003, directory);
