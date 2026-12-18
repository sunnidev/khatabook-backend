import { temporaryKeys } from '../helpers/keys.ts';
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { config, fixtures } from '../helpers/fixture.ts';
it('serves the exported contract with quota and failure schemas and local UI assets', async () => {
  const keys = temporaryKeys();
  const app = buildApp(config({ ...keys.env, NODE_ENV: 'development' }), fixtures());
  try {
    const spec = await app.inject('/docs/json');
    const parsed = spec.json<{
      paths: Record<string, Record<string, { operationId?: string }>>;
    }>();
    expect(parsed).toEqual(JSON.parse(await readFile('docs/openapi.json', 'utf8')));
    let operationCount = 0;
    for (const methods of Object.values(parsed.paths)) {
      for (const method of Object.keys(methods)) {
        if (['get', 'post', 'put', 'patch', 'delete'].includes(method)) operationCount++;
      }
    }
    expect(operationCount).toBe(82);
    expect(spec.body).not.toMatch(/password_hash|passwordHash|refresh_verifiers/);
    const base = ['paths', '/api/v1', 'get', 'responses'];
    expect(spec.json<unknown>()).toHaveProperty(
      [...base, '429', 'headers', 'Retry-After', 'schema', 'minimum'],
      1,
    );
    for (const code of ['400', '403', '414', '429', '500', '503'])
      expect(spec.json<unknown>()).toHaveProperty([
        ...base,
        code,
        'content',
        'application/problem+json',
        'schema',
        'properties',
        'code',
      ]);
    expect(spec.body).not.toMatch(/redis:|postgresql:|DATABASE_URL|REDIS_URL/);
    expect((await app.inject('/docs/static/swagger-initializer.js')).statusCode).toBe(200);
  } finally {
    keys.close();
    await app.close();
  }
});
