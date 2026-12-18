import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { config, fixtures } from '../helpers/fixture.ts';
import { problemSchema } from '../../src/shared/problems.ts';

let app: ReturnType<typeof buildApp>;
afterEach(async () => {
  await app?.close();
});
const origin = 'https://dashboard.example';
const allowed = { CORS_ALLOWED_ORIGINS: origin };
it('enforces API headers on success, errors and the spec with CSP scoped to Swagger HTML', async () => {
  app = buildApp(config({ NODE_ENV: 'development' }), fixtures());
  for (const url of [
    '/api/v1',
    '/health/live',
    '/health/ready',
    '/unknown',
    '/docs/json',
    '/api/v1?bad=1',
  ]) {
    const { headers } = await app.inject(url);
    expect(headers['content-security-policy']).toContain("default-src 'none'");
    expect(headers['content-security-policy']).not.toContain('unsafe-inline');
    expect(headers['referrer-policy']).toBe('no-referrer');
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(headers['permissions-policy']).toContain('camera=()');
    expect(headers['strict-transport-security']).toBeUndefined();
    expect(headers['x-powered-by']).toBeUndefined();
  }
  for (const path of ['/docs/', '/docs'])
    expect((await app.inject(path)).headers['content-security-policy']).toContain(
      "script-src 'self'",
    );
});
it('permits exact trusted origins with a default port, varies cache and sends no credentials', async () => {
  app = buildApp(config(allowed), fixtures());
  for (const value of [origin, origin + ':443']) {
    const r = await app.inject({ url: '/api/v1', headers: { origin: value } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['access-control-allow-origin']).toBe(value);
    expect(r.headers.vary).toMatch(/origin/i);
    expect(r.headers['access-control-expose-headers']).toContain('retry-after');
    expect(r.headers['access-control-allow-credentials']).toBeUndefined();
  }
  const r = await app.inject('/api/v1');
  expect(r.statusCode).toBe(200);
  expect(r.headers['access-control-allow-origin']).toBeUndefined();
});
it.each([
  'null',
  'garbage',
  origin + ':444',
  origin + '.evil.example',
  'http://dashboard.example',
  'https://other.example',
  origin + '/',
  origin + '?x',
  'https://example@dashboard.example',
])('rejects %s', async (value) => {
  app = buildApp(config(allowed), fixtures());
  const r = await app.inject({ url: '/api/v1', headers: { origin: value } });
  expect(r.statusCode).toBe(403);
  expect(r.headers['access-control-allow-origin']).toBeUndefined();
  expect(r.headers.vary).toContain('Origin');
  expect(r.headers['x-frame-options']).toBe('DENY');
});
it('checks preflight shape and charges valid OPTIONS once in a separate group', async () => {
  const f = fixtures();
  app = buildApp(config(allowed), f);
  const pre = (headers: Record<string, string>) =>
    app.inject({ url: '/api/v1', method: 'OPTIONS', headers });
  const h = { origin, 'access-control-request-method': 'GET' };
  const ok = await pre({
    ...h,
    'access-control-request-headers': 'Content-Type, X-Correlation-ID',
  });
  expect(ok.statusCode).toBe(204);
  expect(ok.body).toBe('');
  expect(ok.headers['access-control-allow-methods']).toBe('GET');
  expect(ok.headers['access-control-allow-origin']).toBe(origin);
  expect((await pre({ origin })).statusCode).toBe(400);
  expect((await pre({ 'access-control-request-method': 'GET' })).statusCode).toBe(400);
  expect((await pre({ ...h, 'access-control-request-method': 'POST' })).statusCode).toBe(403);
  expect((await pre({ ...h, 'access-control-request-headers': 'Authorization' })).statusCode).toBe(
    403,
  );
  expect(f.cache.count).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(':options:'),
    60000,
  );
});
it('discards untrusted forwarding and resolves direct, trusted and multi-hop IPs for quotas and HTTPS', async () => {
  const f = fixtures();
  app = buildApp(
    config({
      NODE_ENV: 'production',
      SECURITY_HSTS_ENABLED: 'true',
      TRUSTED_PROXY_CIDRS: '10.0.0.0/8,2001:db8:1::/48',
    }),
    f,
  );
  app.get('/context', (req) => ({ ip: req.contextInfo.clientIp }));
  const send = (remoteAddress: string, forwarded: string) =>
    app.inject({
      url: '/context',
      remoteAddress,
      headers: { 'x-forwarded-for': forwarded, 'x-forwarded-proto': 'https' },
    });
  const direct = await send('192.0.2.3', '203.0.113.1');
  expect(direct.json<unknown>()).toEqual({ ip: '192.0.2.3' });
  expect(direct.headers['strict-transport-security']).toBeUndefined();
  const trusted = await send('10.0.0.1', '203.0.113.1, 192.0.2.3, 10.0.0.2');
  expect(trusted.json<unknown>()).toEqual({ ip: '192.0.2.3' });
  expect(trusted.headers['strict-transport-security']).toBe('max-age=31536000');
  expect(trusted.headers['x-frame-options']).toBe('DENY');
  await send('2001:db8:1::1', '2001:db8:2::7');
  await send('2001:db8:1::1', '2001:db8:2::8');
  const keys = vi.mocked(f.cache.count).mock.calls.map(([k]) => k);
  expect(keys[0]).toBe(keys[1]);
  expect(keys[2]).toBe(keys[3]);
  expect(keys[2]).not.toBe(keys[0]);
  expect((await send('10.0.0.1', 'invalid')).statusCode).toBe(400);
});
it('groups unknown paths and Swagger, ignores spoofed forwarding, and preserves 429 headers', async () => {
  const f = fixtures();
  const counts = new Map<string, number>();
  f.cache.count = vi.fn((key: string) => {
    const current = (counts.get(key) ?? 0) + 1;
    counts.set(key, current);
    return Promise.resolve({ current, ttl: 1200 });
  });
  app = buildApp(config({ ...allowed, RATE_LIMIT_MAX: '1', NODE_ENV: 'development' }), f);
  const first = await app.inject('/api/v1');
  expect(first.statusCode).toBe(200);
  const denied = await app.inject({
    url: '/api/v1',
    headers: { origin, 'x-forwarded-for': '192.0.2.3' },
  });
  expect(denied.statusCode).toBe(429);
  expect(problemSchema.parse(denied.json<unknown>()).code).toBe('RATE_LIMITED');
  expect(denied.headers['retry-after']).toBe('2');
  expect(denied.headers['access-control-allow-origin']).toBe(origin);
  expect((await app.inject('/missing')).statusCode).toBe(404);
  expect((await app.inject('/another?secret=marker')).statusCode).toBe(429);
  expect((await app.inject('/docs/')).statusCode).toBe(200);
  expect((await app.inject('/docs/json')).statusCode).toBe(429);
  expect((await app.inject('/health/live')).statusCode).toBe(200);
  expect((await app.inject('/health/ready')).statusCode).toBe(200);
  expect(f.cache.count).toHaveBeenCalledTimes(6);
  expect(
    [...counts.keys()].every((k) =>
      /^khataflow:development:quota:(unknown|docs|version):[a-f0-9]{64}$/.test(k),
    ),
  ).toBe(true);
});
it('fails closed on a stalled counter and on errors, then recovers', async () => {
  const f = fixtures();
  vi.mocked(f.cache.count)
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockRejectedValueOnce(Error('secret'));
  app = buildApp(config({ PROBE_TIMEOUT_MS: '50' }), f);
  for (let i = 0; i < 2; i++) {
    const r = await app.inject('/api/v1');
    expect(r.statusCode).toBe(503);
    expect(r.headers['retry-after']).toBeUndefined();
    expect(r.body).not.toContain('secret');
  }
  expect((await app.inject('/api/v1')).statusCode).toBe(200);
});
