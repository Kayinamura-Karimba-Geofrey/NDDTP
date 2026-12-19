import express from 'express';
import jwt from 'jsonwebtoken';
import { DatabaseSync } from 'node:sqlite';

export function api(secret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET) {
  if (!secret || secret.length < 32)
    throw Error('Set JWT_ACCESS_SECRET (32+ characters) to match Auth');
  const app = express();
  app.disable('x-powered-by');
  app.get('/api/v1/health/live', (_, res) => res.json({ status: 'ok' }));
  const internal = express.Router();
  app.use('/api/v1/internal', internal);
  const router = express.Router();
  app.use('/api/v1', router);
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
      const claims = jwt.verify(req.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1], secret, {
        algorithms: ['HS256'],
        issuer: process.env.JWT_ISSUER || 'nddtp-auth-service',
        audience: process.env.JWT_AUDIENCE || 'nddtp-platform',
      });
      if (claims.type !== 'access' || !claims.exp || typeof claims.sub !== 'string' || !claims.sub)
        throw Error();
      req.user = claims;
    } catch {
      return res.status(401).json({ message: 'Invalid access token' });
    }
    next();
  });
  router.use(express.json({ limit: '32kb' }));
  return { app, router, internal };
}
export function requirePermission(permission) {
  return (req, res, next) => {
    const { roles, permissions } = req.user;
    if (
      (Array.isArray(roles) && roles.includes('SUPER_ADMIN')) ||
      (Array.isArray(permissions) && permissions.includes(permission))
    )
      return next();
    res.sendStatus(403);
  };
}
export function page(req, res, items) {
  const page = Number(req.query.page ?? 1),
    limit = Number(req.query.limit ?? 20);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    return res.sendStatus(400);
  const total = items.length,
    totalPages = Math.max(1, Math.ceil(total / limit));
  res.json({
    data: items.slice((page - 1) * limit, page * limit),
    meta: {
      page,
      limit,
      total,
      totalPages,
      hasNextPage: page < totalPages,
      hasPreviousPage: page > 1,
    },
  });
}
export async function start(name, port, create) {
  const db = new DatabaseSync(process.env.DB_FILE || name + '.sqlite');
  let users = [];
  if (process.env.SEED_DEMO === 'true') {
    if (process.env.NODE_ENV !== 'development') throw Error('Demo seeds require development mode');
    users = (await import('../../shared-seeds/demo-users.ts')).DEMO_USERS;
  }
  create(db, users).listen(Number(process.env.PORT || port), process.env.HOST || '127.0.0.1');
}

export function serviceOnly(key = process.env.INTERNAL_SERVICE_KEY) {
  if (!key || key.length < 32) throw Error('Set INTERNAL_SERVICE_KEY (32+ characters)');
  return (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.get('x-internal-service-key') !== key) return res.sendStatus(403);
    next();
  };
}
