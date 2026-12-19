import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const keys = ['PG_DEV_PASSWORD', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'INTERNAL_SERVICE_KEY'];
const lines = keys.map((key) => key + '=' + randomBytes(32).toString('hex'));
writeFileSync(new URL('../.env.compose', import.meta.url), lines.join('\n') + '\n', {
  flag: 'wx',
  mode: 0o600,
});
