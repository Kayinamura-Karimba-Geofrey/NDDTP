import test from 'node:test';
import assert from 'node:assert/strict';
import { directory } from './dist/user.js';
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

import { database, importLegacy } from './dist/platform.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
test('imports SQLite profiles and rolls back conflicting batches', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'directory-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'users.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE profiles(id,email,firstName,lastName,employeeNumber,rank,jobTitle,departmentId,status,createdAt);
 INSERT INTO profiles VALUES('legacy','legacy@example.test','Legacy','Account','legacy',null,null,'HQ','ACTIVE',CURRENT_TIMESTAMP)`);
  const db = await database(directory, process.env.TEST_DATABASE_URL).initialize();
  t.after(() => db.destroy());
  await db.runMigrations();
  await importLegacy(db, directory, file);
  legacy.exec(
    "UPDATE profiles SET id='other',email='other@example.test',employeeNumber='other'; INSERT INTO profiles SELECT 'legacy',email,firstName,lastName,employeeNumber,rank,jobTitle,departmentId,status,createdAt FROM profiles",
  );
  legacy.close();
  await assert.rejects(importLegacy(db, directory, file));
  assert.deepEqual(await db.query("SELECT id FROM profiles WHERE id IN ('legacy','other')"), [
    { id: 'legacy' },
  ]);
});
