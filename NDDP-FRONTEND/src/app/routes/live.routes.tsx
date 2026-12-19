import { lazy } from 'react';
import { Navigate, type RouteObject } from 'react-router-dom';
import { ENABLE_MOCK_API } from '@/constants/app';
import type { Domain } from '@/modules/live/catalog';
import { wrapRoute } from './wrap-route';
const LivePage = lazy(() => import('@/modules/live/LivePage'));
const aliases: Record<string, string> = {
  'notifications/center': 'notifications/my',
  'notifications/inbox': 'notifications/my',
  'audit/log-explorer': 'audit/logs',
  'users/status': 'users/list',
  'personnel/departments': 'users/departments',
  'notifications/history': 'notifications/delivery',
  'auth/devices': 'auth/sessions',
};
export function serviceRoutes(routes: RouteObject[], service?: Domain): RouteObject[] {
  if (ENABLE_MOCK_API) return routes;
  return routes.map((route) => {
    const path = route.path;
    if (!path) return route;
    if (aliases[path]) return { ...route, element: <Navigate replace to={'/' + aliases[path]} /> };
    if (
      [
        'users',
        'personnel',
        'notifications',
        'audit',
        'audit-logs',
        'audit-logs/*',
        'notifications/preferences',
        'users/preferences',
        'tactical-map',
      ].includes(path) ||
      path.startsWith('auth/')
    )
      return route;
    return { ...route, element: wrapRoute(<LivePage key={path} path={path} service={service} />) };
  });
}
