import { temporaryKeys } from '../tests/helpers/keys.ts';
// Run from this checkout after db:generate. Use a local image built from this Dockerfile.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import pg from 'pg';
import { loadConfig } from '../src/config/env.ts';
import { createDatabase } from '../src/infrastructure/database/database.ts';
import { databaseError } from '../src/infrastructure/database/errors.ts';

const image = process.argv[2];
assert.match(image ?? '', /^[a-z0-9][a-z0-9._-]*:[a-zA-Z0-9._-]+$/);
const token = () => randomUUID().replaceAll('-', '');
const project = 'kf06verify' + token().slice(0, 12);
const origin = 'https://dashboard.example';
const ports = new Set();
async function port() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const value = server.address().port;
  server.close();
  await once(server, 'close');
  if (ports.has(value)) return port();
  ports.add(value);
  return String(value);
}
const auth = process.argv.includes('--auth');
const tenancy = process.argv.includes('--tenancy');
const core = process.argv.includes('--core');
assert.ok(!tenancy || auth, '--tenancy requires --auth');
assert.ok(!core || tenancy, '--core requires --tenancy');
const env = {
  ...process.env,
  COMPOSE_DISABLE_ENV_FILE: '1',
  COMPOSE_PROFILES: 'api',
  IDENTITY_PASSWORD: auth ? token() : '',
  POSTGRES_PASSWORD: token(),
  MIGRATION_PASSWORD: token(),
  APPLICATION_PASSWORD: token(),
  REDIS_PASSWORD: token(),
  PG_LOCAL_PORT: await port(),
  REDIS_LOCAL_PORT: await port(),
  API_LOCAL_PORT: await port(),
  KHATAFLOW_API_IMAGE: image,
  RATE_LIMIT_NAMESPACE: project,
  RATE_LIMIT_MAX: '4',
  RATE_LIMIT_WINDOW_MS: '5000',
  CORS_ALLOWED_ORIGINS: origin,
};
const secondPort = await port();
const secrets = [
  ...(auth ? [env.IDENTITY_PASSWORD] : []),
  env.POSTGRES_PASSWORD,
  env.MIGRATION_PASSWORD,
  env.APPLICATION_PASSWORD,
  env.REDIS_PASSWORD,
];
function noSecrets(value) {
  for (const s of secrets) assert.ok(!value.includes(s), 'A temporary password was exposed');
}
function run(exe, args, extra = {}) {
  const r = spawnSync(exe, args, {
    env: { ...env, ...extra },
    windowsHide: true,
    timeout: 150000,
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    let msg = r.stderr ?? '';
    for (const secret of secrets) msg = msg.replaceAll(secret, '[redacted]');
    throw Error(exe + ' ' + (r.error?.code ?? r.status) + ' ' + msg.slice(-500));
  }
  return r.stdout.trim();
}
const docker = (...args) => run('docker', args);
const compose = (...args) =>
  docker(
    'compose',
    '--project-name',
    project,
    '-f',
    'compose.yaml',
    ...(auth ? ['-f', 'compose.auth.yaml'] : []),
    '--profile',
    'api',
    ...args,
  );
const expected = docker('image', 'inspect', '-f', '{{.Id}}', image);
const label = 'label=com.docker.compose.project=' + project;
function emptyProject() {
  for (const args of [
    ['ps', '-aq'],
    ['volume', 'ls', '-q'],
    ['network', 'ls', '-q'],
  ])
    assert.equal(docker(...args, '--filter', label), '');
}
const base = 'http://127.0.0.1:' + env.API_LOCAL_PORT,
  second = 'http://127.0.0.1:' + secondPort;
async function request(path, status, { host = base, method = 'GET', headers = {} } = {}) {
  const start = Date.now();
  const r = await fetch(host + path, { method, headers, signal: AbortSignal.timeout(4500) });
  const text = await r.text();
  noSecrets(text + JSON.stringify([...r.headers]));
  assert.equal(r.status, status, path + ' expected ' + status + ' got ' + r.status);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(r.headers.has('access-control-allow-credentials'), false);
  assert.match(r.headers.get('x-request-id'), /^[\da-f-]{36}$/);
  if (status >= 400) {
    const p = JSON.parse(text);
    assert.match(r.headers.get('content-type'), /^application\/problem\+json/);
    assert.equal(p.status, status);
    assert.equal(p.requestId, r.headers.get('x-request-id'));
    assert.doesNotMatch(text, /stack|Prisma|postgresql:|redis:|password|SELECT /i);
    if (status === 429) {
      assert.equal(p.code, 'RATE_LIMITED');
      assert.match(r.headers.get('retry-after'), /^[1-5]$/);
    }
    if (status === 503) {
      assert.equal(p.code, 'DEPENDENCY_UNAVAILABLE');
      assert.equal(r.headers.has('retry-after'), false);
      console.log('503', path, Date.now() - start, 'ms');
    }
  } else if (status === 204) assert.equal(text, '');
  else
    assert.deepEqual(
      JSON.parse(text),
      path === '/api/v1'
        ? { name: 'KhataFlow', version: 'v1' }
        : { status: path.split('/').at(-1) },
    );
  return r.headers;
}
async function ready(host = base) {
  const until = Date.now() + 30000;
  while (true) {
    let r;
    try {
      r = await fetch(host + '/health/ready', { signal: AbortSignal.timeout(3500) });
    } catch {
      /* listener starting */
    }
    if (r) {
      noSecrets(await r.text());
      if (r.status === 200) break;
      assert.equal(r.status, 503);
    }
    assert.ok(Date.now() < until, 'Readiness deadline exceeded');
    await wait(400);
  }
  await request('/health/ready', 200, { host });
}
const dbUrl = (role, password) =>
  'postgresql://' + role + ':' + password + '@127.0.0.1:' + env.PG_LOCAL_PORT + '/khataflow';
const migrator = dbUrl('kf_migrator', env.MIGRATION_PASSWORD);
const runtime = dbUrl('kf_application', env.APPLICATION_PASSWORD);
const tenants = [randomUUID(), randomUUID()];
async function provision() {
  run(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    DATABASE_URL: migrator,
  });
  const client = new pg.Client({
    connectionString: migrator,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
  });
  await client.connect();
  try {
    await client.query(readFileSync('scripts/local-grants.sql', 'utf8'));
    if (auth) await client.query(readFileSync('prisma/access/identity.sql', 'utf8'));
    if (tenancy) {
      await client.query(readFileSync('prisma/access/tenancy.sql', 'utf8'));
      await client.query(readFileSync('prisma/access/core-business.sql', 'utf8'));
      await client.query(readFileSync('prisma/seed/reference.sql', 'utf8'));
    }
    for (const id of tenants) {
      await client.query('BEGIN');
      await client.query("SELECT set_config('khata.tenant_id',$1,true)", [id]);
      await client.query('INSERT INTO tenants(id,slug,name) VALUES($1,$2,$3)', [
        id,
        'test-' + id,
        'Synthetic verification',
      ]);
      await client.query('COMMIT');
    }
  } finally {
    await client.end();
  }
}
async function isolation() {
  const db = createDatabase(
    loadConfig({
      DATABASE_URL: runtime,
      REDIS_URL: 'redis://127.0.0.1:' + env.REDIS_LOCAL_PORT,
      DB_POOL_MAX: '1',
    }),
    () => {},
  );
  try {
    for (const tenantId of tenants) {
      assert.equal(await db.ready(), true);
      const found = await db.withTenant({ tenantId }, (tx) =>
        tx.tenant.findMany({ select: { id: true } }),
      );
      assert.deepEqual(found, [{ id: tenantId }]);
    }
    const miss = await db
      .withTenant({ tenantId: tenants[0] }, (tx) =>
        tx.tenant.findFirstOrThrow({ where: { id: tenants[1] } }),
      )
      .catch((e) => databaseError(e, 'scoped-lookup'));
    assert.equal(miss.status, 404);
    assert.equal(miss.message, 'RESOURCE_UNAVAILABLE');
    assert.equal(await db.ready(), true);
  } finally {
    await db.close();
  }
  console.log('PASS restricted session, two scopes, private miss and clean pool');
}
async function quota() {
  await Promise.all([base, second, base, second].map((host) => request('/api/v1', 200, { host })));
  await request('/api/v1', 429, { host: second });
  await request('/api/v1', 429);
}
emptyProject();
console.log('Disposable project', project, expected);
const keys = auth ? temporaryKeys() : undefined;
if (keys)
  Object.assign(env, {
    AUTH_KEYS_PATH: keys.env.AUTH_KEYS_PATH,
    AUTH_ISSUER: keys.env.AUTH_ISSUER,
    AUTH_WEB_ORIGIN: origin,
  });
