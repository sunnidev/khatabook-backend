import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { platformConfig } from '../../src/config/platform.ts';
import { it, expect, afterAll } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config/env.ts';
import { temporaryKeys } from '../helpers/keys.ts';
import { totp } from '../../src/modules/platform/factors.ts';
import { SignJWT } from 'jose';

const env = process.env;
const url = env.KF_PLATFORM ?? '';
if (new URL(url).hostname !== '127.0.0.1' || new URL(url).pathname !== '/khataflow_phase04_test')
  throw Error('Use disposable --platform runner');
const owner = new pg.Pool({ connectionString: env.KF_AUTH_OWNER ?? '' });
const platform = new pg.Pool({ connectionString: url });
const ordinary = new pg.Pool({ connectionString: env.KF_AUTH_APP ?? '' });
const key = temporaryKeys(),
  signing = randomBytes(32);
function configuration(redis: string | undefined) {
  return loadConfig({
    ...key.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: env.KF_AUTH_APP,
    IDENTITY_DATABASE_URL: env.KF_AUTH_TEST,
    REDIS_URL: redis,
    RATE_LIMIT_MAX: '500',
    PLATFORM_ENABLED: 'true',
    PLATFORM_DATABASE_URL: url,
    PLATFORM_FACTOR_KEY: env.KF_FACTOR,
    PLATFORM_STATE_KEY: randomBytes(32).toString('hex'),
    PLATFORM_SIGNING_KEY: signing.toString('hex'),
  });
}
const app = buildApp(configuration(env.KF_AUTH_REDIS));
const operators = JSON.parse(env.KF_OPERATORS ?? '[]') as {
  id: string;
  email: string;
  password: string;
  seed: string;
}[];
const root = '/api/v1/platform/';
const business = '10000000-0000-4000-8000-000000000001';
const reason = 'Controlled lifecycle review';
const access = '__Host-kf-plat-access';
let ip = 0;
function browser() {
  const cookies: Record<string, string> = {};
  let csrf = '';
  async function call(
    path: string,
    method: 'GET' | 'DELETE' | 'POST' | 'PATCH' = 'GET',
    payload?: object,
    headers: Record<string, string> = {},
  ) {
    const r = await app.inject({
      url: root + path,
      method,
      remoteAddress: '192.0.2.' + ++ip,
      headers: { origin: key.env.AUTH_WEB_ORIGIN, 'x-csrf-token': csrf, ...headers },
      cookies,
      ...(payload ? { payload } : {}),
    });
    for (const c of r.cookies) cookies[c.name] = c.value;
    const data = r.json<{ csrfToken?: string }>();
    if (data.csrfToken) csrf = data.csrfToken;
    return r;
  }
  async function login(index: number, diff = 0) {
    await call('csrf');
    const user = operators[index]!;
    const code = totp(Buffer.from(user.seed, 'hex'), Math.floor(Date.now() / 30000) + diff);
    return call('sessions', 'POST', { email: user.email, password: user.password, code });
  }
  return { cookies, call, login };
}
const admin = browser(),
  other = browser(),
  reader = browser();
const status = async (p: ReturnType<typeof admin.call>, expected = 200) => {
  const r = await p;
  expect(r.statusCode, r.statusCode === expected ? '' : r.body.slice(0, 170)).toBe(expected);
  return r;
};
afterAll(async () => {
  key.close();
  await app.close();
  await Promise.all([owner.end(), platform.end(), ordinary.end()]);
});

it('enforces actual role and column denials, including app isolation and read-only audit evidence', async () => {
  for (const table of [
    'tenants',
    'memberships',
    'invoices',
    'journals',
    'payments',
    'parties',
    'accounts',
    'expenses',
    'allocations',
    'refresh_verifiers',
    'operator_recovery_codes',
    'challenges',
    'sessions',
    'audit_events',
  ])
    await expect(platform.query('SELECT * FROM ' + table)).rejects.toMatchObject({ code: '42501' });
  for (const sql of [
    'SELECT password_hash FROM users',
    'UPDATE invoices SET id=id',
    'DELETE FROM platform_audit',
    'UPDATE platform_audit SET action=action',
    'UPDATE tenants SET status=status',
  ])
    await expect(platform.query(sql)).rejects.toMatchObject({ code: '42501' });
  for (const sql of [
    'SELECT * FROM platform_roles',
    'SELECT * FROM platform_audit',
    'SELECT * FROM kf_platform_registry()',
  ])
    await expect(ordinary.query(sql)).rejects.toMatchObject({ code: '42501' });
  expect((await ordinary.query('SELECT * FROM tenants')).rowCount).toBe(0);
  expect(
    (await platform.query('SELECT * FROM kf_platform_registry()')).rowCount,
  ).toBeGreaterThanOrEqual(2);
  expect(
    (
      await owner.query(
        "SELECT count(*)::int n FROM pg_proc WHERE proname LIKE 'kf_platform_%' AND prosecdef AND proowner='kf_migrator'::regrole AND NOT has_function_privilege('kf_application',oid,'EXECUTE')",
      )
    ).rows,
  ).toEqual([{ n: 4 }]);
});

