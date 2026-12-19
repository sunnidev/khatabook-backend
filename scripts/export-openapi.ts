import { temporaryKeys } from '../tests/helpers/keys.ts';
import { writeFile } from 'node:fs/promises';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config/env.ts';
const keys = temporaryKeys();
const app = buildApp(
  loadConfig({
    ...keys.env,
    PLATFORM_ENABLED: 'true',
    IDENTITY_DATABASE_URL:
      'postgresql://kf_identity:' + crypto.randomUUID() + '@127.0.0.1:1/offline',
    PLATFORM_DATABASE_URL:
      'postgresql://kf_platform:' + crypto.randomUUID() + '@127.0.0.1:1/offline',
    PLATFORM_SIGNING_KEY:
      crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''),
    PLATFORM_FACTOR_KEY:
      crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''),
    PLATFORM_STATE_KEY:
      crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''),
    NODE_ENV: 'test',
    SWAGGER_ENABLED: 'true',
    DATABASE_URL: 'postgresql://kf_application:' + crypto.randomUUID() + '@127.0.0.1:1/offline',
    REDIS_URL: 'redis://127.0.0.1',
    LOG_LEVEL: 'silent',
  }),
);
try {
  await app.ready();
  await writeFile(
    new URL('../docs/openapi.json', import.meta.url),
    JSON.stringify(app.swagger(), null, 2) + '\n',
  );
} finally {
  keys.close();
  await app.close();
}
