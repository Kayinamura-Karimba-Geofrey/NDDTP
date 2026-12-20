import { readFileSync } from 'node:fs';

// The single list of services this repository runs. See services/manifest.json.
const manifest = JSON.parse(
  readFileSync(new URL('../services/manifest.json', import.meta.url), 'utf8'),
);
export const services = manifest.services.map((service) => ({
  ...service,
  internal: !!(service.internal || service.delivery),
  delivery: !!service.delivery,
  handwritten: !!service.handwritten,
  entry:
    service.name === 'auth'
      ? 'services/auth-service/dist/main.js'
      : 'services/platform/dist/' + service.name + '.js',
}));
export const names = services.map((service) => service.name);
export const service = (name) => services.find((s) => s.name === name);
