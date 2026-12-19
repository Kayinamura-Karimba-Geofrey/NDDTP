import test from 'node:test';
import assert from 'node:assert/strict';
import { audit } from './audit.js';
import { fixture } from './test-helper.js';
test('audit ingestion is restricted, idempotent and excludes arbitrary payloads', async (t) => {
  const key = 'x'.repeat(40);
  const get = await fixture(t, (...a) => audit(...a, key));
  const submit = (k) =>
    get(
      '/internal/events',
      {},
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-internal-service-key': k },
        body: JSON.stringify({
          eventId: '1',
          source: 'auth',
          eventType: 'auth.user.login.failed',
          data: { password: 'sensitive' },
        }),
      },
    );
  assert.equal((await submit('wrong')).status, 403);
  assert.equal((await submit(key)).status, 201);
  assert.equal((await submit(key)).status, 200);
  assert.equal((await get('/audit-logs')).status, 403);
  for (const path of ['/audit-logs', '/security-events']) {
    const result = await (await get(path, { permissions: ['audit.read'] })).json();
    assert.equal(result.meta.total, 1);
    assert.equal(result.data[0].result, 'FAILURE');
    assert.ok(!JSON.stringify(result).includes('sensitive'));
  }
});
