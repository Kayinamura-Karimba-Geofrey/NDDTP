import { DatabaseSync } from 'node:sqlite';
import jwt from 'jsonwebtoken';
import { once } from 'node:events';
import { DEMO_USERS } from '../../shared-seeds/demo-users.ts';
import { createApp, database } from './dist/platform.js';
export async function fixture(t, create, key) {
  const secret = 'test'.repeat(10);
  let server;
  if (typeof create === 'function') {
    const db = new DatabaseSync(':memory:');
    server = create(db, DEMO_USERS, secret).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.close();
      db.close();
    });
  } else {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) throw Error('Set TEST_DATABASE_URL to a disposable PostgreSQL database');
    const db = await database(create, url).initialize();
    t.after(() => db.destroy());
    await db.runMigrations();
    await db.runMigrations();
    if (create.seed) for (const user of DEMO_USERS) await create.seed(db.manager, user);
    const app = await createApp(create, db, secret, key);
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
    t.after(() => app.close());
  }
  return (path, claims = {}, options = {}) =>
    fetch('http://127.0.0.1:' + server.address().port + '/api/v1' + path, {
      ...options,
      headers: {
        authorization:
          'Bearer ' +
          jwt.sign({ sub: DEMO_USERS[0].id, type: 'access', ...claims }, secret, {
            expiresIn: 60,
            issuer: 'nddtp-auth-service',
            audience: 'nddtp-platform',
          }),
        ...options.headers,
      },
    });
}
