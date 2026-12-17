import { expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.ts';
import { config, sample } from '../helpers/fixture.ts';
it('parses settings and permits Swagger only outside production', () => {
  expect(config().PORT).toBe(3000);
  expect(config({ NODE_ENV: 'development' }).SWAGGER_ENABLED).toBe(true);
  expect(config({ SWAGGER_ENABLED: 'false' }).SWAGGER_ENABLED).toBe(false);
  expect(config({ NODE_ENV: 'production', SWAGGER_ENABLED: 'true' }).SWAGGER_ENABLED).toBe(false);
});
it.each([
  { PORT: '0' },
  { PORT: '65536' },
  { PORT: '12.xx' },
  { SWAGGER_ENABLED: 'yes' },
  { DATABASE_URL: undefined },
  { REDIS_URL: undefined },
  { REDIS_URL: 'http://test' },
  { DATABASE_URL: sample.DATABASE_URL.replace('kf_application', 'postgres') },
  { DATABASE_URL: sample.DATABASE_URL + '?options=unsafe' },
  { DB_POOL_MAX: '0' },
  { DB_QUERY_MS: '-1' },
])('rejects malformed configuration %#', (entry) => {
  expect(() => config(entry)).toThrow('Invalid configuration fields');
});
it('does not put supplied credentials in errors', () => {
  expect(() => loadConfig({ DATABASE_URL: 'secret-canary' })).toThrow(
    /^Invalid configuration fields: DATABASE_URL, REDIS_URL$/,
  );
});