it('denies wrong password, non-operator, stale MFA, origin and CSRF', async () => {
  const b = browser();
  await status(b.call('me'), 401);
  await status(b.login(1, -4), 401);
  const body = { email: operators[0]!.email, password: randomUUID(), code: '000000' };
  await status(b.call('sessions', 'POST', body), 401);
  await status(b.call('sessions', 'POST', { ...body, email: 'tester@example.invalid' }), 401);
  await status(b.call('sessions', 'POST', body, { origin: 'https://other.example.test' }), 403);
  await status(b.call('sessions', 'POST', body, { 'x-csrf-token': '' }), 403);
  await status(b.call('sessions', 'POST', body, { 'x-csrf-token': randomUUID() }), 403);
  const missing = await app.inject({
    method: 'POST',
    url: root + 'sessions',
    cookies: b.cookies,
    headers: { origin: key.env.AUTH_WEB_ORIGIN },
    payload: body,
  });
  expect(missing.statusCode).toBe(403);
});

it('authenticates with TOTP and rejects reuse, separates cookies and rejects forged, expired or wrong-audience tokens', async () => {
  await status(admin.login(0));
  await status(browser().login(0), 401);
  const me = (await status(admin.call('me'))).json<{
    id: string;
    sessionId: string;
    permissions: string[];
  }>();
  expect(me.permissions).toHaveLength(14);
  expect((await app.inject({ url: '/api/v1/me', cookies: admin.cookies })).statusCode).toBe(401);
  const invalid = browser();
  for (const [aud, exp, secret] of [
    ['web', 300, signing],
    ['platform', -1, signing],
    ['platform', 300, randomBytes(32)],
  ] as const) {
    invalid.cookies[access] = await new SignJWT({ sid: me.sessionId, scope: 'platform' })
      .setProtectedHeader({ alg: 'HS256', typ: 'platform+jwt' })
      .setSubject(me.id)
      .setAudience(aud)
      .setIssuer(key.env.AUTH_ISSUER + '/platform')
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + exp)
      .sign(secret);
    await status(invalid.call('me'), 401);
  }
  await status(admin.call('logout', 'POST', {}, { 'x-csrf-token': 'invalid' }), 403);
});
it('serves all protected reads with bounded data and no credential material', async () => {
  for (const path of [
    'sessions',
    'dashboard',
    'tenants?q=fixture',
    'tenants/' + business,
    'users',
    'roles',
    'analytics?months=3',
    'audit',
    'announcements',
    'health',
    'settings',
  ]) {
    const r = await admin.call(path);
    expect(r.statusCode, path + ' ' + r.statusCode).toBe(200);
    expect(r.body).not.toMatch(
      /passwordHash|password_hash|encryptedSecret|postgresql:|redis:|accessToken|refreshToken/,
    );
  }
  await status(admin.call('tenants?size=999'), 400);
  await status(admin.call('tenants?unknown=foo'), 400);
  await status(admin.call('support-cases'), 404);
});
it('serializes competing transitions, rejects changed intent and replays exact result', async () => {
  const path = 'tenants/' + business + '/transitions';
  const h = { 'idempotency-key': randomUUID() },
    b = { expected: 'ACTIVE', status: 'SUSPENDED', reason };
  const results = await Promise.all([
    admin.call(path, 'POST', b, h),
    admin.call(path, 'POST', b, h),
  ]);
  expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
  expect(results.filter((r) => r.headers['idempotency-replayed'])).toHaveLength(1);
  await status(admin.call(path, 'POST', { ...b, reason: 'Changed reason' }, h), 409);
  await status(
    admin.call(
      path,
      'POST',
      { ...b, expected: 'SUSPENDED', status: 'ACTIVE' },
      { 'idempotency-key': randomUUID() },
    ),
  );
});
it('requires current revision, valid display values and a recent factor', async () => {
  const b = { months: 3, pageSize: 10, version: 1, reason };
  await status(admin.call('settings', 'PATCH', b));
  await status(admin.call('settings', 'PATCH', b), 409);
  await status(admin.call('settings', 'PATCH', { ...b, pageSize: 999 }), 400);
  const current = operators[0]!;
  await owner.query(
    "UPDATE platform_sessions SET created_at=created_at-interval '6 minutes',expires_at=expires_at-interval '6 minutes',authenticated_at=authenticated_at-interval '6 minutes' WHERE user_id=$1",
    [current.id],
  );
  await status(admin.call('settings', 'PATCH', { ...b, version: 2 }), 403);
  await status(
    admin.call('sessions/step-up', 'POST', {
      password: current.password,
      code: totp(Buffer.from(current.seed, 'hex'), Math.floor(Date.now() / 30000) + 1),
    }),
  );
});
it('enforces distinct author, single publication intent and replay', async () => {
  await status(other.login(4));
  const b = { title: 'Notice', body: 'Scheduled maintenance', audience: 'ALL' },
    h = { 'idempotency-key': randomUUID() };
  const draft = (await status(admin.call('announcements', 'POST', b, h))).json<{ id: string }>();
  expect((await status(admin.call('announcements', 'POST', b, h))).json()).toEqual(draft);
  const path = 'announcements/' + draft.id + '/publish';
  await status(admin.call(path, 'POST', {}, h), 403);
  await status(other.call(path, 'POST', {}, h));
  await status(other.call(path, 'POST', {}, h));
  expect(
    (await owner.query('SELECT * FROM platform_outbox WHERE announcement_id=$1', [draft.id]))
      .rowCount,
  ).toBe(1);
});
it('denies self disable, revokes on disabling, never restores old sessions', async () => {
  const b = { version: 1, disabled: true, reason };
  await status(admin.call('users/' + operators[0]!.id, 'PATCH', b), 403);
  const path = 'users/' + operators[4]!.id;
  await status(admin.call(path, 'PATCH', b));
  await status(other.call('me'), 401);
  await status(browser().login(4, 1), 401);
  await status(admin.call(path, 'PATCH', b), 409);
  await status(admin.call(path, 'PATCH', { ...b, disabled: false, version: 2 }));
  await status(other.call('me'), 401);
});
it('rejects unauthorized calls, self grants, support grants and stale revision, revokes on permission loss', async () => {
  await status(reader.login(1));
  await status(reader.call('users'), 403);
  const list = (await status(admin.call('roles'))).json<{ items: { id: string; name: string }[] }>()
    .items;
  const path = (name: string) => 'roles/' + list.find((r) => r.name === name)!.id;
  const b = { version: 1, permissions: ['platform.health.read'], reason };
  await status(admin.call(path('Super Admin'), 'PATCH', b), 403);
  await status(
    admin.call(path('Observer'), 'PATCH', { ...b, permissions: ['platform.support.request'] }),
    403,
  );
  await status(admin.call(path('Observer'), 'PATCH', b));
  await status(reader.call('dashboard'), 401);
  await status(admin.call(path('Observer'), 'PATCH', b), 409);
});
it('rotates, commits family revocation on reuse, and logs out independently', async () => {
  const b = browser();
  await status(b.login(2));
  const copy = { ...b.cookies };
  await status(b.call('sessions/refresh', 'POST', {}));
  Object.assign(b.cookies, copy);
  await status(b.call('sessions/refresh', 'POST', {}), 401);
  await status(b.call('me'), 401);
  await status(admin.call('logout', 'POST', {}));
  await status(admin.call('me'), 401);
});

