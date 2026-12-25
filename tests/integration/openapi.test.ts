import { createHash, randomBytes } from 'node:crypto';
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
    const platform = buildApp(
      config({
        ...keys.env,
        NODE_ENV: 'development',
        PLATFORM_ENABLED: 'true',
        PLATFORM_DATABASE_URL:
          'postgresql://kf_platform:' + randomBytes(24).toString('hex') + '@127.0.0.1:1/test',
        PLATFORM_SIGNING_KEY: randomBytes(32).toString('hex'),
        PLATFORM_STATE_KEY: randomBytes(32).toString('hex'),
        PLATFORM_FACTOR_KEY: randomBytes(32).toString('hex'),
      }),
      fixtures(),
    );
    try {
      const full = (await platform.inject('/docs/json')).json<typeof parsed>();
      expect(full).toEqual(JSON.parse(await readFile('docs/openapi.json', 'utf8')));
      expect(Object.values(full.paths).flatMap(Object.keys)).toHaveLength(108);
      const previous = structuredClone(full);
      const devices = '/api/v1/tenants/{tenantId}/sync/devices';
      const changes = '/api/v1/tenants/{tenantId}/sync/changes';
      expect(Object.keys(previous.paths[devices] ?? {})).toEqual(['post']);
      expect(Object.keys(previous.paths[changes] ?? {})).toEqual(['get']);
      delete previous.paths[devices];
      delete previous.paths[changes];
      expect(Object.values(previous.paths).flatMap(Object.keys)).toHaveLength(106);
      expect(
        createHash('sha256')
          .update(JSON.stringify(previous, null, 2) + '\n')
          .digest('hex'),
      ).toBe('05dde10fbf95360f20289c36b67dde497dd5c302ccd4aabffdb81d0e50d49eb9');
      const stripped = structuredClone(full) as typeof full & {
        components: { securitySchemes: Record<string, unknown> };
      };
      for (const path of Object.keys(stripped.paths))
        if (path.startsWith('/api/v1/platform/')) delete stripped.paths[path];
      delete stripped.components.securitySchemes.platformAccess;
      delete stripped.components.securitySchemes.platformRefresh;
      expect(parsed).toEqual(stripped);
    } finally {
      await platform.close();
    }
    let operationCount = 0;
    for (const methods of Object.values(parsed.paths)) {
      for (const method of Object.keys(methods)) {
        if (['get', 'post', 'put', 'patch', 'delete'].includes(method)) operationCount++;
      }
    }
    expect(operationCount).toBe(84);
    expect(operationCount - 2).toBe(82);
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
