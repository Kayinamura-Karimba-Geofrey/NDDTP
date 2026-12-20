import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function required(env, key) {
  const value = env[key];
  if (!value) throw Error('Missing ' + key);
  return value;
}
function privateBase(address) {
  if (!/^[a-z0-9.-]+:\d+$/i.test(address)) throw Error('Expected an internal hostname and port');
  return 'http://' + address + '/api/v1';
}
export function configure(env) {
  const service = required(env, 'SERVICE_NAME');
  if (
    ![
      'auth',
      'user',
      'authorization',
      'notification',
      'audit',
      'personnel',
      'leave',
      'calendar',
      'training',
      'performance',
    ].includes(service)
  )
    throw Error('Unknown service');
  if (env.NODE_ENV !== 'production' || env.SEED_DEMO === 'true')
    throw Error('Production environment required');
  const url = new URL(required(env, 'DATABASE_URL'));
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !url.username ||
    !url.password ||
    url.pathname.length < 2
  )
    throw Error('Expected a PostgreSQL URL with credentials and database');
  // Set TLS explicitly for both TypeORM and the underlying pg driver.
  url.searchParams.set('sslmode', 'verify-full');
  env.DATABASE_URL = url.href;
  env.DB_SSL_REJECT_UNAUTHORIZED = 'true';
  if (required(env, 'JWT_ACCESS_SECRET').length < 32) throw Error('Short JWT secret');
  if (
    ['audit', 'notification', 'leave', 'training', 'performance', 'auth', 'authorization'].includes(service) &&
    required(env, 'INTERNAL_SERVICE_KEY').length < 32
  )
    throw Error('Short internal service secret');
  if (service === 'auth') {
    env.APP_PORT = required(env, 'PORT');
    env.DB_RUN_MIGRATIONS = 'true';
    env.AUTHORIZATION_SERVICE_URL = privateBase(required(env, 'AUTHORIZATION_HOSTPORT'));
    env.AUDIT_SERVICE_URL = privateBase(required(env, 'AUDIT_HOSTPORT'));
    const redis = new URL(required(env, 'REDIS_URL'));
    if (redis.protocol !== 'redis:') throw Error('Expected Render internal Redis URL');
    env.REDIS_HOST = redis.hostname;
    env.REDIS_PORT = redis.port || '6379';
    if (redis.password) env.REDIS_PASSWORD = decodeURIComponent(redis.password);
    if (redis.username) env.REDIS_USERNAME = decodeURIComponent(redis.username);
    return 'services/auth-service/dist/main.js';
  }
  if (['leave', 'training', 'performance'].includes(service)) {
    env.AUTHORIZATION_SERVICE_URL = privateBase(required(env, 'AUTHORIZATION_HOSTPORT'));
    env.NOTIFICATION_SERVICE_URL = privateBase(required(env, 'NOTIFICATION_HOSTPORT'));
    env.AUDIT_SERVICE_URL = privateBase(required(env, 'AUDIT_HOSTPORT'));
  }
  env.AUTH_SERVICE_URL = privateBase(required(env, 'AUTH_HOSTPORT'));
  return 'services/platform/dist/' + service + '.js';
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const child = spawn(process.execPath, [configure(process.env)], { stdio: 'inherit' });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => child.kill(signal));
  child.on('exit', (code) => {
    process.exitCode = code ?? 1;
  });
}
