import { randomUUID } from 'node:crypto';
import { api, page, requirePermission, start } from './common.js';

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
const related = {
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
const valid = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 250;
const decode = (row) => JSON.parse(row.record);
export function personnel(db, users = [], secret) {
  const { app, router } = api(secret);
  db.exec(`CREATE TABLE IF NOT EXISTS staff(id TEXT PRIMARY KEY,serviceNumber TEXT UNIQUE COLLATE NOCASE,employeeNumber TEXT UNIQUE COLLATE NOCASE,record TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS related(id TEXT PRIMARY KEY,kind TEXT NOT NULL,personnelId TEXT REFERENCES staff(id),record TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS history(id TEXT PRIMARY KEY,personnelId TEXT REFERENCES staff(id),eventType TEXT,description TEXT,eventDate TEXT,performedBy TEXT)`);
  const find = (id) => db.prepare('SELECT record FROM staff WHERE id=?').get(id);
  const insert = db.prepare('INSERT INTO staff VALUES(?,?,?,?)');
  for (const u of users) {
    if (find(u.id)) continue;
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
    insert.run(
      id,
      serviceNumber,
      employeeNumber,
      JSON.stringify({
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
      }),
    );
  }
  const read = requirePermission('personnel.read'),
    write = requirePermission('personnel.write');
  router.get('/personnel', read, (req, res) => {
    const { search = '', serviceStatus } = req.query;
    const items = db
      .prepare('SELECT record FROM staff ORDER BY employeeNumber')
      .all()
      .map(decode)
      .filter(
        (p) =>
          (!serviceStatus || p.serviceStatus === serviceStatus) &&
          [...required, 'email'].some((k) =>
            p[k]?.toLowerCase().includes(String(search).toLowerCase()),
          ),
      );
    page(req, res, items);
  });
  router.get('/personnel/:id', read, (req, res) => {
    const row = find(req.params.id);
    return row ? res.json(decode(row)) : res.sendStatus(404);
  });
  router.get('/personnel/:id/service-history', read, (req, res) => {
    if (!find(req.params.id)) return res.sendStatus(404);
    res.json({
      data: db
        .prepare('SELECT * FROM history WHERE personnelId=? ORDER BY rowid DESC')
        .all(req.params.id),
    });
  });
  function record(req, id, event, description, save) {
    db.exec('BEGIN');
    try {
      save();
      if (id)
        db.prepare('INSERT INTO history VALUES(?,?,?,?,?,?)').run(
          randomUUID(),
          id,
          event,
          description,
          new Date().toISOString(),
          req.user.sub,
        );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function upsert(req, res) {
    const existing = req.params.id && find(req.params.id);
    if (req.params.id && !existing) return res.sendStatus(404);
    const item = existing
      ? decode(existing)
      : { id: randomUUID(), createdAt: new Date().toISOString(), serviceStatus: 'ACTIVE' };
    const changes = fields.filter((k) => Object.hasOwn(req.body ?? {}, k));
    if (!changes.length) return res.sendStatus(400);
    for (const k of changes) {
      if (typeof req.body[k] !== 'string' || req.body[k].length > 250) return res.sendStatus(400);
      item[k] = req.body[k].trim();
    }
    if (!required.every((k) => valid(item[k])) || !statuses.includes(item.serviceStatus))
      return res.sendStatus(400);
    if (
      db
        .prepare('SELECT id FROM staff WHERE (serviceNumber=? OR employeeNumber=?) AND id<>?')
        .get(item.serviceNumber, item.employeeNumber, item.id)
    )
      return res.sendStatus(409);
    record(req, item.id, existing ? 'UPDATED' : 'CREATED', changes.join(', '), () => {
      if (existing)
        db.prepare('UPDATE staff SET serviceNumber=?,employeeNumber=?,record=? WHERE id=?').run(
          item.serviceNumber,
          item.employeeNumber,
          JSON.stringify(item),
          item.id,
        );
      else insert.run(item.id, item.serviceNumber, item.employeeNumber, JSON.stringify(item));
    });
    res.status(existing ? 200 : 201).json(item);
  }
  router.post('/personnel', write, upsert);
  router.put('/personnel/:id', write, upsert);
  for (const [kind, keys] of Object.entries(related)) {
    router.get('/' + kind, read, (req, res) =>
      res.json(
        db
          .prepare('SELECT record FROM related WHERE kind=? ORDER BY rowid DESC')
          .all(kind)
          .map(decode),
      ),
    );
    router.post('/' + kind, write, (req, res) => {
      const body = req.body ?? {};
      if (
        !keys.every((k) => valid(body[k])) ||
        !Object.values(body).every(
          (v) =>
            typeof v === 'boolean' ||
            typeof v === 'number' ||
            (typeof v === 'string' && v.length <= 500),
        )
      )
        return res.sendStatus(400);
      const id = ['units', 'positions'].includes(kind) ? null : body.personnelId;
      if (id !== null && (!valid(id) || !find(id))) return res.sendStatus(400);
      const item = { ...body, id: randomUUID(), personnelId: id };
      record(req, id, kind, 'Record added', () =>
        db
          .prepare('INSERT INTO related VALUES(?,?,?,?)')
          .run(item.id, kind, id, JSON.stringify(item)),
      );
      res.status(201).json(item);
    });
  }
  return app;
}
if (import.meta.main) await start('personnel', 3006, personnel);
