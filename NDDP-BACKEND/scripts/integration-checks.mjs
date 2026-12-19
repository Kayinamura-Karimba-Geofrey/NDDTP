import assert from 'node:assert/strict';
import { DEMO_USERS, DEMO_PASSWORD, DEMO_MFA_OTP } from '../shared-seeds/demo-users.ts';
export async function verify(url) {
  async function call(path, token, body, status = 200) {
    const response = await fetch(url + '/api/svc/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, status, path + ' returned ' + response.status);
    const result = await response.json();
    return result.success ? result.data : result;
  }
  const login = (user, status = 200) =>
    call(
      'auth/auth/login',
      null,
      {
        email: user.email,
        password: DEMO_PASSWORD,
        deviceName: 'integration',
        deviceId: crypto.randomUUID(),
      },
      status,
    );
  const admin = await login(DEMO_USERS[0]);
  const token = admin.accessToken;
  assert.ok(token);
  const profile = await call('user/users/me', token);
  assert.equal(profile.id, DEMO_USERS[0].id);
  const permissions = await call('authorization/authorization/me/permissions', token);
  assert.ok(permissions.roles.includes('SUPER_ADMIN'));
  assert.ok((await call('personnel/personnel', token)).meta.total > 0);
  assert.ok(
    (await call('audit/audit-logs', token)).data.some(
      (r) => r.userId === profile.id && r.action === 'auth.user.login.success',
    ),
  );
  console.log('Passed login, profile, roles, personnel and audit');
  const employee = DEMO_USERS.find((u) => u.roleCode === 'EMPLOYEE');
  const limited = await login(employee);
  const registration = {
    userId: crypto.randomUUID(),
    email: 'example@example.test',
    password: DEMO_PASSWORD,
  };
  await call('auth/auth/register', null, registration, 401);
  await call('auth/auth/register', limited.accessToken, registration, 403);
  await call('auth/auth/register', token, { ...registration, email: 'invalid' }, 400);
  await call('auth/auth/register', token, { ...registration, password: 'weak' }, 400);
  await call('personnel/personnel', limited.accessToken, undefined, 403);
  await call(
    'notification/broadcasts',
    token,
    { title: 'Integration notice', recipientIds: [employee.id] },
    201,
  );
  assert.equal(
    (await call('notification/notifications/inbox', limited.accessToken)).data[0].title,
    'Integration notice',
  );
  assert.equal((await call('notification/notifications/inbox', token)).meta.total, 0);
  console.log('Passed role enforcement and inbox isolation');
  const challenge = await login(
    DEMO_USERS.find((u) => u.mfaEnabled),
    401,
  );
  assert.equal(challenge.error, 'MfaRequired');
  const verified = await call('auth/auth/mfa/verify', null, {
    mfaToken: challenge.mfaToken,
    code: DEMO_MFA_OTP,
  });
  assert.ok(verified.accessToken);
  await call(
    'auth/auth/mfa/verify',
    null,
    { mfaToken: challenge.mfaToken, code: DEMO_MFA_OTP },
    401,
  );
  const rotations = await Promise.all(
    [1, 2].map(async () => {
      const response = await fetch(url + '/api/svc/auth/auth/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken: admin.refreshToken }),
        signal: AbortSignal.timeout(10000),
      });
      return { status: response.status, result: await response.json() };
    }),
  );
  assert.deepEqual(rotations.map((r) => r.status).sort(), [200, 401]);
  const refreshed = rotations.find((r) => r.status === 200).result.data;
  await call('user/users/me', refreshed.accessToken);

  assert.ok(refreshed.refreshToken && refreshed.refreshToken !== admin.refreshToken);
  await call('auth/auth/logout', refreshed.accessToken, { refreshToken: refreshed.refreshToken });
  await call('auth/auth/refresh', null, { refreshToken: refreshed.refreshToken }, 401);
  for (const path of [
    'auth/auth/session-status',
    'user/users/me',
    'authorization/authorization/me/permissions',
    'audit/audit-logs',
    'notification/notifications/inbox',
    'personnel/personnel',
  ]) {
    await call(path, refreshed.accessToken, undefined, 401);
  }
  console.log(
    'Passed registration controls, MFA, single-use refresh and revocation on all services',
  );
}
