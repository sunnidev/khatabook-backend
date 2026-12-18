import { Redis } from 'ioredis';
import { afterAll, beforeAll, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config/env.ts';
import { temporaryKeys } from '../helpers/keys.ts';
import type { Notice } from '../../src/modules/auth/mail.ts';
import { secret } from '../../src/modules/auth/tokens.ts';
import { Writable } from 'node:stream';

function fixture(name: string) {
  const value = process.env[name];
  if (
    !value ||
    new URL(value).hostname !== '127.0.0.1' ||
    (name !== 'KF_AUTH_REDIS' && new URL(value).pathname !== '/khataflow_phase04_test')
  )
    throw Error('Run npm run test:auth');
  return value;
}
const identity = fixture('KF_AUTH_TEST');
const user = fixture('KF_AUTH_APP');
const admin = new pg.Pool({ connectionString: fixture('KF_AUTH_OWNER') });
const restricted = new pg.Pool({ connectionString: identity });
const application = new pg.Pool({ connectionString: user });
const keys = temporaryKeys();
const env = {
  ...keys.env,
  NODE_ENV: 'test',
  DATABASE_URL: user,
  IDENTITY_DATABASE_URL: identity,
  REDIS_URL: fixture('KF_AUTH_REDIS'),
  RATE_LIMIT_MAX: '500',
  AUTH_LOGIN_ATTEMPTS: '20',
};
const inbox: Notice[] = [];
let log = '';
const app = buildApp(
  loadConfig(env),
  {
    mail: (n) => {
      inbox.push(n);
      return Promise.resolve();
    },
  },
  new Writable({
    write(chunk: Buffer, _encoding, cb) {
      log += chunk.toString();
      cb();
    },
  }),
);
const pass = secret() + ' Ω ';
const email = () => randomUUID() + '@example.test';
const base = '/api/v1/auth/';
const mobile = { 'x-kf-client': 'mobile' };
const bearer = (token: string) => ({ ...mobile, authorization: 'Bearer ' + token });
let ip = 1;
function post(
  path: string,
  body: Record<string, string>,
  headers: Record<string, string> = mobile,
  remoteAddress = '192.0.2.' + ip++,
) {
  return app.inject({ method: 'POST', url: base + path, headers, payload: body, remoteAddress });
}
const me = (token: string) => app.inject({ url: '/api/v1/me', headers: bearer(token) });
const rotate = (refreshToken: string) => post('refresh', { refreshToken });
const login = (email: string, password = pass) => post('sessions', { email, password });
type Pair = { accessToken: string; refreshToken: string; sessionId: string };
async function open(email: string) {
  const r = await login(email);
  expect(r.statusCode, r.statusCode === 200 ? '' : r.body).toBe(200);
  return r.json<Pair>();
}
async function register() {
  const name = email();
  expect((await post('registrations', { email: name, password: pass })).statusCode).toBe(200);
  const proof = inbox.find((n) => n.email === name)?.proof;
  if (!proof) throw Error('No notice');
  return { name, proof };
}
async function verified() {
  const { name, proof } = await register();
  expect((await post('verifications', { proof })).statusCode).toBe(200);
  return name;
}
beforeAll(async () => {
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await Promise.all([admin.end(), restricted.end(), application.end()]);
  keys.close();
});
it('enforces identity and business grants, denies platform and financial privilege', async () => {
  expect((await app.inject('/health/ready')).statusCode).toBe(200);
  for (const statement of [
    'SELECT password_hash FROM users',
    'SELECT digest FROM challenges',
    'SELECT digest FROM refresh_verifiers',
  ])
    await expect(application.query(statement)).rejects.toMatchObject({ code: '42501' });
  for (const statement of [
    'SELECT * FROM tenants',
    'UPDATE journals SET id=id',
    'DELETE FROM users',
    'UPDATE users SET disabled_at=NULL',
    'SELECT role_id FROM platform_assignments',
    'SELECT * FROM platform_audit',
    'DELETE FROM platform_audit',
    'SET ROLE kf_migrator',
  ])
    await expect(restricted.query(statement)).rejects.toMatchObject({ code: '42501' });
});
it('rejects overprivileged identity access and rolls back on missing audit rights', async () => {
  const name = email();
  await admin.query('GRANT SELECT ON tenants TO kf_identity');
  try {
    expect((await app.inject('/health/ready')).statusCode).toBe(503);
  } finally {
    await admin.query('REVOKE SELECT ON tenants FROM kf_identity');
  }
  await admin.query(
    "ALTER TABLE platform_audit ADD CONSTRAINT fixture_deny CHECK (action<>'USER_REGISTERED') NOT VALID",
  );
  try {
    expect((await post('registrations', { email: name, password: pass })).statusCode).toBe(503);
    expect((await admin.query('SELECT id FROM users WHERE email=$1', [name])).rowCount).toBe(0);
  } finally {
    await admin.query('ALTER TABLE platform_audit DROP CONSTRAINT fixture_deny');
  }
});
it('rejects invalid email, weak passwords, client roles and device injection', async () => {
  const invalid = await post('registrations', { email: 'malformed-marker', password: 'tiny' });
  expect(invalid.json<{ fields: { field: string }[] }>().fields.map((f) => f.field)).toEqual([
    'email',
    'password',
  ]);
  expect(invalid.body).not.toMatch(/malformed-marker|tiny|instancePath/);
  for (const payload of [
    { email: 'not email', password: pass },
    { email: email(), password: 'short' },
    { email: email(), password: pass, role: 'platform' },
  ]) {
    expect((await post('registrations', { ...payload })).statusCode).toBe(400);
  }
  expect(
    (await post('sessions', { email: email(), password: pass, device: 'fake' })).statusCode,
  ).toBe(400);
});
it('coalesces concurrent normalized duplicates and never returns a proof', async () => {
  const name = email();
  const responses = await Promise.all(
    [name, ' ' + name.toUpperCase() + ' '].map((email) =>
      post('registrations', { email, password: pass }),
    ),
  );
  for (const r of responses) expect(r.json<unknown>()).toEqual({ accepted: true });
  expect(inbox.filter((n) => n.email === name)).toHaveLength(1);
  expect((await admin.query('SELECT id FROM users WHERE email=$1', [name])).rowCount).toBe(1);
});
it('rejects wrong purpose and atomically consumes a verification once', async () => {
  const { proof, name } = await register();
  expect((await login(name)).statusCode).toBe(401);
  expect((await post('resets', { proof, password: secret() })).statusCode).toBe(400);
  const attempts = await Promise.all([1, 2].map(() => post('verifications', { proof })));
  expect(attempts.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  expect((await post('verifications', { proof })).statusCode).toBe(400);
});
it('resends once with cooldown and invalidates the first verifier', async () => {
  const { name, proof } = await register();
  const send = () => post('resend-verification', { email: name });
  expect((await send()).body).toBe((await post('resend-verification', { email: email() })).body);
  expect((await send()).statusCode).toBe(429);
  expect((await post('verifications', { proof })).statusCode).toBe(400);
  const last = inbox.at(-1);
  expect(last?.email).toBe(name);
  await admin.query(
    "UPDATE challenges SET expires_at=now()-interval '1 minute' WHERE user_id=(SELECT id FROM users WHERE email=$1)",
    [name],
  );
  expect((await post('verifications', { proof: last?.proof ?? '' })).statusCode).toBe(400);
});
it('normalizes public denial across unknown, disabled, unverified and wrong password', async () => {
  const name = await verified();
  const active = await open(name);
  const results = [
    await login(name, secret()),
    await login(email()),
    await login((await register()).name),
  ];
  await admin.query('UPDATE users SET disabled_at=now() WHERE email=$1', [name]);
  results.push(await login(name));
  for (const r of results) {
    expect(r.statusCode).toBe(401);
    expect(r.json<{ code: string }>().code).toBe('AUTHENTICATION_REQUIRED');
  }
  expect((await me(active.accessToken)).statusCode).toBe(401);
  expect((await rotate(active.refreshToken)).statusCode).toBe(401);
  const n = inbox.length;
  expect((await post('registrations', { email: name, password: secret() })).statusCode).toBe(200);
  expect((await post('recovery', { email: name })).statusCode).toBe(200);
  expect(inbox.length).toBe(n);
});
it('issues one descendant then commits family revocation under racing refresh', async () => {
  const name = await verified(),
    a = await open(name),
    other = await open(name);
  const race = await Promise.all([rotate(a.refreshToken), rotate(a.refreshToken)]);
  expect(race.map((r) => r.statusCode).sort()).toEqual([200, 401]);
  const next = race.find((r) => r.statusCode === 200)?.json<Pair>();
  if (!next) throw Error('Missing rotation');
  expect((await me(next.accessToken)).statusCode).toBe(401);
  expect((await rotate(next.refreshToken)).statusCode).toBe(401);
  expect((await me(other.accessToken)).statusCode).toBe(200);
  expect(
    (
      await admin.query(
        "SELECT action FROM platform_audit WHERE action='REFRESH_REUSE_DETECTED' AND resource_id=$1",
        [a.sessionId],
      )
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await admin.query(
        'SELECT id FROM refresh_verifiers WHERE session_id=$1 AND consumed_at IS NULL',
        [a.sessionId],
      )
    ).rowCount,
  ).toBe(1);
});
it('restores native sessions, rejects lost-response retries and ends access on logout', async () => {
  const name = await verified(),
    a = await open(name);
  const next = (await rotate(a.refreshToken)).json<Pair>();
  expect((await me(next.accessToken)).json<{ email: string }>().email).toBe(name);
  expect((await rotate(a.refreshToken)).statusCode).toBe(401);
  expect((await me(next.accessToken)).statusCode).toBe(401);
  const b = await open(name);
  for (let attempt = 0; attempt < 2; attempt++)
    expect((await post('logout', { refreshToken: b.refreshToken })).statusCode).toBe(200);
  expect((await rotate(b.refreshToken)).statusCode).toBe(401);
  expect((await me(b.accessToken)).statusCode).toBe(401);
});
it('lists only owned active sessions and enforces self-revocation boundaries', async () => {
  const name = await verified(),
    a = await open(name),
    b = await open(name),
    foreign = await open(await verified());
  const headers = bearer(a.accessToken);
  const r = await app.inject({ url: '/api/v1/me/sessions', headers });
  const rows = r.json<{ id: string; current: boolean }[]>();
  expect(rows).toHaveLength(2);
  expect(rows.filter((i) => i.current).map((i) => i.id)).toEqual([a.sessionId]);
  const end = (id: string) =>
    app.inject({ url: '/api/v1/me/sessions/' + id, method: 'DELETE', headers });
  expect((await end(foreign.sessionId)).statusCode).toBe(404);
  expect((await end(b.sessionId)).statusCode).toBe(200);
  expect((await me(b.accessToken)).statusCode).toBe(401);
  expect((await me(foreign.accessToken)).statusCode).toBe(200);
});
it('revokes every personal session even when a rotation overlaps logout-all', async () => {
  const name = await verified(),
    a = await open(name),
    b = await open(name);
  const [r] = await Promise.all([
    post('logout-all', {}, bearer(a.accessToken)),
    rotate(b.refreshToken),
  ]);
  expect(r.statusCode).toBe(200);
  for (const pair of [a, b]) expect((await me(pair.accessToken)).statusCode).toBe(401);
});
it('enforces idle and absolute expiry for access and renewal', async () => {
  const name = await verified();
  for (const type of ['session', 'verifier']) {
    const a = await open(name);
    await admin.query(
      type === 'session'
        ? "UPDATE sessions SET created_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE id=$1"
        : "UPDATE refresh_verifiers SET issued_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE session_id=$1",
      [a.sessionId],
    );
    expect((await rotate(a.refreshToken)).statusCode).toBe(401);
    expect((await me(a.accessToken)).statusCode).toBe(401);
  }
});
it('commits reset once under contention and invalidates existing credentials', async () => {
  const name = await verified(),
    a = await open(name);
  expect((await post('recovery', { email: name })).body).toBe(
    (await post('recovery', { email: email() })).body,
  );
  const proof = inbox.at(-1)?.proof ?? '',
    password = secret();
  const reset = () => post('resets', { proof, password });
  const rs = await Promise.all([reset(), reset()]);
  expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  expect((await reset()).statusCode).toBe(400);
  expect((await me(a.accessToken)).statusCode).toBe(401);
  expect((await login(name)).statusCode).toBe(401);
  expect((await login(name, password)).statusCode).toBe(200);
});
it('requires current password and revokes the full family after a change', async () => {
  const name = await verified(),
    a = await open(name),
    next = secret();
  const change = (currentPassword: string) =>
    post('change-password', { currentPassword, newPassword: next }, bearer(a.accessToken));
  expect((await change(secret())).statusCode).toBe(401);
  expect((await change(pass)).statusCode).toBe(200);
  expect((await rotate(a.refreshToken)).statusCode).toBe(401);
  expect((await login(name, next)).statusCode).toBe(200);
});
it('protects browser login, refresh without access and cookie clearing', async () => {
  const origin = keys.env.AUTH_WEB_ORIGIN;
  const name = await verified();
  const signin = { email: name, password: pass };
  expect((await post('sessions', signin, { origin })).statusCode).toBe(403);
  expect(
    (await post('sessions', signin, { origin: 'https://blocked.example.test' })).statusCode,
  ).toBe(403);
  async function browser() {
    const boot = await app.inject({ url: base + 'csrf', headers: { origin } });
    expect(boot.statusCode).toBe(200);
    const token = (r: typeof boot) => r.json<{ csrfToken: string }>().csrfToken;
    function cookies(r: typeof boot) {
      return r.cookies
        .filter((c) => c.name !== '__Host-kf-access')
        .map((c) => c.name + '=' + c.value)
        .join('; ');
    }
    const headers = { origin, cookie: cookies(boot), 'x-csrf-token': token(boot) };
    expect(
      (await post('sessions', signin, { ...headers, 'x-csrf-token': 'invalid' })).statusCode,
    ).toBe(403);
    const r = await post('sessions', signin, headers);
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toMatch(/accessToken|refreshToken/);
    expect(r.cookies).toHaveLength(3);
    for (const c of r.cookies) {
      expect(c).toMatchObject({
        secure: true,
        httpOnly: true,
        sameSite: 'Lax',
        path: c.name === '__Secure-kf-refresh' ? '/api/v1/auth' : '/',
      });
      expect(c.domain).toBeUndefined();
    }
    const access = r.cookies.find((c) => c.name === '__Host-kf-access')?.value ?? '';
    expect((await me(access)).statusCode).toBe(401);
    expect(
      (await app.inject({ url: '/api/v1/me', headers: { cookie: '__Host-kf-access=' + access } }))
        .statusCode,
    ).toBe(200);
    expect(
      (await app.inject({ url: '/api/v1/me', headers: { ...bearer(access), cookie: cookies(r) } }))
        .statusCode,
    ).toBe(403);
    return { headers: { origin, cookie: cookies(r), 'x-csrf-token': token(r) }, cookies, token };
  }
  const first = await browser(),
    second = await browser();
  expect(
    (
      await post(
        'refresh',
        {},
        { ...first.headers, 'x-csrf-token': second.headers['x-csrf-token'] },
      )
    ).statusCode,
  ).toBe(403);
  const rotated = await post('refresh', {}, first.headers);
  expect(rotated.statusCode).toBe(200);
  expect(rotated.body).not.toContain('refreshToken');
  const ended = await post(
    'logout',
    {},
    { origin, cookie: first.cookies(rotated), 'x-csrf-token': first.token(rotated) },
  );
  expect(ended.statusCode).toBe(200);
  expect(ended.cookies).toHaveLength(3);
  for (const c of ended.cookies) expect(c.value).toBe('');
});
it('protects subjects across source addresses and returns Retry-After', async () => {
  const strict = buildApp(
    loadConfig({ ...env, AUTH_LOGIN_ATTEMPTS: '2', RATE_LIMIT_NAMESPACE: 'narrow' }),
  );
  try {
    const name = email();
    for (let i = 1; i <= 3; i++) {
      const r = await strict.inject({
        url: base + 'sessions',
        method: 'POST',
        remoteAddress: '198.51.100.' + i,
        headers: mobile,
        payload: { email: name, password: pass },
      });
      expect(r.statusCode).toBe(i > 2 ? 429 : 401);
      if (i > 2) expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    }
  } finally {
    await strict.close();
  }
});
it('denies platform identities and refuses client-selected platform credentials', async () => {
  const name = await verified();
  await admin.query(
    'INSERT INTO platform_assignments(user_id,role_id) SELECT u.id,p.id FROM users u CROSS JOIN platform_roles p WHERE u.email=$1 LIMIT 1',
    [name],
  );
  expect((await login(name)).statusCode).toBe(401);
  expect(
    (await post('sessions', { email: name, password: pass }, { 'x-kf-client': 'platform' }))
      .statusCode,
  ).toBe(403);
  expect((await app.inject({ url: '/api/v1/platform/sessions', method: 'POST' })).statusCode).toBe(
    404,
  );
});
it('keeps secrets out of logs, audit, stored proofs and public errors', async () => {
  const name = await verified(),
    pair = await open(name);
  const denial = await login(name, secret());
  const audit = JSON.stringify((await admin.query('SELECT * FROM platform_audit')).rows);
  const digests = JSON.stringify(
    (
      await admin.query(
        'SELECT digest FROM challenges UNION ALL SELECT digest FROM refresh_verifiers',
      )
    ).rows,
  );
  for (const value of [
    name,
    pass,
    pair.accessToken,
    pair.refreshToken,
    ...inbox.map((n) => n.proof),
  ]) {
    expect((log + audit + digests + denial.body).includes(value)).toBe(false);
  }
  expect(audit).not.toMatch(/argon2id|PRIVATE KEY|password_hash|Bearer /);
});
it('rejects expired and invalid password recovery proofs without changing credentials', async () => {
  const name = await verified();
  await post('recovery', { email: name });
  const token = inbox.at(-1)?.proof ?? '';
  await admin.query(
    "UPDATE challenges SET expires_at=now()-interval '1 minute' WHERE purpose='RESET' AND user_id=(SELECT id FROM users WHERE email=$1)",
    [name],
  );
  for (const proof of [token, secret()])
    expect((await post('resets', { proof, password: secret() })).statusCode).toBe(400);
  expect((await login(name)).statusCode).toBe(200);
});
it('rolls back the device and session on a verifier insert failure', async () => {
  const name = await verified();
  await admin.query(
    'ALTER TABLE refresh_verifiers ADD CONSTRAINT fixture_deny_new CHECK(false) NOT VALID',
  );
  try {
    const r = await login(name);
    expect(r.statusCode).toBe(503);
    expect(r.body).not.toMatch(/Token|private|postgres/i);
    expect(
      (
        await admin.query(
          'SELECT d.id FROM devices d JOIN users u ON d.user_id=u.id WHERE u.email=$1',
          [name],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await admin.query('ALTER TABLE refresh_verifiers DROP CONSTRAINT fixture_deny_new');
  }
});
it('prevents a stale successful verification from overriding a concurrent change', async () => {
  const name = await verified(),
    a = await open(name);
  const results = await Promise.all(
    [1, 2].map(() =>
      post(
        'change-password',
        { currentPassword: pass, newPassword: secret() },
        bearer(a.accessToken),
      ),
    ),
  );
  expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
  expect((await me(a.accessToken)).statusCode).toBe(401);
});
it('requires a recent login for global revocation and rejects revoked devices', async () => {
  const name = await verified(),
    a = await open(name);
  await admin.query("UPDATE sessions SET created_at=now()-interval '1 hour' WHERE id=$1", [
    a.sessionId,
  ]);
  expect((await post('logout-all', {}, bearer(a.accessToken))).statusCode).toBe(403);
  await admin.query(
    'UPDATE devices SET revoked_at=now() WHERE id=(SELECT device_id FROM sessions WHERE id=$1)',
    [a.sessionId],
  );
  expect((await rotate(a.refreshToken)).statusCode).toBe(401);
  expect((await me(a.accessToken)).statusCode).toBe(401);
});
it('denies malformed and wrong-profile refresh without consuming the native credential', async () => {
  const a = await open(await verified());
  expect((await post('refresh', { refreshToken: 'malformed' })).statusCode).toBe(400);
  const origin = keys.env.AUTH_WEB_ORIGIN;
  const boot = await app.inject({ url: base + 'csrf', headers: { origin } });
  const state = boot.cookies[0];
  const cookie = '__Host-kf-state=' + state?.value + '; __Secure-kf-refresh=' + a.refreshToken;
  expect(
    (
      await post(
        'refresh',
        {},
        { origin, cookie, 'x-csrf-token': boot.json<{ csrfToken: string }>().csrfToken },
      )
    ).statusCode,
  ).toBe(401);
  expect((await rotate(a.refreshToken)).statusCode).toBe(200);
});

it.each(['redis', 'identity'])('rejects login without a working %s connection', async (which) => {
  const name = await verified();
  const offline = buildApp(
    loadConfig({
      ...env,
      LOG_LEVEL: 'silent',
      ...(which === 'redis'
        ? { REDIS_URL: 'redis://127.0.0.1:1' }
        : { IDENTITY_DATABASE_URL: keys.env.IDENTITY_DATABASE_URL }),
    }),
  );
  try {
    const r = await offline.inject({
      url: base + 'sessions',
      method: 'POST',
      headers: mobile,
      payload: { email: name, password: pass },
    });
    expect(r.statusCode).toBe(503);
    expect(r.json<{ code: string }>().code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(
      (
        await admin.query(
          'SELECT s.id FROM sessions s JOIN users u ON u.id=s.user_id WHERE u.email=$1',
          [name],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await offline.close();
  }
});
it('upgrades a verified password at login only after successful authentication', async () => {
  const name = await verified();
  const next = buildApp(loadConfig({ ...env, LOG_LEVEL: 'silent', ARGON2_TIME_COST: '4' }));
  const changed = async () =>
    (
      await admin.query<{ changed: boolean }>(
        "SELECT password_hash LIKE '%t=4,%' AS changed FROM users WHERE email=$1",
        [name],
      )
    ).rows[0]?.changed;
  try {
    const attempt = (password: string) =>
      next.inject({
        url: base + 'sessions',
        method: 'POST',
        headers: mobile,
        payload: { email: name, password },
      });
    expect((await attempt(secret())).statusCode).toBe(401);
    expect(await changed()).toBe(false);
    expect((await attempt(pass)).statusCode).toBe(200);
    expect(await changed()).toBe(true);
    expect((await attempt(pass)).statusCode).toBe(200);
  } finally {
    await next.close();
  }
});
it('shares login counters across two workers and releases the fixed window', async () => {
  const config = loadConfig({
    ...env,
    LOG_LEVEL: 'silent',
    AUTH_LOGIN_ATTEMPTS: '2',
    AUTH_LOGIN_WINDOW_SECONDS: '60',
    RATE_LIMIT_NAMESPACE: 'paired',
  });
  const left = buildApp(config),
    right = buildApp(config),
    name = email();
  try {
    await Promise.all([left.ready(), right.ready()]);
    const attempt = (api: typeof left, ip: string) =>
      api.inject({
        method: 'POST',
        url: base + 'sessions',
        headers: mobile,
        remoteAddress: ip,
        payload: { email: name, password: pass },
      });
    const start = await Promise.all([attempt(left, '192.0.2.1'), attempt(right, '192.0.2.2')]);
    expect(start.map((r) => r.statusCode)).toEqual([401, 401]);
    expect((await attempt(left, '192.0.2.3')).statusCode).toBe(429);
    // Shorten only this disposable subject key after verifying the configured TTL.
    const cache = new Redis(env.REDIS_URL);
    try {
      const buckets = await cache.keys('paired:test:auth:login:subject:*');
      expect(buckets).toHaveLength(1);
      const key = buckets[0] ?? '';
      expect(key.includes(name)).toBe(false);
      const ttl = await cache.pttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60000);
      await cache.pexpire(key, 1);
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      cache.disconnect();
    }
    expect((await attempt(right, '192.0.2.4')).statusCode).toBe(401);
  } finally {
    await Promise.all([left.close(), right.close()]);
  }
});
