import test from 'node:test';
import assert from 'node:assert/strict';
import { authorization } from './dist/authorization.js';
import { fixture } from './test-helper.js';
test('internal lookup requires service credentials and matches self permissions', async (t) => {
  const key = 'test-key'.repeat(5);
  const get = await fixture(t, authorization, key);
  const self = await (await get('/authorization/me/permissions')).json();
  assert.deepEqual(self.roles, ['SUPER_ADMIN']);
  const url = '/internal/users/' + self.userId + '/effective-permissions';
  assert.equal((await get(url)).status, 403);
  const internal = await (
    await get(url, {}, { headers: { 'x-internal-service-key': key } })
  ).json();
  assert.deepEqual(internal.permissions, ['*']);
  assert.deepEqual(
    (await (await get('/authorization/me/permissions', { sub: 'unknown' })).json()).permissions,
    [],
  );
  assert.equal((await get('/roles')).status, 403);
  assert.equal(
    (await (await get('/roles?search=employee', { permissions: ['authorization.read'] })).json())
      .meta.total,
    1,
  );
});
test('super administrators grant and revoke roles, never their own, keeping one super admin', async (t) => {
  const key = 'test-key'.repeat(5);
  const get = await fixture(t, authorization, key);
  const { database } = await import('./dist/platform.js');
  const db = await database(authorization, process.env.TEST_DATABASE_URL ?? '').initialize();
  t.after(() => db.destroy());
  const self = await (await get('/authorization/me/permissions')).json();
  const admin = { roles: ['SUPER_ADMIN'] };
  const post = (path, body, claims = admin) =>
    get(path, claims, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const lookup = async (id) =>
    (
      await (
        await get(
          '/internal/users/' + id + '/effective-permissions',
          {},
          {
            headers: { 'x-internal-service-key': key },
          },
        )
      ).json()
    ).permissions;
  const keeper = { userId: 'new-keeper', roleCode: 'STOREKEEPER' };
  assert.equal(
    (await post('/assignments', keeper, { permissions: ['authorization.read'] })).status,
    403,
  );
  assert.equal((await post('/assignments', { ...keeper, roleCode: 'OWNER' })).status, 400);
  assert.equal((await post('/assignments', { ...keeper, userId: '' })).status, 400);
  assert.equal(
    (await post('/assignments', { userId: self.userId, roleCode: 'HR_MANAGER' })).status,
    403,
  );
  const granted = await post('/assignments', keeper);
  assert.equal(granted.status, 201);
  assert.equal((await granted.json()).roleName, 'STOREKEEPER');
  assert.equal((await post('/assignments', keeper)).status, 409);
  assert.deepEqual((await lookup('new-keeper')).sort(), [
    'inventory.manage',
    'inventory.read',
    'procurement.receive',
  ]);
  assert.equal((await post('/assignments/revoke', keeper)).status, 201);
  assert.equal((await post('/assignments/revoke', keeper)).status, 404);
  assert.deepEqual(await lookup('new-keeper'), []);
  assert.equal(
    (await post('/assignments/revoke', { userId: self.userId, roleCode: 'SUPER_ADMIN' })).status,
    403,
  );

  // Two super administrators revoking each other at once: exactly one remains.
  await db.query(`DELETE FROM assignments WHERE "roleCode"='SUPER_ADMIN' AND "userId"<>$1`, [
    self.userId,
  ]);
  assert.equal(
    (await post('/assignments', { userId: 'second-admin', roleCode: 'SUPER_ADMIN' })).status,
    201,
  );
  const results = await Promise.all([
    post('/assignments/revoke', { userId: 'second-admin', roleCode: 'SUPER_ADMIN' }),
    post(
      '/assignments/revoke',
      { userId: self.userId, roleCode: 'SUPER_ADMIN' },
      { ...admin, sub: 'second-admin' },
    ),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  const [{ left }] = await db.query(
    `SELECT count(*)::int AS left FROM assignments WHERE "roleCode"='SUPER_ADMIN'`,
  );
  assert.equal(left, 1);
  const recorded = await db.query(
    'SELECT action,actor,owner,reference FROM authorization_events ORDER BY sequence',
  );
  assert.deepEqual(
    recorded.slice(0, 2).map((e) => [e.action, e.owner, e.reference]),
    [
      ['role_granted', 'new-keeper', 'STOREKEEPER'],
      ['role_revoked', 'new-keeper', 'STOREKEEPER'],
    ],
  );
  assert.ok(recorded.every((e) => e.actor !== e.owner));
});
