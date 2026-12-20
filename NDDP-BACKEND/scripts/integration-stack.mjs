import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { verify } from './integration-checks.mjs';
import { names, service, services } from './services.mjs';

const root = resolve(import.meta.dirname, '..');
const cwd = mkdtempSync(resolve(tmpdir(), 'nddtp-test-'));
const containers = [],
  children = [];
const secret = () => randomBytes(32).toString('hex');
const env = {
  PATH: process.env.PATH,
  NODE_ENV: 'development',
  HOST: '127.0.0.1',
  APP_HOST: '127.0.0.1',
  GATEWAY_HOST: '127.0.0.1',
  JWT_ACCESS_SECRET: secret(),
  JWT_REFRESH_SECRET: secret(),
  INTERNAL_SERVICE_KEY: secret(),
  SEED_DEMO: 'true',
  DB_RUN_MIGRATIONS: 'true',
  REDIS_HOST: '127.0.0.1',
  RABBITMQ_URL: 'amqp://127.0.0.1:1',
  // Every simulated user shares 127.0.0.1, so the per-address production limit is too low here.
  RATE_LIMIT_MAX: '3000',
};
function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 90000 }).trim();
}
function container(image, port, ...options) {
  const id = docker('run', '--rm', '-d', '-p', '127.0.0.1::' + port, ...options, image);
  containers.push(id);
  return { id, port: docker('port', id, String(port)).split(':').at(-1) };
}
async function port() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const n = server.address().port;
  await new Promise((done) => server.close(done));
  return String(n);
}
function launch(file, vars) {
  const child = spawn(process.execPath, [resolve(root, file)], {
    cwd,
    env: { ...env, ...vars },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let logs = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (data) => (logs = (logs + data).slice(-2500)));
  return async (url) => {
    for (let i = 0; i < 180; i++) {
      if (child.exitCode !== null) break;
      try {
        if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return;
      } catch {}
      await delay(250);
    }
    throw Error(file + ' failed to start: ' + logs.replaceAll(env.JWT_ACCESS_SECRET, '[redacted]'));
  };
}
function cleanup() {
  for (const child of children) if (child.exitCode === null) child.kill();
  for (const id of containers.reverse())
    try {
      docker('rm', '-f', id);
    } catch {
      process.exitCode = 1;
    }
  rmSync(cwd, { recursive: true, force: true });
}
process.once('SIGINT', () => {
  cleanup();
  process.exit(130);
});
process.once('SIGTERM', () => {
  cleanup();
  process.exit(143);
});
try {
  const password = secret();
  const pg = container('postgres:16-alpine', 5432, '-e', 'POSTGRES_PASSWORD=' + password);
  env.REDIS_PORT = container('redis:7-alpine', 6379).port;
  for (let i = 0; i < 60; i++) {
    try {
      docker('exec', pg.id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres');
      break;
    } catch {
      await delay(250);
    }
  }
  for (const name of names) {
    docker('exec', pg.id, 'createdb', '-U', 'postgres', 'test_' + name);
    env['SERVICE_URL_' + name.toUpperCase()] = 'http://127.0.0.1:' + (await port());
  }
  env.NOTIFICATION_SERVICE_URL = env.SERVICE_URL_NOTIFICATION + '/api/v1';
  env.AUTH_SERVICE_URL = env.SERVICE_URL_AUTH + '/api/v1';
  env.AUDIT_SERVICE_URL = env.SERVICE_URL_AUDIT + '/api/v1';
  env.AUTHORIZATION_SERVICE_URL = env.SERVICE_URL_AUTHORIZATION + '/api/v1';
  for (const { calls } of services)
    for (const peer of calls)
      env[peer.toUpperCase() + '_SERVICE_URL'] =
        env['SERVICE_URL_' + peer.toUpperCase()] + '/api/v1';
  const db = (name) =>
    'postgresql://postgres:' + password + '@127.0.0.1:' + pg.port + '/test_' + name;
  await Promise.all(
    names.map((name) => {
      const url = env['SERVICE_URL_' + name.toUpperCase()];
      const vars = { DATABASE_URL: db(name), PORT: new URL(url).port, APP_PORT: new URL(url).port };
      return launch(service(name).entry, vars)(url + '/api/v1/health/live');
    }),
  );
  const auth = resolve(root, 'services/auth-service');
  execFileSync(
    process.execPath,
    [
      createRequire(resolve(auth, 'package.json')).resolve('ts-node/dist/bin.js'),
      '--transpile-only',
      '--project',
      resolve(auth, 'tsconfig.json'),
      resolve(auth, 'src/database/seeds/run-seed.ts'),
    ],
    { cwd, env: { ...env, DATABASE_URL: db('auth') } },
  );
  const gateway = await port();
  const url = 'http://127.0.0.1:' + gateway;
  await launch('api-gateway/dist/index.js', { GATEWAY_PORT: gateway })(url + '/health');
  await verify(url);
  if (process.argv.includes('--browser')) {
    const { verifyBrowser } = await import('../../NDDP-FRONTEND/scripts/browser-test.mjs');
    await verifyBrowser(url);
  }
} finally {
  cleanup();
}
