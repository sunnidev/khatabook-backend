import { connect } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { z } from 'zod';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { buildApp } from '../../src/app.ts';
import { ApplicationError, problemSchema } from '../../src/shared/problems.ts';
import { boundedText, idParams, listing } from '../../src/shared/validation.ts';
import { config, fixtures } from '../helpers/fixture.ts';
let app: ReturnType<typeof buildApp>;
afterEach(async () => {
  await app?.close();
});
it('enforces parser, target, strict body, path and query limits in a child scope', async () => {
  app = buildApp(config({ REQUEST_BODY_LIMIT_BYTES: '1024' }), fixtures());
  app.register((child, _opts, done) => {
    child.setValidatorCompiler(validatorCompiler);
    child.setSerializerCompiler(serializerCompiler);
    child.post(
      '/sample/:id',
      {
        schema: {
          body: z.strictObject({ text: boundedText(10) }),
          querystring: listing(['label']),
          params: idParams,
          response: { 200: z.strictObject({ ok: z.boolean() }) },
        },
      },
      () => ({ ok: true }),
    );
    done();
  });
  const target = '/sample/' + randomUUID();
  const json = 'application/json',
    good = JSON.stringify({ text: 'کتاب' });
  const send = (payload: string, url = target, type = json) =>
    app.inject({ url, payload, method: 'POST', headers: { 'content-type': type } });
  for (const [payload, url, type, status] of [
    [good, target, json, 200],
    ['{', target, json, 400],
    ['', target, json, 400],
    ['x'.repeat(1025), target, json, 413],
    [good, target, 'application/xml', 415],
    [good, '/sample/invalid', json, 400],
    [good, target + '?page=2&page=3', json, 400],
    [good, target + '?limit=-2', json, 400],
    ['{"text":"hello","tenantId":"private"}', target, json, 400],
    [good, target + '?' + Array(21).fill('a=1').join('&'), json, 400],
    [good, target + '?q=' + 'x'.repeat(2048), json, 414],
  ] as const) {
    const r = await send(payload, url, type);
    expect(r.statusCode, url).toBe(status);
    if (status !== 200) {
      expect(problemSchema.parse(r.json<unknown>()).requestId).toBe(r.headers['x-request-id']);
      expect(r.body).not.toContain('private');
    }
  }
});
it('verifies actual HTTP parser header overflow and request receipt deadline', async () => {
  app = buildApp(
    config({
      REQUEST_TIMEOUT_MS: '1000',
      CONNECTION_TIMEOUT_MS: '5000',
      KEEP_ALIVE_TIMEOUT_MS: '3000',
    }),
    fixtures(),
  );
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  expect(app.server.requestTimeout).toBe(1000);
  expect(app.server.headersTimeout).toBe(1000);
  expect(app.server.keepAliveTimeout).toBe(3000);
  expect(app.server.timeout).toBe(5000);
  const raw = (tail: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(Number(new URL(url).port), '127.0.0.1', () =>
        socket.write('GET /health/live HTTP/1.1\r\nHost: localhost\r\n' + tail),
      );
      let result = '';
      socket.setTimeout(6000, () => socket.destroy(Error('No HTTP deadline')));
      socket.on('data', (chunk: Buffer) => {
        result += chunk.toString();
      });
      socket.on('error', reject);
      socket.on('close', () => resolve(result));
    });
  expect(await raw('X-Test: ' + 'x'.repeat(17000) + '\r\n\r\n')).toContain('431');
  expect(await raw('X-Test: ')).toContain('408');
});
it('isolates concurrent contexts and strips secrets from problems and captured logs', async () => {
  let logs = '';
  app = buildApp(config({ LOG_LEVEL: 'info' }), fixtures(), {
    write: (line) => {
      logs += line;
    },
  });
  const secret = randomUUID();
  app.log.info(
    {
      passwordHash: secret,
      apiKey: secret,
      'set-cookie': secret,
      'x-api-key': secret,
      body: { money: secret },
      nested: { password: secret },
      databaseUrl: secret,
      redisUrl: secret,
      refreshToken: secret,
      accessToken: secret,
    },
    'redaction',
  );
  app.get('/context', async (req) => {
    await new Promise((resolve) => setImmediate(resolve));
    expect(Object.isFrozen(req.contextInfo)).toBe(true);
    return { id: req.contextInfo.requestId, ref: req.contextInfo.correlationId };
  });
  app.get('/opaque', () => {
    throw Object.assign(Error(secret), { statusCode: 429 });
  });
  const seen = new Set<string>();
  await Promise.all(
    Array.from({ length: 20 }, async (_, i) => {
      const ref = 'req_' + i;
      const r = await app.inject({
        url: '/context',
        headers: { 'x-correlation-id': ref, 'x-tenant-id': secret },
      });
      const id = String(r.headers['x-request-id']);
      expect(r.json<unknown>()).toEqual({ id, ref });
      seen.add(id);
    }),
  );
  expect(seen.size).toBe(20);
  const r = await app.inject({
    url: '/opaque?token=' + secret,
    headers: { cookie: secret, authorization: secret, 'x-correlation-id': 'bad ' + secret },
  });
  expect(r.statusCode).toBe(500);
  expect(r.headers['x-correlation-id']).toBe(r.headers['x-request-id']);
  expect(logs).toContain('INVALID_CORRELATION');
  expect(logs).toContain('INTERNAL_ERROR');
  expect(logs + r.body).not.toContain(secret);
});
it('translates only catalogued application failures and keeps diagnostic causes private', async () => {
  app = buildApp(config(), fixtures());
  const statuses = [400, 401, 403, 404, 409, 413, 414, 415, 422, 500, 503] as const;
  for (const status of statuses)
    app.get('/error/' + status, () => {
      throw new ApplicationError(status, Error('private SQL'));
    });
  for (const status of statuses) {
    const r = await app.inject('/error/' + status);
    expect(r.statusCode).toBe(status);
    expect(r.headers['content-type']).toContain('application/problem+json');
    if (status === 401) expect(r.headers['www-authenticate']).toBe('Bearer');
    expect(problemSchema.parse(r.json<unknown>()).status).toBe(status);
    expect(r.body).not.toContain('private');
  }
});

