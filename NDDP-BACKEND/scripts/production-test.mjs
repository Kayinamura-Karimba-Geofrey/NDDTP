import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { services as manifest } from './services.mjs';

const registry = JSON.parse(
  readFileSync(new URL('../../shared/service-registry.json', import.meta.url), 'utf8'),
);

// Reuse the temporary, already seeded database volume. No seed files enter either release image.
export function releaseOverride(folder) {
  const cert = join(folder, 'server.crt');
  const key = join(folder, 'server.key');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=postgres',
      '-addext',
      'subjectAltName=DNS:postgres',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'pipe' },
  );
  const services = {
    postgres: {
      volumes: [cert + ':/tls/server.crt:ro', key + ':/tls/server.key:ro'],
      entrypoint: [
        'sh',
        '-ec',
        'cp /tls/server.key /tmp/server.key && chown postgres /tmp/server.key && chmod 600 /tmp/server.key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tls/server.crt -c ssl_key_file=/tmp/server.key',
      ],
    },
    gateway: { image: 'nddtp-web:verify', command: ['node', 'dist/index.js'] },
  };
  for (const { name: service, delivery, calls } of manifest) {
    services[service] = {
      image: 'nddtp-services:verify',
      command: ['node', 'scripts/start-private.mjs'],
      volumes: [cert + ':/tls/server.crt:ro'],
      environment: {
        NODE_ENV: 'production',
        SEED_DEMO: 'false',
        SERVICE_NAME: service,
        NODE_EXTRA_CA_CERTS: '/tls/server.crt',
        ...Object.fromEntries(
          calls.map((peer) => [peer.toUpperCase() + '_HOSTPORT', peer + ':' + registry[peer].port]),
        ),
        ...(delivery
          ? {
              AUTHORIZATION_HOSTPORT: 'authorization:3002',
              NOTIFICATION_HOSTPORT: 'notification:3004',
              AUDIT_HOSTPORT: 'audit:3005',
            }
          : {}),
        ...(service === 'auth'
          ? {
              REDIS_URL: 'redis://redis:6379',
              AUTHORIZATION_HOSTPORT: 'authorization:3002',
              AUDIT_HOSTPORT: 'audit:3005',
            }
          : { AUTH_HOSTPORT: 'auth:3001' }),
      },
    };
  }
  const override = join(folder, 'production.json');
  writeFileSync(override, JSON.stringify({ services }));
  return override;
}
export async function verifyWeb(url) {
  const deep = await fetch(url + '/personnel/directory', { headers: { accept: 'text/html' } });
  assert.equal(deep.status, 200);
  assert.match(await deep.text(), /id="root"/);
  const missing = await fetch(url + '/api/unavailable', { headers: { accept: 'text/html' } });
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get('content-type'), /application\/json/);
  console.log('Passed SPA deep link and JSON API fallback');
}
