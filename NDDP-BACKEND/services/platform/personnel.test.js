import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './test-helper.js';
import { personnel } from './dist/personnel.js';
test('personnel enforces permissions, identifiers, history and links', async (t) => {
  const get = await fixture(t, personnel);
  const read = { permissions: ['personnel.read'] };
  const send = (path, body, method = 'POST', claims = { permissions: ['personnel.write'] }) =>
    get(path, claims, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const person = {
    firstName: 'Jane',
    lastName: 'Smith',
    serviceNumber: 'sn1',
    employeeNumber: 'emp1',
  };
  assert.equal((await send('/personnel', person, 'POST', read)).status, 403);
  assert.equal((await get('/personnel')).status, 403);
  const { id } = await (await send('/personnel', person)).json();
  assert.equal((await send('/personnel', person)).status, 409);
  assert.equal(
    (await send('/personnel', { ...person, serviceNumber: 'SN1', employeeNumber: 'emp2' })).status,
    409,
  );
  assert.equal((await send('/personnel/' + id, { serviceStatus: 'RETIRED' }, 'PUT')).status, 200);
  assert.equal(
    (await (await get('/personnel?search=smith&serviceStatus=RETIRED', read)).json()).meta.total,
    1,
  );
  const skill = { skill: 'Writing', level: 'ADVANCED' };
  assert.equal((await send('/skills', skill)).status, 400);
  assert.equal((await send('/skills', { ...skill, personnelId: id })).status, 201);
  assert.equal(
    (await (await get('/personnel/' + id + '/service-history', read)).json()).data.length,
    3,
  );
});
