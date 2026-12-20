// Regenerates the per-service parts of the Compose stack, the database setup script, the Render
// Blueprint and the platform start scripts from services/manifest.json.
// Run `npm run services:sync` after editing the manifest. `--check` only reports drift (for CI).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { services } from './services.mjs';

const root = new URL('../', import.meta.url);
const registry = JSON.parse(readFileSync(new URL('../shared/service-registry.json', root), 'utf8'));
const check = process.argv.includes('--check');
const problems = [];
for (const s of services) {
  if (!registry[s.name]) problems.push(s.name + ' is missing from shared/service-registry.json');
  for (const peer of s.calls)
    if (!services.some((t) => t.name === peer && t.internal))
      problems.push(s.name + ' calls ' + peer + ', which is not an internal service');
  if (s.name !== 'auth' && !existsSync(new URL('services/platform/src/' + s.name + '.ts', root)))
    problems.push('services/platform/src/' + s.name + '.ts does not exist');
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
const port = (name) => registry[name].port;
const generated = services.filter((s) => !s.handwritten);
const lines = (items, render) => items.flatMap(render);

function compose(s) {
  return [
    `  ${s.name}:`,
    '    <<: *node',
    `    command: ["node","${s.entry}"]`,
    '    environment:',
    '      <<: *env',
    `      PORT: "${port(s.name)}"`,
    `      DATABASE_URL: postgresql://postgres:\${PG_DEV_PASSWORD}@postgres:5432/nddtp_${s.name}`,
    ...(s.internal ? ['      INTERNAL_SERVICE_KEY: ${INTERNAL_SERVICE_KEY}'] : []),
    ...(s.delivery
      ? ['authorization', 'audit', 'notification'].map(
          (peer) => `      ${peer.toUpperCase()}_SERVICE_URL: http://${peer}:${port(peer)}/api/v1`,
        )
      : []),
    ...s.calls.map(
      (peer) => `      ${peer.toUpperCase()}_SERVICE_URL: http://${peer}:${port(peer)}/api/v1`,
    ),
  ];
}
const hostport = (key, name, indent = '  ') => [
  `${indent}- key: ${key}`,
  `${indent}  fromService:`,
  `${indent}    type: pserv`,
  `${indent}    name: nddtp-production-${name}`,
  `${indent}    property: hostport`,
];
function render(s) {
  return [
    '- type: pserv',
    `  name: nddtp-production-${s.name}`,
    '  runtime: docker',
    '  plan: starter',
    '  region: oregon',
    "  autoDeployTrigger: 'off'",
    '  dockerfilePath: ./NDDP-BACKEND/Dockerfile.services',
    '  dockerContext: ./NDDP-BACKEND',
    '  envVars:',
    '  - key: NODE_ENV',
    '    value: production',
    '  - key: SERVICE_NAME',
    `    value: ${s.name}`,
    '  - key: PORT',
    `    value: '${port(s.name)}'`,
    '  - key: DATABASE_URL',
    '    sync: false',
    '  - fromGroup: nddtp-production-tokens',
    ...hostport('AUTH_HOSTPORT', 'auth'),
    ...(s.internal ? ['  - fromGroup: nddtp-production-internal'] : []),
    ...(s.delivery
      ? ['authorization', 'audit', 'notification'].flatMap((peer) =>
          hostport(peer.toUpperCase() + '_HOSTPORT', peer),
        )
      : []),
    ...s.calls.flatMap((peer) => hostport(peer.toUpperCase() + '_HOSTPORT', peer)),
  ];
}
const regions = {
  'compose.yaml': {
    services: lines(generated, compose),
    'gateway-depends': services.map((s) => `      ${s.name}: {condition: service_healthy}`),
    'gateway-urls': services.map(
      (s) => `      SERVICE_URL_${s.name.toUpperCase()}: http://${s.name}:${port(s.name)}`,
    ),
  },
  '../render.production.yaml': {
    services: lines(generated, render),
    'gateway-urls': lines(services, (s) => hostport('SERVICE_URL_' + s.name.toUpperCase(), s.name)),
  },
};
function fill(text, file, blocks) {
  for (const [id, body] of Object.entries(blocks)) {
    const pattern = new RegExp(
      `(^[ \\t]*# BEGIN GENERATED ${id}[^\\n]*\\n)[\\s\\S]*?(^[ \\t]*# END GENERATED ${id}$)`,
      'm',
    );
    if (!pattern.test(text)) throw Error(file + ' is missing the ' + id + ' markers');
    text = text.replace(pattern, (_, begin, end) => begin + body.join('\n') + '\n' + end);
  }
  return text;
}
const outputs = {};
for (const [file, blocks] of Object.entries(regions)) {
  const current = readFileSync(new URL(file, root), 'utf8');
  outputs[file] = fill(current, file, blocks);
}
outputs['scripts/init-platform.sql'] = services
  .map((s) => `CREATE DATABASE nddtp_${s.name};\n`)
  .join('');
const pkgFile = 'services/platform/package.json';
const pkg = JSON.parse(readFileSync(new URL(pkgFile, root), 'utf8'));
for (const s of services)
  if (s.name !== 'auth') pkg.scripts[s.name] = 'node dist/' + s.name + '.js';
outputs[pkgFile] = JSON.stringify(pkg, null, 2) + '\n';

const stale = [];
for (const [file, text] of Object.entries(outputs)) {
  const url = new URL(file, root);
  if (readFileSync(url, 'utf8') === text) continue;
  stale.push(file);
  if (!check) writeFileSync(url, text);
}
if (check && stale.length) {
  console.error('Out of date with services/manifest.json: ' + stale.join(', '));
  console.error('Run npm run services:sync in NDDP-BACKEND.');
  process.exit(1);
}
console.log(stale.length ? 'Updated ' + stale.join(', ') : 'Service files are in sync');
