import { serializerCompiler } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { problemSchema } from '../../src/shared/problems.ts';
import { installShutdown } from '../../src/shared/shutdown.ts';
import { config, fixtures } from '../helpers/fixture.ts';
let app: ReturnType<typeof buildApp>;
afterEach(async () => {
  await app?.close();
});

it('registers the operational API without a listener', async () => {
  const f = fixtures();
  app = buildApp(config(), f);
  await app.ready();
  expect(app.server.listening).toBe(false);
  expect(app.hasPlugin('database')).toBe(true);
  expect(app.hasPlugin('redis')).toBe(true);
  expect((await app.inject('/health/live')).json<unknown>()).toEqual({ status: 'live' });
  expect(f.database.ready).not.toHaveBeenCalled();
  expect((await app.inject('/api/v1')).json<unknown>()).toEqual({
    name: 'KhataFlow',
    version: 'v1',
  });
  const ready = await app.inject('/health/ready');
  expect(ready.statusCode).toBe(200);
  expect(ready.json<unknown>()).toEqual({ status: 'ready' });
});
it.each(['database', 'cache'] as const)('hides %s failure while live', async (key) => {
  const f = fixtures();
  f[key].ready = vi.fn().mockRejectedValue(Error('canary SQL token'));
  app = buildApp(config(), f);
  const result = await app.inject('/health/ready');
  expect(result.statusCode).toBe(503);
  expect(result.body).not.toContain('canary');
  expect((await app.inject('/health/live')).statusCode).toBe(200);
});
it('bounds stalled checks and coalesces concurrent probes', async () => {
  const f = fixtures();
  f.cache.ready = vi.fn(() => new Promise<boolean>(() => {}));
  app = buildApp(config({ PROBE_TIMEOUT_MS: '40' }), f);
  await app.ready();
  const start = Date.now();
  const responses = await Promise.all([app.inject('/health/ready'), app.inject('/health/ready')]);
  expect(responses.map((r) => r.statusCode)).toEqual([503, 503]);
  expect(Date.now() - start).toBeLessThan(1500);
  expect(f.cache.ready).toHaveBeenCalledTimes(1);
});
it.each([
  ['/api/v1/tenants', 404],
  ['/api/v1?extra=canary', 400],
  ['/health/live?test=canary', 400],
  ['/broken', 500],
] as const)('returns a safe problem for %s', async (url, status) => {
  app = buildApp(config(), fixtures());
  app.get('/broken', () => {
    throw Error('canary');
  });
  const r = await app.inject(url);
  expect(r.statusCode).toBe(status);
  expect(r.headers['content-type']).toContain('application/problem+json');
  const body = problemSchema.parse(r.json<unknown>());
  expect(body.requestId).toBe(r.headers['x-request-id']);
  expect(body.status).toBe(status);
  expect(r.body).not.toContain('canary');
});
it('logs only safe request context and strips synthetic secrets', async () => {
  let logs = '';
  app = buildApp(config({ LOG_LEVEL: 'info' }), fixtures(), {
    write: (line) => {
      logs += line;
    },
  });
  const secret = 'canary-secret';
  app.get('/fault', () => {
    throw new Error(secret);
  });
  app.log.info(
    {
      password: secret,
      refreshToken: secret,
      accessToken: secret,
      headers: { authorization: secret },
      DATABASE_URL: secret,
      REDIS_URL: secret,
      body: { money: secret },
      nested: { cookie: secret },
    },
    'safe',
  );
  for (const id of ['trace_A-123', 'bad value', 'x'.repeat(65)]) {
    const r = await app.inject({
      url: '/fault?key=' + secret,
      headers: {
        authorization: secret,
        cookie: secret,
        'x-request-id': secret,
        'x-correlation-id': id,
      },
    });
    expect(r.headers['x-correlation-id']).toBe(
      id === 'trace_A-123' ? id : r.headers['x-request-id'],
    );
    expect(logs).toContain(r.headers['x-request-id']);
  }
  expect(logs).not.toContain(secret);
  expect(logs).toContain('Request failed');
  expect(logs).toContain('durationMs');
  expect(logs).toContain('"route":"/fault"');
  expect(logs).toContain('"status":500');
  expect(logs).toContain('"method":"GET"');
});
it('serves the three actual operations and problem schemas in development', async () => {
  app = buildApp(config({ NODE_ENV: 'development' }), fixtures());
  const ui = await app.inject('/docs/');
  expect(ui.statusCode).toBe(200);
  expect(ui.body).toContain('swagger');
  const r = await app.inject('/docs/json');
  expect(r.statusCode).toBe(200);
  const spec = r.json<{ paths: Record<string, unknown> }>();
  expect(Object.keys(spec.paths).sort()).toEqual(['/api/v1', '/health/live', '/health/ready']);
  expect(spec.paths['/health/ready']).toHaveProperty([
    'get',
    'responses',
    '503',
    'content',
    'application/problem+json',
    'schema',
    'properties',
    'requestId',
  ]);
});
it('removes documentation endpoints in production', async () => {
  app = buildApp(config({ NODE_ENV: 'production', SWAGGER_ENABLED: 'true' }), fixtures());
  for (const path of ['/docs', '/docs/', '/docs/json', '/docs/yaml'])
    expect((await app.inject(path)).statusCode).toBe(404);
});
it('drains a real listener on repeated shutdown and closes plugins once', async () => {
  const f = fixtures();
  app = buildApp(config(), f);
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  app.get('/slow', async () => {
    started.resolve();
    await finish.promise;
    return { ok: true };
  });
  const url = await app.listen({ port: 0, host: '127.0.0.1' });
  const stop = installShutdown(app, 3000);
  const response = fetch(url + '/slow');
  await started.promise;
  const shutdown = stop();
  expect(stop()).toBe(shutdown);
  finish.resolve();
  expect((await response).status).toBe(200);
  await shutdown;
  expect(app.server.listening).toBe(false);
  expect(f.cache.close).toHaveBeenCalledTimes(1);
  expect(f.database.close).toHaveBeenCalledTimes(1);
});

it('rejects an invalid response in an isolated route without disclosing its payload', async () => {
  app = buildApp(config(), fixtures());
  app.register((scope, _opts, done) => {
    scope.setSerializerCompiler(serializerCompiler);
    scope.get(
      '/bad-output',
      { schema: { response: { 200: z.strictObject({ valid: z.boolean() }) } } },
      () => ({ internal: 'private-canary' }),
    );
    done();
  });
  const r = await app.inject('/bad-output');
  expect(r.statusCode).toBe(500);
  expect(r.body).not.toContain('private-canary');
  expect(problemSchema.parse(r.json<unknown>()).status).toBe(500);
});