it('fails closed on a surplus grant and recovers after revocation', async () => {
  await owner.query('GRANT SELECT (locale) ON users TO kf_platform');
  try {
    await status(browser().call('me'), 503);
  } finally {
    await owner.query('REVOKE SELECT (locale) ON users FROM kf_platform');
  }
  await status(browser().call('me'), 401);
});
it('enforces idle expiry and explicit revocation without reusing a verifier', async () => {
  const a = browser(),
    b = browser();
  const first = (await status(a.login(3))).json<{ sessionId: string }>();
  await status(b.login(3, 1));
  await status(b.call('sessions/' + first.sessionId, 'DELETE'));
  await status(a.call('me'), 401);
  await owner.query(
    "UPDATE platform_sessions SET created_at=created_at-interval '70 minutes',expires_at=expires_at-interval '70 minutes',last_seen_at=last_seen_at-interval '61 minutes' WHERE user_id=$1",
    [operators[3]!.id],
  );
  await status(b.call('me'), 401);
  await status(b.call('sessions/refresh', 'POST', {}), 401);
});
it('blocks disabling the final administrator and forbids editing the protected bootstrap grants', async () => {
  const a = operators[0]!,
    b = operators[4]!,
    subject = operators[2]!;
  const conn = await owner.connect();
  try {
    await conn.query('BEGIN');
    await conn.query('UPDATE users SET disabled_at=clock_timestamp() WHERE id=$1', [b.id]);
    await conn.query(
      "INSERT INTO platform_grants(role_id,permission_id) SELECT a.role_id,p.id FROM platform_assignments a CROSS JOIN permissions p WHERE a.user_id=$1 AND p.code='platform.users.manage'",
      [subject.id],
    );
    await conn.query('SET LOCAL ROLE kf_migrator');
    const r = await conn.query('SELECT kf_platform_account($1,1,true,$2,$3,$4) ok', [
      a.id,
      subject.id,
      randomUUID(),
      reason,
    ]);
    expect(r.rows).toEqual([{ ok: false }]);
  } finally {
    await conn.query('ROLLBACK');
    conn.release();
  }
  await expect(
    platform.query(
      "DELETE FROM platform_grants WHERE role_id=(SELECT id FROM platform_roles WHERE name='Super Admin')",
    ),
  ).rejects.toMatchObject({ code: '42501' });
});
it('rejects malformed proofs and throttles repeated credential attempts', async () => {
  const b = browser();
  await b.call('csrf');
  const body = { email: randomUUID() + '@example.test', password: randomUUID(), code: '123456' };
  await status(b.call('sessions', 'POST', { ...body, code: '123' }), 400);
  for (let i = 0; i < 5; i++) await status(b.call('sessions', 'POST', body), 401);
  await status(b.call('sessions', 'POST', body), 429);
});

