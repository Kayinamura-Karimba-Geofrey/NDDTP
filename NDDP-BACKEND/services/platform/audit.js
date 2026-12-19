import express from 'express';
import { api, page, requirePermission, serviceOnly, start } from './common.js';

export function audit(db, users, secret, key) {
  const { app, internal, router } = api(secret);
  db.exec(`CREATE TABLE IF NOT EXISTS events(
 id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, service TEXT NOT NULL,
 action TEXT NOT NULL,userId TEXT,correlationId TEXT,result TEXT NOT NULL,severity TEXT)`);
  const insert = db.prepare(
    'INSERT INTO events VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',
  );
  internal.post('/events', serviceOnly(key), express.json({ limit: '8kb' }), (req, res) => {
    const { eventId, source, eventType, userId, correlationId } = req.body ?? {};
    if (
      ![eventId, source, eventType].every(
        (v) => typeof v === 'string' && /^[\w.-]{1,120}$/.test(v),
      ) ||
      ![userId, correlationId].every((v) => v == null || (typeof v === 'string' && v.length <= 128))
    )
      return res.sendStatus(400);
    const failure = eventType.endsWith('.failed');
    const severity = eventType.endsWith('.locked') ? 'HIGH' : failure ? 'MEDIUM' : null;
    const result = insert.run(
      eventId,
      new Date().toISOString(),
      source,
      eventType,
      userId ?? null,
      correlationId ?? null,
      failure ? 'FAILURE' : 'SUCCESS',
      severity,
    );
    res.status(result.changes ? 201 : 200).json({ id: eventId });
  });
  router.use(requirePermission('audit.read'));
  router.get('/audit-logs', (req, res) =>
    page(req, res, db.prepare('SELECT * FROM events ORDER BY rowid DESC').all()),
  );
  router.get('/security-events', (req, res) =>
    page(
      req,
      res,
      db
        .prepare(
          'SELECT *,action AS eventType, action AS summary FROM events WHERE severity IS NOT NULL ORDER BY rowid DESC',
        )
        .all(),
    ),
  );
  return app;
}
if (import.meta.main) await start('audit', 3005, audit);
