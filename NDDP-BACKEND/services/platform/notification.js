import { api, page, requirePermission, start } from './common.js';
import { randomUUID } from 'node:crypto';

export function notifications(db, users, secret) {
  const { app, router } = api(secret);
  db.exec(`CREATE TABLE IF NOT EXISTS messages(
 id TEXT PRIMARY KEY, recipient TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,
 createdAt TEXT NOT NULL,isRead INTEGER DEFAULT 0, sender TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS inbox ON messages(recipient,createdAt);
 CREATE TABLE IF NOT EXISTS preferences(userId TEXT PRIMARY KEY,settings TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS publications(id TEXT PRIMARY KEY,kind TEXT NOT NULL,record TEXT NOT NULL);`);
  const prefs = (id) =>
    JSON.parse(
      db.prepare('SELECT settings FROM preferences WHERE userId=?').get(id)?.settings ?? '{}',
    );
  router.get('/preferences', (req, res) => res.json(prefs(req.user.sub)));
  router.post('/preferences', (req, res) => {
    const settings = prefs(req.user.sub);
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
      const value = req.body?.[field];
      if (value === undefined) continue;
      if (
        field.startsWith('quiet')
          ? typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)
          : field === 'preferredLanguage'
            ? typeof value !== 'string' || value.length > 60
            : typeof value !== 'boolean'
      )
        return res.sendStatus(400);
      settings[field] = value;
    }
    db.prepare('INSERT OR REPLACE INTO preferences VALUES(?,?)').run(
      req.user.sub,
      JSON.stringify(settings),
    );
    res.json(settings);
  });
  router.get('/notifications/inbox', (req, res) =>
    page(
      req,
      res,
      db
        .prepare(
          "SELECT *, 'IN_APP' AS channel,'notification' AS sourceService FROM messages WHERE recipient=? ORDER BY rowid DESC",
        )
        .all(req.user.sub),
    ),
  );
  router.post('/notifications/:id/read', (req, res) => {
    const result = db
      .prepare('UPDATE messages SET isRead=1 WHERE id=? AND recipient=?')
      .run(req.params.id, req.user.sub);
    res.sendStatus(result.changes ? 204 : 404);
  });
  const manage = requirePermission('notification.manage');
  const list = (kind) =>
    db
      .prepare('SELECT record FROM publications WHERE kind=? ORDER BY rowid DESC')
      .all(kind)
      .map((row) => JSON.parse(row.record));
  const save = (kind, item) =>
    db.prepare('INSERT INTO publications VALUES(?,?,?)').run(item.id, kind, JSON.stringify(item));
  router.get('/announcements', (_, res) => res.json(list('announcements')));
  router.use(manage);
  for (const kind of ['templates', 'announcements', 'broadcasts']) {
    if (kind !== 'announcements') router.get('/' + kind, (_, res) => res.json(list(kind)));
    router.post('/' + kind, (req, res) => {
      const {
        title,
        body = '',
        recipientIds,
        name,
        code,
        subject,
        category,
        expiryDate,
        priority = 'Normal',
      } = req.body ?? {};
      const createdAt = new Date().toISOString(),
        id = randomUUID();
      const valid = (value) =>
        typeof value === 'string' && value.trim().length > 0 && value.length <= 200;
      if (typeof body !== 'string' || !valid(priority)) return res.sendStatus(400);
      if (kind === 'templates') {
        if (!valid(name) || !valid(code) || typeof subject !== 'string') return res.sendStatus(400);
        const item = { name, code, subject, body, id, createdAt, channel: 'IN_APP' };
        save(kind, item);
        return res.status(201).json(item);
      }
      if (!valid(title)) return res.sendStatus(400);
      if (kind === 'announcements') {
        if (req.body.audience !== 'ALL' || !valid(category) || !valid(expiryDate))
          return res.sendStatus(400);
        const item = {
          id,
          title,
          body,
          category,
          expiryDate,
          priority,
          audience: 'ALL',
          publishDate: createdAt,
          status: 'PUBLISHED',
        };
        save(kind, item);
        return res.status(201).json(item);
      }
      if (
        !Array.isArray(recipientIds) ||
        !recipientIds.length ||
        recipientIds.length > 250 ||
        !recipientIds.every(valid)
      )
        return res.sendStatus(400);
      const targets = [...new Set(recipientIds)].filter(
        (user) => prefs(user).inAppEnabled !== false,
      );
      const item = {
        id,
        title,
        body,
        audience: 'Selected users',
        channels: 'IN_APP',
        sentAt: createdAt,
        recipients: targets.length,
        status: targets.length ? 'DELIVERED' : 'CANCELLED',
      };
      const insert = db.prepare(
        'INSERT INTO messages(id,recipient,title,body,createdAt,sender) VALUES(?,?,?,?,?,?)',
      );
      db.exec('BEGIN');
      try {
        for (const user of targets)
          insert.run(randomUUID(), user, title, body, createdAt, req.user.sub);
        save(kind, item);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      res.status(201).json(item);
    });
  }
  router.get('/delivery-logs', (_, res) =>
    res.json(
      db
        .prepare(
          "SELECT id,recipient,createdAt AS sentTime,createdAt AS deliveredTime,isRead AS opened,'IN_APP' AS channel,'DELIVERED' AS status,'notification' AS service FROM messages ORDER BY rowid DESC LIMIT 100",
        )
        .all(),
    ),
  );
  return app;
}
if (import.meta.main) await start('notification', 3004, notifications);