it('fails closed before platform authentication when the Redis quota service is unreachable', async () => {
  const disconnected = new URL(env.KF_AUTH_REDIS!);
  disconnected.port = '1';
  const isolated = buildApp(configuration(disconnected.toString()));
  try {
    const result = await isolated.inject({
      method: 'GET',
      url: root + 'csrf',
      headers: { origin: key.env.AUTH_WEB_ORIGIN },
    });
    expect(result.statusCode).toBe(503);
    expect(result.cookies).toHaveLength(0);
  } finally {
    await isolated.close();
  }
}, 20000);

// Exercise the actual readline protocol over private pipes, never through command arguments.
// Keep the pipe and all secret comparisons out of assertion output.
async function command(fields: object, mode: 'valid' | 'denied' | 'incomplete' | 'production') {
  const url = env.KF_AUTH_OWNER!;
  if (new URL(url).pathname !== '/khataflow_phase04_test' || new URL(url).hostname !== '127.0.0.1')
    throw Error('Disposable operator tests only');
  const proc = spawn(process.execPath, ['scripts/operator.mjs'], {
    windowsHide: true,
    timeout: 20000,
    stdio: 'pipe',
    env: {
      SYSTEMROOT: env.SYSTEMROOT,
      PATH: env.PATH,
      NODE_ENV: mode === 'production' ? 'production' : 'test',
      OPERATOR_PROVISION_DATABASE_URL: url,
      PLATFORM_FACTOR_KEY: env.KF_FACTOR,
    },
  });
  const done = once(proc, 'close');
  const lines = createInterface({ input: proc.stdout });
  const output = lines[Symbol.asyncIterator]();
  let errors = '';
  proc.stderr.on('data', (chunk: Buffer) => {
    errors += chunk.toString();
  });
  const parse = (line: unknown) => {
    try {
      return JSON.parse(String(line)) as { enrollment?: string; id?: string; codes?: string[] };
    } catch {
      throw Error('Unexpected operator protocol response');
    }
  };
  try {
    proc.stdin.write(JSON.stringify(fields) + '\n');
    let seed: Buffer = Buffer.alloc(0);
    if (mode === 'valid' || mode === 'incomplete') {
      const first = parse((await output.next()).value);
      if (
        Object.keys(first).join(',') !== 'enrollment' ||
        !first.enrollment ||
        !/^[A-Z2-7]{32}$/.test(first.enrollment)
      )
        throw Error('Invalid enrollment envelope');
      const bits = Array.from(first.enrollment, (x) =>
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(x).toString(2).padStart(5, '0'),
      ).join('');
      seed = Buffer.from(bits.match(/.{8}/g)!.map((s) => parseInt(s, 2)));
      if (mode === 'valid') proc.stdin.write(totp(seed, Math.floor(Date.now() / 30000) - 1) + '\n');
    }
    proc.stdin.end();
    const line = await output.next();
    const exit: unknown = (await done)[0];
    if (mode !== 'valid') {
      expect(exit === 1 && line.done && errors.trim() === 'Operator enrollment denied').toBe(true);
      return;
    }
    const result = parse(line.value);
    if (
      exit !== 0 ||
      errors !== '' ||
      !(await output.next()).done ||
      Object.keys(result).sort().join(',') !== 'codes,id' ||
      !result.id ||
      !result.codes ||
      new Set(result.codes).size !== 8 ||
      result.codes.length !== 8
    )
      throw Error('Unexpected operator output');
    return { seed, id: result.id, codes: result.codes };
  } finally {
    lines.close();
    if (proc.exitCode === null) proc.kill();
  }
}
const synthetic = () => ({
  email: randomUUID() + '@example.test',
  password: randomBytes(24).toString('hex'),
  role: 'Super Admin',
});
it('rejects production activation with otherwise valid platform material and respects opt-out', () => {
  const options = {
    ...key.env,
    NODE_ENV: 'test',
    AUTH_ENABLED: 'true',
    DATABASE_URL: env.KF_AUTH_APP,
    IDENTITY_DATABASE_URL: env.KF_AUTH_TEST,
    REDIS_URL: env.KF_AUTH_REDIS,
    PLATFORM_ENABLED: 'true',
    PLATFORM_DATABASE_URL: url,
    PLATFORM_FACTOR_KEY: env.KF_FACTOR,
    PLATFORM_STATE_KEY: randomBytes(32).toString('hex'),
    PLATFORM_SIGNING_KEY: signing.toString('hex'),
  };
  expect(Boolean(platformConfig(options))).toBe(true);
  expect(
    platformConfig({ ...options, NODE_ENV: 'production', PLATFORM_ENABLED: 'false' }),
  ).toBeUndefined();
  expect(() => platformConfig({ ...options, NODE_ENV: 'production' })).toThrow(
    'Invalid platform configuration',
  );
  expect(() => loadConfig({ ...options, NODE_ENV: 'production' })).toThrow();
  expect(() => platformConfig({ ...options, AUTH_ENABLED: 'false' })).toThrow();
});
it('denies invalid CLI fields, missing confirmation and production provisioning without a partial account', async () => {
  const fields = synthetic();
  await command({ email: fields.email }, 'denied');
  await command({ ...fields, role: 'Unsupported' }, 'denied');
  await command(fields, 'incomplete');
  await command(fields, 'production');
  expect((await owner.query('SELECT id FROM users WHERE email=$1', [fields.email])).rowCount).toBe(
    0,
  );
}, 90000);
it('provisions, authenticates and recovers through actual CLI pipes and rejects reuse without disclosing secrets', async () => {
  const fields = synthetic();
  const account = (await command(fields, 'valid'))!;
  const b = browser();
  async function authenticate(seed: Buffer) {
    await status(b.call('csrf'));
    await status(
      b.call('sessions', 'POST', {
        email: fields.email,
        password: fields.password,
        code: totp(seed, Math.floor(Date.now() / 30000)),
      }),
    );
    await status(b.call('me'));
  }
  await authenticate(account.seed);
  const old = { ...b.cookies };
  const request = { ...fields, recoveryCode: account.codes[0] };
  const renewed = (await command(request, 'valid'))!;
  expect(
    renewed.id === account.id &&
      !renewed.seed.equals(account.seed) &&
      renewed.codes.every((c) => !account.codes.includes(c)),
  ).toBe(true);
  await status(b.call('me'), 401);
  Object.assign(b.cookies, old);
  await status(b.call('sessions/refresh', 'POST', {}), 401);
  await command(request, 'denied');
  await authenticate(renewed.seed);
  const records = (
    await owner.query('SELECT * FROM platform_audit WHERE resource_id=$1', [account.id])
  ).rows as { action: string; outcome: string }[];
  for (const [action, outcome] of [
    ['PROVISION', 'ALLOWED'],
    ['ENROLL_MFA', 'ALLOWED'],
    ['RECOVERY', 'ALLOWED'],
    ['RECOVERY', 'DENIED'],
  ])
    expect(records.some((r) => r.action === action && r.outcome === outcome)).toBe(true);
  const log = JSON.stringify(records);
  expect(
    [
      fields.password,
      ...account.codes,
      ...renewed.codes,
      account.seed.toString('hex'),
      renewed.seed.toString('hex'),
    ].some((value) => log.includes(value)),
  ).toBe(false);
}, 90000);
