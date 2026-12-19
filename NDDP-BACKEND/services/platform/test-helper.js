import { DatabaseSync } from 'node:sqlite';
import jwt from 'jsonwebtoken';
import { once } from 'node:events';
import { DEMO_USERS } from '../../shared-seeds/demo-users.ts';
export async function fixture(t, create) {
  const secret = 'test'.repeat(10);
  const db = new DatabaseSync(':memory:');
  const server = create(db, DEMO_USERS, secret).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    db.close();
  });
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
