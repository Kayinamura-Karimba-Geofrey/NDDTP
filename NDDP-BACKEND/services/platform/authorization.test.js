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
