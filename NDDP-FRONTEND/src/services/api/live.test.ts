import { afterEach, expect, it, vi } from 'vitest';
import { store } from '@/store';
import { notificationApi } from '@/modules/notification/api/notification.api';
import { personnelApi } from '@/modules/personnel/api/personnel.api';
import { auditApi } from '@/modules/audit/api/audit.api';
import { authorizationApi } from '@/modules/authorization/api/authorization.api';
import { baseApi } from './base-api';
vi.mock('@/constants/app', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/constants/app')>()),
  ENABLE_MOCK_API: false,
}));
vi.mock('@/constants/services', () => ({ API_SERVICE_BASE: 'http://localhost/api/svc' }));
afterEach(() => {
  store.dispatch(baseApi.util.resetApiState());
  vi.unstubAllGlobals();
});
it('propagates live access errors without replacing them with demo records', async () => {
  const fetcher = vi.fn(async () => Response.json({ message: 'Forbidden' }, { status: 403 }));
  vi.stubGlobal('fetch', fetcher);
  const results = await Promise.all([
    store.dispatch(notificationApi.endpoints.getNotificationInbox.initiate()),
    store.dispatch(personnelApi.endpoints.getPersonnel.initiate({})),
    store.dispatch(auditApi.endpoints.getAuditLogs.initiate()),
    store.dispatch(authorizationApi.endpoints.getAssignments.initiate({})),
  ]);
  expect(fetcher).toHaveBeenCalledTimes(4);
  for (const result of results) {
    expect(result.error).toMatchObject({ status: 403 });
    expect(result.data).toBeUndefined();
  }
});

it('shares refresh across simultaneous live requests', async () => {
  const { TOKEN_KEYS } = await import('@/constants/app');
  sessionStorage.setItem(TOKEN_KEYS.ACCESS, 'old');
  sessionStorage.setItem(TOKEN_KEYS.REFRESH, 'once');
  let refreshes = 0;
  vi.stubGlobal('fetch', async (request: Request) => {
    if (request.url.endsWith('/auth/refresh')) {
      refreshes++;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return Response.json({ accessToken: 'fresh', refreshToken: 'replacement' });
    }
    if (request.headers.get('Authorization') !== 'Bearer fresh')
      return Response.json({}, { status: 401 });
    return Response.json([]);
  });
  try {
    const results = await Promise.all([
      store.dispatch(notificationApi.endpoints.getNotificationInbox.initiate()),
      store.dispatch(auditApi.endpoints.getAuditLogs.initiate()),
    ]);
    expect(refreshes).toBe(1);
    expect(results.map((result) => result.data)).toEqual([[], []]);
  } finally {
    sessionStorage.clear();
  }
});