process.once('exit', () => keys?.close());
compose('config', '--quiet');
let peer;
try {
  compose('up', '-d', '--wait', '--wait-timeout', '100', 'postgres', 'redis');
  await provision();
  compose('up', '-d', '--no-build', '--wait', '--wait-timeout', '100', 'api');
  const api = compose('ps', '-q', 'api');
  peer = compose(
    'run',
    '--no-deps',
    '--rm',
    '-d',
    '-p',
    '127.0.0.1:' + secondPort + ':3000',
    'api',
  );
  assert.match(peer, /^[a-f0-9]{64}$/);
  const state = (id) => docker('inspect', '-f', '{{.State.StartedAt}} {{.RestartCount}}', id);
  const initial = [state(api), state(peer)];
  for (const id of [api, peer]) {
    assert.equal(docker('inspect', '-f', '{{.Image}}', id), expected);
    assert.equal(docker('exec', id, 'id', '-u'), '1000');
  }
  await ready();
  await ready(second);
  await isolation();
  const live = '/health/live',
    version = '/api/v1';
  await request(live, 200);
  for (const path of ['/docs', '/docs/', '/docs/json']) await request(path, 404);
  assert.equal(
    (await request(live, 200, { headers: { origin } })).get('access-control-allow-origin'),
    origin,
  );
  for (const value of ['null', 'malformed', 'https://dashboard.example.invalid'])
    assert.equal(
      (await request(live, 403, { headers: { origin: value } })).has('access-control-allow-origin'),
      false,
    );
  const preflight = (verb) => ({
    method: 'OPTIONS',
    headers: { origin, 'access-control-request-method': verb },
  });
  assert.equal(
    (await request(version, 204, preflight('GET'))).get('access-control-allow-origin'),
    origin,
  );
  await request(version, 403, preflight('POST'));
  console.log('PASS both image IDs, uid 1000, health, Swagger, Helmet, CORS and errors');
  await quota();
  assert.equal(
    docker(
      'exec',
      api,
      'node',
      '-e',
      "fetch('http://127.0.0.1:3000/api/v1',{signal:AbortSignal.timeout(3500)}).then(r=>console.log(r.status))",
    ),
    '200',
  );
  await wait(5200);
  await request(version, 200);
  console.log('PASS shared budget, client separation and expiration');
  let pair;
  async function identity(host, path, status, payload, bearer, extraHeaders = {}, method) {
    const response = await fetch(host + '/api/v1/' + path, {
      method: method ?? (payload ? 'POST' : 'GET'),
      headers: {
        'x-kf-client': 'mobile',
        ...(payload ? { 'content-type': 'application/json' } : {}),
        ...(bearer ? { authorization: 'Bearer ' + bearer } : {}),
        ...extraHeaders,
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(4500),
    });
    assert.equal(response.status, status, path + ' HTTP ' + response.status);
    const text = await response.text();
    if (status >= 400) {
      noSecrets(text);
      if (status === 503) assert.equal(JSON.parse(text).code, 'DEPENDENCY_UNAVAILABLE');
    }
    return JSON.parse(text);
  }
  if (auth) {
    // A loopback-only in-memory mail catcher in this disposable container, never in the image.
    docker(
      'exec',
      '-d',
      api,
      'node',
      '-e',
      `
 let proof
 require('node:http').createServer(async(q,r)=>{
 if(q.method==='POST'){let data='';for await(const b of q)data+=b;proof=JSON.parse(data).proof;r.end()}
 else{r.end(proof||'');proof=undefined}
 }).listen(8025,'127.0.0.1')`,
    );
    await wait(1100);
    const account = { email: token() + '@example.test', password: token() };
    secrets.push(account.password);
    await identity(base, 'auth/registrations', 200, account);
    const proof = docker(
      'exec',
      api,
      'node',
      '-e',
      "fetch('http://127.0.0.1:8025',{signal:AbortSignal.timeout(3000)}).then(r=>r.text()).then(p=>process.stdout.write(p))",
    );
    assert.ok(/^[\w-]{43}$/.test(proof));
    secrets.push(proof);
    await identity(base, 'auth/verifications', 200, { proof });
    pair = await identity(second, 'auth/sessions', 200, account);
    secrets.push(pair.refreshToken, pair.accessToken);
    await identity(base, 'me', 200, undefined, pair.accessToken);
    await wait(5200);
    console.log('PASS native password, local delivery, two-instance identity and JWT');
    if (tenancy) {
      const readProof = async () => {
        for (let i = 0; i < 10; i++) {
          const p = docker(
            'exec',
            api,
            'node',
            '-e',
            "fetch('http://127.0.0.1:8025',{signal:AbortSignal.timeout(3000)}).then(r=>r.text()).then(p=>process.stdout.write(p))",
          );
          if (p) return p;
          await wait(200);
        }
        return '';
      };
      const staff = { email: token() + '@example.test', password: token() };
      secrets.push(staff.password);
      await identity(base, 'auth/registrations', 200, staff);
      const vProof = await readProof();
      assert.ok(/^[\w-]{43}$/.test(vProof));
      secrets.push(vProof);
      await identity(base, 'auth/verifications', 200, { proof: vProof });
      const staffPair = await identity(second, 'auth/sessions', 200, staff);
      secrets.push(staffPair.accessToken, staffPair.refreshToken);
      await wait(5200);
      const key = 'ctr-' + token();
      const created = await identity(
        base,
        'tenants',
        201,
        { name: 'Container Mart', slug: 'ctr-' + token().slice(0, 10) },
        pair.accessToken,
        { 'idempotency-key': key },
      );
      const tid = created.data.id;
      const replayed = await identity(
        second,
        'tenants',
        200,
        { name: 'Container Mart', slug: created.data.slug },
        pair.accessToken,
        { 'idempotency-key': key },
      );
      assert.equal(replayed.data.id, tid);
      const roles = await identity(
        second,
        `tenants/${tid}/roles`,
        200,
        undefined,
        pair.accessToken,
      );
      const staffRole = roles.data.find((r) => r.name === 'Staff');
      assert.ok(staffRole);
      await wait(5200);
      await identity(
        base,
        `tenants/${tid}/invitations`,
        201,
        { email: staff.email, roleId: staffRole.id },
        pair.accessToken,
        { 'idempotency-key': 'inv-' + token() },
      );
      const iProof = await readProof();
      assert.ok(/^[\w-]{43}$/.test(iProof));
      secrets.push(iProof);
      const acc = await identity(
        second,
        'me/invitations/accept',
        200,
        { proof: iProof },
        staffPair.accessToken,
      );
      await identity(base, `tenants/${tid}/context`, 200, undefined, staffPair.accessToken);
      await wait(5200);
      await identity(
        base,
        `tenants/${tid}/members/${acc.data.membershipId}`,
        200,
        { status: 'SUSPENDED', version: 1 },
        pair.accessToken,
        {},
        'PATCH',
      );
      await identity(second, `tenants/${tid}/context`, 403, undefined, staffPair.accessToken);
      await wait(5200);
      console.log('PASS two-instance tenancy create/replay, invite/accept and immediate suspend');
      if (core) {
        const methods = await identity(
          second,
          `tenants/${tid}/payment-methods`,
          200,
          undefined,
          pair.accessToken,
        );
        const cash = methods.data.find((m) => m.name === 'Cash');
        assert.ok(cash);
        const cust = await identity(
          base,
          `tenants/${tid}/customers`,
          201,
          { code: 'CTR-C1', name: 'Container Buyer' },
          pair.accessToken,
          { 'idempotency-key': 'cc-' + token() },
        );
        const draft1 = await identity(
          base,
          `tenants/${tid}/invoices`,
          201,
          {
            partyId: cust.data.id,
            bookDate: '2026-12-01',
            lines: [{ description: 'Item', quantity: '1', unitPrice: '100', taxRate: '10' }],
          },
          pair.accessToken,
          { 'idempotency-key': 'ci1-' + token() },
        );
        await wait(5200);
        const issKey = 'iss-' + token();
        const issued = await identity(
          second,
          `tenants/${tid}/invoices/${draft1.data.id}/issue`,
          200,
          { version: 1 },
          pair.accessToken,
          { 'idempotency-key': issKey },
        );
        assert.equal(issued.data.formattedNumber, 'INV-1');
        assert.equal(issued.data.total, '110.00');
        const issReplay = await identity(
          base,
          `tenants/${tid}/invoices/${draft1.data.id}/issue`,
          200,
          { version: 1 },
          pair.accessToken,
          { 'idempotency-key': issKey },
        );
        assert.equal(issReplay.data.formattedNumber, 'INV-1');
        await identity(
          base,
          `tenants/${tid}/payments`,
          201,
          {
            partyId: cust.data.id,
            methodId: cash.id,
            direction: 'IN',
            bookDate: '2026-12-02',
            amount: '110.00',
            allocations: [{ invoiceId: draft1.data.id, amount: '110.00' }],
          },
          pair.accessToken,
          { 'idempotency-key': 'cp1-' + token() },
        );
        const tb = await identity(
          second,
          `tenants/${tid}/reports/trial-balance`,
          200,
          undefined,
          pair.accessToken,
        );
        assert.equal(tb.data.summary.balanced, true);
        assert.equal(tb.data.summary.totalDebit, '110.00');
        assert.equal(tb.data.summary.totalCredit, '110.00');
        await wait(5200);
        const draft2 = await identity(
          base,
          `tenants/${tid}/invoices`,
          201,
          {
            partyId: cust.data.id,
            bookDate: '2026-12-03',
            lines: [{ description: 'Item 2', quantity: '1', unitPrice: '50' }],
          },
          pair.accessToken,
          { 'idempotency-key': 'ci2-' + token() },
        );
        await identity(
          base,
          `tenants/${tid}/invoices/${draft2.data.id}/issue`,
          200,
          { version: 1 },
          pair.accessToken,
          { 'idempotency-key': 'iss2-' + token() },
        );
        const adv = await identity(
          second,
          `tenants/${tid}/payments`,
          201,
          {
            partyId: cust.data.id,
            methodId: cash.id,
            direction: 'IN',
            bookDate: '2026-12-03',
            amount: '100.00',
          },
          pair.accessToken,
          { 'idempotency-key': 'cp2-' + token() },
        );
        await wait(5200);
        const alloc = (host) =>
          fetch(`${host}/api/v1/tenants/${tid}/payments/${adv.data.id}/allocations`, {
            method: 'POST',
            headers: {
              'x-kf-client': 'mobile',
              'content-type': 'application/json',
              authorization: 'Bearer ' + pair.accessToken,
              'idempotency-key': 'al-' + token(),
            },
            body: JSON.stringify({
              bookDate: '2026-12-03',
              allocations: [{ invoiceId: draft2.data.id, amount: '50.00' }],
            }),
            signal: AbortSignal.timeout(4500),
          }).then(async (r) => {
            noSecrets(await r.text());
            return r.status;
          });
        const race = (await Promise.all([alloc(base), alloc(second)])).sort((a, b) => a - b);
        assert.deepEqual(race, [201, 409]);
        const inv2After = await identity(
          second,
          `tenants/${tid}/invoices/${draft2.data.id}`,
          200,
          undefined,
          pair.accessToken,
        );
        assert.equal(inv2After.data.status, 'PAID');
        assert.equal(inv2After.data.outstanding, '0.00');
        await wait(5200);
        console.log(
          'PASS two-instance core business invoice/issue/replay/payment/trial-balance and competing allocation',
        );
      }
    }
  }
  compose('stop', 'redis');
  await request(live, 200);
  await request('/health/ready', 503);
  await request(version, 503);
  await request(version, 503, { host: second });
  if (auth) await identity(second, 'me', 503, undefined, pair.accessToken);
  compose('start', 'redis');
  await ready();
  await ready(second);
  await wait(5200);
  await quota();
  console.log('PASS bounded Redis outage, reconnect and renewed quota');
  if (auth) {
    pair = await identity(base, 'auth/refresh', 200, { refreshToken: pair.refreshToken });
    secrets.push(pair.accessToken, pair.refreshToken);
  }
  compose('stop', 'postgres');
  await request(live, 200);
  await request('/health/ready', 503);
  if (auth) await identity(second, 'me', 503, undefined, pair.accessToken);
  compose('start', 'postgres');
  await ready();
  await ready(second);
  await isolation();
  if (auth) {
    await wait(5200);
    await identity(second, 'me', 200, undefined, pair.accessToken);
    await identity(base, 'auth/logout', 200, { refreshToken: pair.refreshToken });
    console.log('PASS identity recovery on both outages and authoritative logout');
  }
  assert.deepEqual([state(api), state(peer)], initial);
  noSecrets(docker('logs', peer));
  docker('stop', '-t', '15', peer);
  peer = undefined;
  compose('stop', 'api');
  const logs = compose('logs', 'api');
  noSecrets(logs);
  assert.match(logs, /Shutdown complete/);
  assert.equal(docker('inspect', '-f', '{{.State.ExitCode}}', api), '0');
  console.log('PASS PostgreSQL recovery, unchanged processes, safe logs and SIGTERM');
} finally {
  try {
    if (peer && /^[a-f0-9]{64}$/.test(peer)) docker('stop', '-t', '15', peer);
  } finally {
    compose('down', '--volumes');
    emptyProject();
    console.log('PASS removed only disposable project resources');
  }
}
