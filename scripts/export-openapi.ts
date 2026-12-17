import { writeFile } from 'node:fs/promises';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config/env.ts';
const app = buildApp(
  loadConfig({
    NODE_ENV: 'test',
    SWAGGER_ENABLED: 'true',
    DATABASE_URL: 'postgresql://kf_application:' + crypto.randomUUID() + '@127.0.0.1/offline',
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
  await app.close();
}
