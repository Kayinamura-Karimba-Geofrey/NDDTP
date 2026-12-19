import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { verify } from './integration-checks.mjs';
const secret = () => randomBytes(32).toString('hex');
const env = {
  ...process.env,
  PG_DEV_PASSWORD: secret(),
  JWT_ACCESS_SECRET: secret(),
  JWT_REFRESH_SECRET: secret(),
  INTERNAL_SERVICE_KEY: secret(),
  SEED_DEMO: 'true',
  DEV_GATEWAY_PORT: '0',
};
const project = 'nddtp-test-' + secret().slice(0, 10);
const compose = (...args) =>
  execFileSync('docker', ['compose', '-f', 'compose.yaml', '-p', project, ...args], {
    cwd: resolve(import.meta.dirname, '..'),
    env,
    encoding: 'utf8',
  });
try {
  compose('up', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '120');
  compose('exec', '-T', 'auth', 'npm', 'run', 'seed', '-w', '@nddtp/auth-service');
  await verify('http://' + compose('port', 'gateway', '3000').trim());
  if (process.argv.includes('--browser')) {
    const { verifyBrowser } = await import('../../NDDP-FRONTEND/scripts/browser-test.mjs');
    await verifyBrowser('http://' + compose('port', 'gateway', '3000').trim());
  }
} catch (error) {
  console.error(
    compose('logs', '--tail', '25', 'auth')
      .replaceAll(env.PG_DEV_PASSWORD, '[hidden]')
      .slice(-1700),
  );
  throw new Error(error.message.split('\n')[0]);
} finally {
  compose('down', '--volumes', '--timeout', '5');
}
