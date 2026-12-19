import test from 'node:test';
import assert from 'node:assert/strict';
import { notifications } from './dist/notification.js';
import { fixture } from './test-helper.js';
test('inbox isolation, opt-out, duplicate recipients and read receipts', async (t) => {
  const get = await fixture(t, notifications, 'testing'.repeat(6));
  const post = (path, sub, body, permissions = []) =>
    get(
      path,
      { sub, permissions },
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
  const message = { title: 'Update', recipientIds: ['a', 'b', 'b'] };
  assert.equal((await post('/broadcasts', 'a', message)).status, 403);
  await post('/preferences', 'a', { inAppEnabled: false });
  const result = await post('/broadcasts', 'manager', message, ['notification.manage']);
  assert.equal((await result.json()).recipients, 1);
  const inbox = async (sub) => (await get('/notifications/inbox', { sub })).json();
  assert.equal((await inbox('a')).meta.total, 0);
  assert.equal(
    (await (await get('/notifications/inbox?page=2&limit=1', { sub: 'b' })).json()).unreadCount,
    1,
  );
  const path = '/notifications/' + (await inbox('b')).data[0].id + '/read';
  assert.equal((await post(path, 'a', {})).status, 404);
  assert.equal((await post(path, 'b', {})).status, 204);
  assert.equal((await inbox('b')).unreadCount, 0);
  assert.equal((await inbox('b')).data[0].isRead, 1);
});