it('reports a socket inactivity timeout without logging incomplete content', async () => {
  let logs = '';
  app = buildApp(config({ CONNECTION_TIMEOUT_MS: '500', LOG_LEVEL: 'info' }), fixtures(), {
    write: (line) => {
      logs += line;
    },
  });
  app.post('/partial', () => ({ ok: true }));
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve, reject) => {
    const socket = connect(Number(new URL(url).port), '127.0.0.1', () =>
      socket.write(
        'POST /partial HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"secret":"body-canary',
      ),
    );
    socket.setTimeout(6000, () => socket.destroy(Error('No timeout')));
    socket.on('error', reject);
    socket.on('close', () => resolve());
  });
  expect(logs).toContain('SOCKET_TIMEOUT');
  expect(logs).not.toContain('body-canary');
});
it('safely fails a real unavailable loopback Redis connection and closes the client', async () => {
  let logs = '';
  const { database } = fixtures();
  app = buildApp(
    config({
      LOG_LEVEL: 'info',
      REDIS_URL: 'redis://:private-marker@127.0.0.1:1',
      CONNECT_TIMEOUT_MS: '200',
      PROBE_TIMEOUT_MS: '500',
    }),
    { database },
    {
      write: (line) => {
        logs += line;
      },
    },
  );
  const [one, two] = await Promise.all([app.inject('/api/v1'), app.inject('/api/v1')]);
  expect([one.statusCode, two.statusCode]).toEqual([503, 503]);
  expect(logs).toContain('redis');
  expect(logs + one.body + two.body).not.toContain('private-marker');
  await app.close();
  expect(await app.cache.ready()).toBe(false);
  await expect(app.cache.count('closed', 1000)).rejects.toThrow('Closed cache');
});

it('keeps an in-flight shared readiness check available when one client cancels', async () => {
  const f = fixtures();
  const start = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<boolean>();
  let probes = 0;
  f.cache.ready = () => {
    probes++;
    start.resolve();
    return finish.promise;
  };
  app = buildApp(config({ PROBE_TIMEOUT_MS: '3000' }), f);
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const controller = new AbortController();
  const request = fetch(url + '/health/ready', { signal: controller.signal });
  try {
    await start.promise;
    const other = app.inject('/health/ready').then((r) => r.statusCode);
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    expect((await app.inject('/health/live')).statusCode).toBe(200);
    finish.resolve(true);
    expect(await other).toBe(200);
    expect(probes).toBe(1);
    expect((await app.inject('/health/ready')).statusCode).toBe(200);
    expect(probes).toBe(2);
  } finally {
    finish.resolve(false);
    controller.abort();
  }
});
