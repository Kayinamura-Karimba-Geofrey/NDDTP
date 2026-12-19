import test from 'node:test';
import assert from 'node:assert/strict';
import { directory } from './user.js';
import { fixture } from './test-helper.js';
test('directory isolates self and filters privileged reads', async (t) => {
  const get = await fixture(t, directory);
  assert.equal((await get('/users/me', { type: 'refresh' })).status, 401);
  const me = await (await get('/users/me')).json();
  assert.equal(me.employeeNumber, 'RDF-00001');
  assert.equal((await get('/users')).status, 403);
  const admin = { permissions: ['users.read'] };
  assert.equal((await (await get('/users/' + me.id, admin)).json()).id, me.id);
  assert.equal(
    (await (await get('/users?search=mukamana&departmentId=HQ', admin)).json()).meta.total,
    1,
  );
  assert.equal((await get('/departments?limit=101', admin)).status, 400);
});
