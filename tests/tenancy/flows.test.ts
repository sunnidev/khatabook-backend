import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config/env.ts';
import { createDatabase } from '../../src/infrastructure/database/database.ts';
import type { Notice } from '../../src/modules/auth/mail.ts';
import { secret } from '../../src/modules/auth/tokens.ts';
import { temporaryKeys } from '../helpers/keys.ts';

function fixture(name: string): string {
  const value = process.env[name];
  if (
    !value ||
    new URL(value).hostname !== '127.0.0.1' ||
    (name !== 'KF_AUTH_REDIS' && new URL(value).pathname !== '/khataflow_phase04_test')
  ) {
    throw Error('Run npm run test:tenancy');
  }
  return value;
}

const identityUrl = fixture('KF_AUTH_TEST');
const appUrl = fixture('KF_AUTH_APP');
const ownerUrl = fixture('KF_AUTH_OWNER');
const workerUrl = fixture('KF_WORKER_APP');
const redisUrl = fixture('KF_AUTH_REDIS');

const admin = new pg.Pool({ connectionString: ownerUrl });
const identityPool = new pg.Pool({ connectionString: identityUrl });
const appPool = new pg.Pool({ connectionString: appUrl });
const workerPool = new pg.Pool({ connectionString: workerUrl });
const keys = temporaryKeys();
const origin = keys.env.AUTH_WEB_ORIGIN;

const inbox: Notice[] = [];
let failNextMail = false;
let logs = '';
const logStream = new Writable({
  write(chunk: Buffer, _enc, cb) {
    logs += chunk.toString();
    cb();
  },
});

const baseEnv = {
  ...keys.env,
  NODE_ENV: 'test',
  DATABASE_URL: appUrl,
  IDENTITY_DATABASE_URL: identityUrl,
  REDIS_URL: redisUrl,
  RATE_LIMIT_MAX: '5000',
  AUTH_LOGIN_ATTEMPTS: '20',
  AUTH_HASH_CONCURRENCY: '4',
  DB_POOL_MAX: '10',
};

const app = buildApp(
  loadConfig(baseEnv),
  {
    mail: (n) => {
      if (failNextMail) {
        failNextMail = false;
        return Promise.reject(new Error('synthetic mail transport failure'));
      }
      inbox.push(n);
      return Promise.resolve();
    },
  },
  logStream,
);

const peer = buildApp(loadConfig(baseEnv), {
  mail: (n) => {
    inbox.push(n);
    return Promise.resolve();
  },
});

const pass = secret() + ' Ω ';
const mobile = { 'x-kf-client': 'mobile' };
const bearer = (token: string, extra: Record<string, string> = {}) => ({
  ...mobile,
  authorization: 'Bearer ' + token,
  ...extra,
});
let seq = 1;
const nextIp = () => {
  const n = seq++;
  return `198.51.${Math.floor(n / 250) % 255}.${(n % 250) + 1}`;
};
const randEmail = () => `u-${randomUUID()}@example.test`;
const randSlug = () => `biz-${randomUUID().slice(0, 12)}`;
const randKey = () => `idem-${randomUUID()}`;

interface Session {
  email: string;
  userId: string;
  accessToken: string;
  refreshToken: string;
  sessionId: string;
}

interface WebSession {
  email: string;
  cookie: string;
  csrfToken: string;
  accessCookie: string;
}

interface Business {
  id: string;
  slug: string;
  name: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
  currency: string;
  timezone: string;
  version: number;
  onboardingStatus: 'COMPLETE';
}

interface Role {
  id: string;
  name: string;
  system: boolean;
  archivedAt: string | null;
  permissions: string[];
}

interface Member {
  id: string;
  userId: string;
  email: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
  version: number;
  roles: { id: string; name: string }[];
}

interface Invitation {
  id: string;
  email: string;
  roleId: string;
  roleName: string;
  invitedById: string | null;
  status: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
}

async function inTenantAdmin<T>(
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('khata.tenant_id', $1, true)", [tenantId]);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function authPost(
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = mobile,
) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/' + path,
    headers,
    payload: body,
    remoteAddress: nextIp(),
  });
}

async function createUser(password = pass): Promise<Session> {
  const email = randEmail();
  const reg = await authPost('registrations', { email, password });
  expect(reg.statusCode, reg.body).toBe(200);
  const proof = [...inbox]
    .reverse()
    .find((n) => n.email === email && n.purpose === 'VERIFY')?.proof;
  if (!proof) throw Error('Missing verify proof');
  expect((await authPost('verifications', { proof })).statusCode).toBe(200);
  const login = await authPost('sessions', { email, password });
  expect(login.statusCode, login.body).toBe(200);
  const pair = login.json<{ accessToken: string; refreshToken: string; sessionId: string }>();
  const me = await app.inject({
    url: '/api/v1/me',
    headers: bearer(pair.accessToken),
    remoteAddress: nextIp(),
  });
  expect(me.statusCode).toBe(200);
  return { email, userId: me.json<{ userId: string }>().userId, ...pair };
}

async function loginWeb(email: string, password = pass): Promise<WebSession> {
  const boot = await app.inject({
    url: '/api/v1/auth/csrf',
    headers: { origin },
    remoteAddress: nextIp(),
  });
  expect(boot.statusCode).toBe(200);
  const bootCookie = boot.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const bootCsrf = boot.json<{ csrfToken: string }>().csrfToken;
  const r = await authPost(
    'sessions',
    { email, password },
    { origin, cookie: bootCookie, 'x-csrf-token': bootCsrf },
  );
  expect(r.statusCode, r.body).toBe(200);
  const accessCookie = r.cookies.find((c) => c.name === '__Host-kf-access')?.value ?? '';
  const stateCookie = r.cookies.find((c) => c.name === '__Host-kf-state')?.value ?? '';
  return {
    email,
    accessCookie,
    cookie: `__Host-kf-access=${accessCookie}; __Host-kf-state=${stateCookie}`,
    csrfToken: r.json<{ csrfToken: string }>().csrfToken,
  };
}

async function createTenant(
  user: Session,
  overrides: { name?: string; slug?: string; timezone?: string; currency?: string } = {},
  key = randKey(),
) {
  const payload = {
    name: overrides.name ?? 'Al-Madina Traders',
    slug: overrides.slug ?? randSlug(),
    ...(overrides.timezone ? { timezone: overrides.timezone } : {}),
    ...(overrides.currency ? { currency: overrides.currency } : {}),
  };
  return app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: bearer(user.accessToken, { 'idempotency-key': key }),
    payload,
    remoteAddress: nextIp(),
  });
}

async function mustCreateTenant(user: Session, name = 'Karachi Wholesale') {
  const r = await createTenant(user, { name });
  expect(r.statusCode, r.body).toBe(201);
  return r.json<{ data: Business }>().data;
}

async function getRoles(user: Session, tenantId: string, includeArchived = false): Promise<Role[]> {
  const r = await app.inject({
    url: `/api/v1/tenants/${tenantId}/roles${includeArchived ? '?includeArchived=true' : ''}`,
    headers: bearer(user.accessToken),
    remoteAddress: nextIp(),
  });
  expect(r.statusCode, r.body).toBe(200);
  return r.json<{ data: Role[] }>().data;
}

async function getMembers(user: Session, tenantId: string): Promise<Member[]> {
  const r = await app.inject({
    url: `/api/v1/tenants/${tenantId}/members`,
    headers: bearer(user.accessToken),
    remoteAddress: nextIp(),
  });
  expect(r.statusCode, r.body).toBe(200);
  return r.json<{ data: Member[] }>().data;
}

async function inviteAndAccept(
  inviter: Session,
  tenantId: string,
  invitee: Session,
  roleName: string,
) {
  const roles = await getRoles(inviter, tenantId);
  const role = roles.find((x) => x.name === roleName);
  if (!role) throw Error('Missing role ' + roleName);
  const before = inbox.length;
  const invRes = await app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenantId}/invitations`,
    headers: bearer(inviter.accessToken, { 'idempotency-key': randKey() }),
    payload: { email: invitee.email, roleId: role.id },
    remoteAddress: nextIp(),
  });
  expect(invRes.statusCode, invRes.body).toBe(201);
  const invitation = invRes.json<{ data: Invitation }>().data;
  const notice = inbox
    .slice(before)
    .find((n) => n.email === invitee.email && n.purpose === 'INVITE');
  if (!notice) throw Error('Missing INVITE notice');
  const accRes = await app.inject({
    method: 'POST',
    url: '/api/v1/me/invitations/accept',
    headers: bearer(invitee.accessToken),
    payload: { proof: notice.proof },
    remoteAddress: nextIp(),
  });
  expect(accRes.statusCode, accRes.body).toBe(200);
  return {
    invitation,
    proof: notice.proof,
    membershipId: accRes.json<{ data: { membershipId: string } }>().data.membershipId,
    role,
  };
}

beforeAll(async () => {
  await Promise.all([app.ready(), peer.ready()]);
  // Allow initial lazy Redis/PostgreSQL pool handshake to complete before tests run.
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await app.inject('/health/ready')).statusCode === 200) break;
    await new Promise((r) => setTimeout(r, 150));
  }
});

afterAll(async () => {
  await Promise.all([
    app.close(),
    peer.close(),
    admin.end(),
    identityPool.end(),
    appPool.end(),
    workerPool.end(),
  ]);
  keys.close();
});

describe('A. Direct database security and least-privilege boundaries (D-028)', () => {
  it('enforces exact 108 tenancy + 230 core-business + 25 mobile sync column/action pairs, 4 DELETEs, 4 EXECUTEs and preserves 53 kf_identity pairs', async () => {
    expect((await app.inject('/health/ready')).statusCode).toBe(200);

    // 1. Preserve exact 53 kf_identity pairs
    const idPairs = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.column_privileges
       WHERE grantee = 'kf_identity' AND table_schema = 'public'
         AND privilege_type IN ('SELECT','INSERT','UPDATE')`,
    );
    expect(idPairs.rows[0]?.n).toBe(53);

    // 2. Exact tenancy.sql (108) + core-business.sql (230) column/action pairs on kf_application
    //    (excluding local-grants.sql SELECT on tenants/parties)
    const appPairs = await admin.query<{
      table_name: string;
      column_name: string;
      privilege_type: string;
    }>(
      `SELECT table_name, column_name, privilege_type
       FROM information_schema.column_privileges
       WHERE grantee = 'kf_application' AND table_schema = 'public'
         AND privilege_type IN ('SELECT','INSERT','UPDATE')
         AND NOT (privilege_type = 'SELECT' AND table_name IN ('tenants','parties'))
       ORDER BY table_name, column_name, privilege_type`,
    );
    const tenancyTables = new Set([
      'audit_events',
      'invitations',
      'memberships',
      'operation_intents',
      'permissions',
      'role_assignments',
      'tenant_creation_intents',
      'tenant_grants',
      'tenant_roles',
      'tenant_settings',
      'tenants',
    ]);
    const coreTables = new Set([
      'accounts',
      'addresses',
      'allocations',
      'document_series',
      'expense_categories',
      'expenses',
      'invoice_lines',
      'invoices',
      'journal_lines',
      'journals',
      'outbox_events',
      'parties',
      'payment_methods',
      'payments',
    ]);
    expect(appPairs.rows.filter((r) => tenancyTables.has(r.table_name))).toHaveLength(108);
    expect(appPairs.rows.filter((r) => coreTables.has(r.table_name))).toHaveLength(230);
    const syncTables = new Set(['sync_heads', 'sync_party_changes', 'sync_installations']);
    const inherited = appPairs.rows.filter((r) => !syncTables.has(r.table_name));
    const sync = appPairs.rows.filter((r) => syncTables.has(r.table_name));
    expect(inherited).toHaveLength(338);
    expect(sync).toHaveLength(25);
    expect(sync.filter((r) => r.privilege_type === 'SELECT')).toHaveLength(19);
    expect(
      sync.filter((r) => r.privilege_type === 'INSERT' && r.table_name === 'sync_installations'),
    ).toHaveLength(6);
    expect(appPairs.rows).toHaveLength(363);
    // Verify the +3 delta for invitations.invited_by_id
    expect(
      appPairs.rows
        .filter((r) => r.table_name === 'invitations' && r.column_name === 'invited_by_id')
        .map((r) => r.privilege_type)
        .sort(),
    ).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    // Zero grants on sensitive/platform/later-phase tables
    const forbiddenTables = [
      'users',
      'challenges',
      'devices',
      'sessions',
      'refresh_verifiers',
      'platform_roles',
      'platform_grants',
      'platform_assignments',
      'platform_audit',
      'file_assets',
      'export_requests',
      'deliveries',
      'inbox_items',
    ];
    expect(appPairs.rows.filter((r) => forbiddenTables.includes(r.table_name))).toHaveLength(0);

    // 3. Exact 4 DELETE grants on kf_application (2 tenancy + 2 draft-only invoice DELETEs)
    const deletes = await admin.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.table_privileges
       WHERE grantee = 'kf_application' AND table_schema = 'public' AND privilege_type = 'DELETE'
       ORDER BY table_name`,
    );
    expect(deletes.rows.map((r) => r.table_name)).toEqual([
      'invoice_lines',
      'invoices',
      'role_assignments',
      'tenant_grants',
    ]);

    // 4. Exact 4 SECURITY DEFINER lookup functions with pg_temp last, PUBLIC revoked, only kf_application EXECUTE
    const fns = [
      'kf_list_user_memberships(uuid)',
      'kf_find_invitation_by_digest(text)',
      'kf_lookup_tenant_member_emails(uuid)',
      'kf_lookup_tenant_creation_intent(uuid,text)',
    ];
    const fnRows = await admin.query<{
      sig: string;
      owner: string;
      secdef: boolean;
      config: string[];
      pub_exec: boolean;
      app_exec: boolean;
      id_exec: boolean;
      wk_exec: boolean;
    }>(
      `SELECT p.oid::regprocedure::text AS sig,
              pg_get_userbyid(p.proowner) AS owner,
              p.prosecdef AS secdef,
              p.proconfig AS config,
              has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
              has_function_privilege('kf_application', p.oid, 'EXECUTE') AS app_exec,
              has_function_privilege('kf_identity', p.oid, 'EXECUTE') AS id_exec,
              has_function_privilege('kf_worker', p.oid, 'EXECUTE') AS wk_exec
       FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace
         AND p.proname IN (
           'kf_list_user_memberships',
           'kf_find_invitation_by_digest',
           'kf_lookup_tenant_member_emails',
           'kf_lookup_tenant_creation_intent'
         )
       ORDER BY p.proname`,
    );
    expect(fnRows.rows).toHaveLength(4);
    for (const fn of fnRows.rows) {
      expect(fns).toContain(fn.sig);
      expect(fn.owner).toBe('kf_migrator');
      expect(fn.secdef).toBe(true);
      expect(fn.config).toContain('search_path=pg_catalog, public, pg_temp');
      expect(fn.pub_exec).toBe(false);
      expect(fn.app_exec).toBe(true);
      expect(fn.id_exec).toBe(false);
      expect(fn.wk_exec).toBe(false);
    }

    // 5. All 27 RLS tables remain forced
    const rls = await admin.query<{ n: number; all_forced: boolean }>(
      `SELECT count(*)::int AS n, bool_and(relforcerowsecurity) AS all_forced
       FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity`,
    );
    expect(rls.rows[0]).toEqual({ n: 30, all_forced: true });
    const original = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_class
       WHERE relnamespace = 'public'::regnamespace AND relrowsecurity AND relforcerowsecurity
         AND relname NOT IN ('sync_installations','sync_heads','sync_party_changes')`,
    );
    expect(original.rows[0]?.n).toBe(27);
  });

  it('rejects direct credential, intent, role-escalation, wrong-scope and cross-tenant DB calls', async () => {
    const owner = await createUser();
    const biz = await mustCreateTenant(owner, 'Direct DB Alpha');

    for (const sql of [
      'SELECT email FROM users',
      'SELECT password_hash FROM users',
      'SELECT digest FROM challenges',
      'SELECT digest FROM refresh_verifiers',
      'SELECT * FROM tenant_creation_intents',
      'SELECT client_key FROM tenant_creation_intents',
      "UPDATE tenant_creation_intents SET client_key = 'hacked123'",
      'DELETE FROM tenant_creation_intents',
      'SET ROLE kf_migrator',
      'SET ROLE kf_identity',
      "UPDATE tenants SET status = 'SUSPENDED'",
      "UPDATE tenant_settings SET currency = 'USD'",
      'DELETE FROM tenants',
      'DELETE FROM audit_events',
    ]) {
      await expect(appPool.query(sql), sql).rejects.toMatchObject({ code: '42501' });
    }

    // kf_identity and kf_worker cannot execute lookup functions
    for (const pool of [identityPool, workerPool]) {
      await expect(
        pool.query('SELECT * FROM public.kf_list_user_memberships($1::uuid)', [owner.userId]),
      ).rejects.toMatchObject({ code: '42501' });
    }

    // Setting khata.lookup_user_id manually as kf_application yields 0 rows (policy is TO kf_migrator)
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('khata.lookup_user_id', $1, true)", [owner.userId]);
      expect((await client.query('SELECT id FROM memberships')).rowCount).toBe(0);
      await client.query('ROLLBACK');

      // Calling lookup functions restores GUCs to empty
      await client.query('BEGIN');
      await client.query('SELECT * FROM public.kf_list_user_memberships($1::uuid)', [owner.userId]);
      const guc = await client.query<{ u: string | null; d: string | null }>(
        "SELECT nullif(current_setting('khata.lookup_user_id', true), '') AS u, nullif(current_setting('khata.lookup_invite_digest', true), '') AS d",
      );
      expect(guc.rows[0]).toEqual({ u: null, d: null });
      await client.query('ROLLBACK');

      // Calling 3 unscoped lookups while khata.tenant_id is set fails with 42501
      await client.query('BEGIN');
      await client.query("SELECT set_config('khata.tenant_id', $1, true)", [biz.id]);
      for (const q of [
        ['SELECT * FROM public.kf_list_user_memberships($1::uuid)', [owner.userId]],
        ['SELECT * FROM public.kf_find_invitation_by_digest($1::text)', ['a'.repeat(43)]],
        [
          'SELECT * FROM public.kf_lookup_tenant_creation_intent($1::uuid, $2::text)',
          [owner.userId, 'idem-12345678'],
        ],
      ] as const) {
        await client.query('SAVEPOINT sp');
        await expect(client.query(q[0], [...q[1]])).rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK TO SAVEPOINT sp');
      }
      // Wrong tenantId on kf_lookup_tenant_member_emails fails 42501
      await client.query('SAVEPOINT sp2');
      await expect(
        client.query('SELECT * FROM public.kf_lookup_tenant_member_emails($1::uuid)', [
          randomUUID(),
        ]),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO SAVEPOINT sp2');

      // Cross-tenant direct INSERT fails RLS / FK
      const otherBiz = await mustCreateTenant(owner, 'Direct DB Beta');
      await client.query('SAVEPOINT sp3');
      await expect(
        client.query(
          "INSERT INTO memberships(tenant_id, user_id, status) VALUES ($1::uuid, $2::uuid, 'ACTIVE')",
          [otherBiz.id, owner.userId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO SAVEPOINT sp3');

      // PLATFORM permission cannot be inserted into tenant_grants (composite FK (id, scope))
      const platPerm = await admin.query<{ id: string }>(
        "SELECT id FROM permissions WHERE scope = 'PLATFORM' LIMIT 1",
      );
      const staffRole = await client.query<{ id: string }>(
        "SELECT id FROM tenant_roles WHERE name = 'Staff' LIMIT 1",
      );
      await client.query('SAVEPOINT sp4');
      await expect(
        client.query(
          "INSERT INTO tenant_grants(tenant_id, role_id, permission_id, scope) VALUES ($1::uuid, $2::uuid, $3::uuid, 'TENANT')",
          [biz.id, staffRole.rows[0]?.id, platPerm.rows[0]?.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });
      await client.query('ROLLBACK TO SAVEPOINT sp4');
      await client.query('ROLLBACK');

      // Outside tenant transaction, kf_lookup_tenant_member_emails fails 42501
      await expect(
        client.query('SELECT * FROM public.kf_lookup_tenant_member_emails($1::uuid)', [biz.id]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      client.release();
    }

    // verify() fails readiness if a column-level SELECT is granted on tenant_creation_intents
    await admin.query(
      'GRANT SELECT (client_key) ON public.tenant_creation_intents TO kf_application',
    );
    try {
      expect((await app.inject('/health/ready')).statusCode).toBe(503);
    } finally {
      await admin.query(
        'REVOKE SELECT (client_key) ON public.tenant_creation_intents FROM kf_application',
      );
    }
    expect((await app.inject('/health/ready')).statusCode).toBe(200);
  });

  it('prevents pooled connection context leakage across sequential, rolled-back and concurrent runs', async () => {
    const owner = await createUser();
    const a = await mustCreateTenant(owner, 'Pool Alpha');
    const b = await mustCreateTenant(owner, 'Pool Beta');
    const single = createDatabase(loadConfig({ ...baseEnv, DB_POOL_MAX: '1' }), () => {});
    try {
      const seenA = await single.withTenant({ tenantId: a.id }, (tx) =>
        tx.tenant.findMany({ select: { id: true } }),
      );
      expect(seenA).toEqual([{ id: a.id }]);
      await expect(
        single.withTenant({ tenantId: a.id }, () => Promise.reject(new Error('force rollback'))),
      ).rejects.toThrow('force rollback');
      expect(await single.ready()).toBe(true);
      const seenB = await single.withTenant({ tenantId: b.id }, (tx) =>
        tx.tenant.findMany({ select: { id: true } }),
      );
      expect(seenB).toEqual([{ id: b.id }]);
      const concurrent = await Promise.all([
        single.withTenant({ tenantId: a.id }, (tx) => tx.tenant.findMany({ select: { id: true } })),
        single.withTenant({ tenantId: b.id }, (tx) => tx.tenant.findMany({ select: { id: true } })),
        single.withTenant({ tenantId: a.id }, (tx) => tx.tenant.findMany({ select: { id: true } })),
      ]);
      expect(concurrent).toEqual([[{ id: a.id }], [{ id: b.id }], [{ id: a.id }]]);
    } finally {
      await single.close();
    }
  });
});

describe('B. Business bootstrap and durable idempotency (API-013)', () => {
  it('bootstraps tenant atomically with defaults, 4 roles, owner membership and audit', async () => {
    const user = await createUser();
    const key = randKey();
    const slug = randSlug();
    const res = await createTenant(user, { name: 'Lahore Electronics', slug }, key);
    expect(res.statusCode, res.body).toBe(201);
    const biz = res.json<{ data: Business }>().data;
    expect(res.headers.location).toBe(`/api/v1/tenants/${biz.id}/business`);
    expect(res.headers['idempotency-replayed']).toBeUndefined();
    expect(biz).toMatchObject({
      name: 'Lahore Electronics',
      slug,
      status: 'ACTIVE',
      currency: 'PKR',
      timezone: 'Asia/Karachi',
      version: 1,
      onboardingStatus: 'COMPLETE',
    });

    const roles = await getRoles(user, biz.id);
    expect(roles.map((r) => `${r.name}:${r.permissions.length}`).sort()).toEqual([
      'Business Admin:34',
      'Business Owner:39',
      'Manager:19',
      'Staff:8',
    ]);

    // Same key + same payload replays 200 with Idempotency-Replayed: true
    const replay = await createTenant(user, { name: 'Lahore Electronics', slug }, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.json<{ data: Business }>().data.id).toBe(biz.id);

    // Same key + different payload -> 409
    const conflict = await createTenant(user, { name: 'Other Name', slug }, key);
    expect(conflict.statusCode).toBe(409);

    // Same slug with different user -> 409 without leaking tenant ID
    const other = await createUser();
    const dupSlug = await createTenant(other, { name: 'Copy', slug });
    expect(dupSlug.statusCode).toBe(409);
    expect(dupSlug.body).not.toContain(biz.id);

    // Reject missing Idempotency-Key, bad currency, bad timezone, mass assignment
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/tenants',
          headers: bearer(user.accessToken),
          payload: { name: 'No Key', slug: randSlug() },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(400);
    expect((await createTenant(user, { currency: 'USD' })).statusCode).toBe(400);
    expect((await createTenant(user, { timezone: 'Mars/Phobos' })).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/tenants',
          headers: bearer(user.accessToken, { 'idempotency-key': randKey() }),
          payload: {
            name: 'Injected',
            slug: randSlug(),
            status: 'SUSPENDED',
            tenantId: randomUUID(),
          },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(400);
  });

  it('rolls back completely when audit write fails and allows safe retry with the same key', async () => {
    const user = await createUser();
    const key = randKey();
    const slug = randSlug();
    await admin.query(
      "ALTER TABLE audit_events ADD CONSTRAINT fixture_deny_tc CHECK (action <> 'TENANT_CREATED') NOT VALID",
    );
    try {
      const failed = await createTenant(user, { name: 'Rollback Mart', slug }, key);
      expect([500, 503]).toContain(failed.statusCode);
      expect(
        (await admin.query('SELECT id FROM tenant_creation_intents WHERE client_key = $1', [key]))
          .rowCount,
      ).toBe(0);
    } finally {
      await admin.query('ALTER TABLE audit_events DROP CONSTRAINT fixture_deny_tc');
    }
    const retried = await createTenant(user, { name: 'Rollback Mart', slug }, key);
    expect(retried.statusCode).toBe(201);
  });

  it('handles concurrent identical creation safely and revalidates authority on replay', async () => {
    const user = await createUser();
    const key = randKey();
    const slug = randSlug();
    const results = await Promise.all([
      createTenant(user, { name: 'Race Shop', slug }, key),
      createTenant(user, { name: 'Race Shop', slug }, key),
      createTenant(user, { name: 'Race Shop', slug }, key),
    ]);
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 200, 201]);
    const ids = new Set(results.map((r) => r.json<{ data: Business }>().data.id));
    expect(ids.size).toBe(1);
    const tenantId = [...ids][0] ?? '';

    // Suspend membership -> replay returns 403 and does NOT restore membership or recreate tenant
    await inTenantAdmin(tenantId, (c) =>
      c.query("UPDATE memberships SET status = 'SUSPENDED' WHERE user_id = $1", [user.userId]),
    );
    expect((await createTenant(user, { name: 'Race Shop', slug }, key)).statusCode).toBe(403);

    // Revoke membership -> replay returns 404 and does NOT recreate tenant
    await inTenantAdmin(tenantId, (c) =>
      c.query("UPDATE memberships SET status = 'REVOKED' WHERE user_id = $1", [user.userId]),
    );
    expect((await createTenant(user, { name: 'Race Shop', slug }, key)).statusCode).toBe(404);
    expect(
      (
        await admin.query(
          'SELECT id FROM tenant_creation_intents WHERE user_id = $1 AND client_key = $2',
          [user.userId, key],
        )
      ).rowCount,
    ).toBe(1);
  });

  it('rejects disabled and platform-assigned users from creating businesses', async () => {
    const disabled = await createUser();
    await admin.query('UPDATE users SET disabled_at = now() WHERE id = $1', [disabled.userId]);
    expect((await createTenant(disabled)).statusCode).toBe(401);

    const plat = await createUser();
    const superRole = await admin.query<{ id: string }>(
      "SELECT id FROM platform_roles WHERE name = 'Super Admin'",
    );
    await admin.query('INSERT INTO platform_assignments(user_id, role_id) VALUES ($1, $2)', [
      plat.userId,
      superRole.rows[0]?.id,
    ]);
    expect((await createTenant(plat)).statusCode).toBe(401);
  });
});

describe('C. Multi-tenancy, discovery, switching and business management (API-014..017)', () => {
  it('isolates overlapping users across businesses, supports stateless switching and rejects stale versions', async () => {
    const alice = await createUser();
    const bob = await createUser();
    const mallory = await createUser();
    const bizA = await mustCreateTenant(alice, 'Alice Goods');
    const bizB = await mustCreateTenant(bob, 'Bob Textiles');
    await inviteAndAccept(bob, bizB.id, alice, 'Staff');

    // Verify JWT carries no tenantId or role claims
    const jwtPayload = JSON.parse(
      Buffer.from(alice.accessToken.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(jwtPayload).not.toHaveProperty('tenantId');
    expect(jwtPayload).not.toHaveProperty('role');
    expect(jwtPayload).not.toHaveProperty('roles');

    // Alice sees A (Owner) and B (Staff); Mallory sees none
    const aliceList = await app.inject({
      url: '/api/v1/me/memberships',
      headers: bearer(alice.accessToken),
      remoteAddress: nextIp(),
    });
    expect(aliceList.statusCode).toBe(200);
    const items = aliceList.json<{
      data: { tenantId: string; roles: string[]; selectable: boolean }[];
    }>().data;
    expect(items.map((i) => `${i.tenantId}:${i.roles.join(',')}:${i.selectable}`).sort()).toEqual(
      [`${bizA.id}:Business Owner:true`, `${bizB.id}:Staff:true`].sort(),
    );

    // Concurrent independent context checks on A and B never contaminate each other
    const [ctxA, ctxB] = await Promise.all([
      app.inject({
        url: `/api/v1/tenants/${bizA.id}/context`,
        headers: bearer(alice.accessToken),
        remoteAddress: nextIp(),
      }),
      app.inject({
        url: `/api/v1/tenants/${bizB.id}/context`,
        headers: bearer(alice.accessToken),
        remoteAddress: nextIp(),
      }),
    ]);
    expect(ctxA.statusCode).toBe(200);
    expect(ctxB.statusCode).toBe(200);
    expect(ctxA.json<{ data: { permissions: string[] } }>().data.permissions).toHaveLength(39);
    expect(ctxB.json<{ data: { permissions: string[] } }>().data.permissions).toEqual([
      'business.read',
      'business.switch',
      'customers.read',
      'expenses.read',
      'invoices.create',
      'invoices.read',
      'payments.read',
      'suppliers.read',
    ]);

    // Mallory gets 404 on both tenants and writes NO audit rows
    const beforeAudit = await inTenantAdmin(bizA.id, (c) =>
      c.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1', [
        bizA.id,
      ]),
    );
    expect(beforeAudit.rows[0]?.n).toBeGreaterThanOrEqual(2);
    expect(
      (
        await app.inject({
          url: `/api/v1/tenants/${bizA.id}/business`,
          headers: bearer(mallory.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          url: `/api/v1/tenants/${bizA.id}/context`,
          headers: bearer(mallory.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(404);
    const afterAudit = await inTenantAdmin(bizA.id, (c) =>
      c.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1', [
        bizA.id,
      ]),
    );
    expect(afterAudit.rows[0]?.n).toBe(beforeAudit.rows[0]?.n);

    // Alice can update A with version=1, stale version=1 -> 409, Staff cannot update B -> 403
    const upd = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenants/${bizA.id}/business`,
      headers: bearer(alice.accessToken),
      payload: { name: 'Alice Goods Pvt', timezone: 'UTC', version: 1 },
      remoteAddress: nextIp(),
    });
    expect(upd.statusCode).toBe(200);
    expect(upd.json<{ data: Business }>().data).toMatchObject({
      name: 'Alice Goods Pvt',
      timezone: 'UTC',
      version: 2,
    });
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${bizA.id}/business`,
          headers: bearer(alice.accessToken),
          payload: { name: 'Stale', version: 1 },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${bizA.id}/business`,
          headers: bearer(alice.accessToken),
          payload: { version: 2 },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${bizB.id}/business`,
          headers: bearer(alice.accessToken),
          payload: { name: 'Unauthorized', version: 1 },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);

    // Suspended tenant returns 403 to member, 404 to non-member, selectable=false in discovery
    await inTenantAdmin(bizA.id, (c) =>
      c.query("UPDATE tenants SET status = 'SUSPENDED' WHERE id = $1", [bizA.id]),
    );
    expect(
      (
        await app.inject({
          url: `/api/v1/tenants/${bizA.id}/business`,
          headers: bearer(alice.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: `/api/v1/tenants/${bizA.id}/business`,
          headers: bearer(mallory.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(404);
    const afterSuspend = await app.inject({
      url: '/api/v1/me/memberships',
      headers: bearer(alice.accessToken),
      remoteAddress: nextIp(),
    });
    const entryA = afterSuspend
      .json<{ data: { tenantId: string; selectable: boolean; availableActions: string[] }[] }>()
      .data.find((x) => x.tenantId === bizA.id);
    expect(entryA).toMatchObject({ selectable: false, availableActions: [] });
  });
});

describe('D. RBAC, custom roles, ceiling and concurrency (API-023..026)', () => {
  it('enforces grantor-subset ceiling, owner immutability, reserved permission denial and idempotent creation', async () => {
    const owner = await createUser();
    const adminUser = await createUser();
    const outsider = await createUser();
    const biz = await mustCreateTenant(owner, 'RBAC Co');
    await inviteAndAccept(owner, biz.id, adminUser, 'Business Admin');

    // Admin has 34 permissions (delegableByCaller=true for 34, false for 5)
    const permsRes = await app.inject({
      url: `/api/v1/tenants/${biz.id}/permissions`,
      headers: bearer(adminUser.accessToken),
      remoteAddress: nextIp(),
    });
    expect(permsRes.statusCode).toBe(200);
    const perms = permsRes.json<{ data: { code: string; delegableByCaller: boolean }[] }>().data;
    expect(perms).toHaveLength(39);
    expect(perms.filter((p) => p.delegableByCaller)).toHaveLength(34);

    // Admin denied roles.manage and audit.read by default
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/tenants/${biz.id}/roles`,
          headers: bearer(adminUser.accessToken, { 'idempotency-key': randKey() }),
          payload: { name: 'Cashier', permissions: ['business.read'] },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: `/api/v1/tenants/${biz.id}/audit`,
          headers: bearer(adminUser.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);

    // Owner creates custom role with idempotency
    const key = randKey();
    const created = await app.inject({
      method: 'POST',
      url: `/api/v1/tenants/${biz.id}/roles`,
      headers: bearer(owner.accessToken, { 'idempotency-key': key }),
      payload: { name: 'Auditor', permissions: ['business.read', 'business.switch', 'audit.read'] },
      remoteAddress: nextIp(),
    });
    expect(created.statusCode).toBe(201);
    const auditor = created.json<{ data: Role }>().data;
    const replay = await app.inject({
      method: 'POST',
      url: `/api/v1/tenants/${biz.id}/roles`,
      headers: bearer(owner.accessToken, { 'idempotency-key': key }),
      payload: { name: 'Auditor', permissions: ['audit.read', 'business.read', 'business.switch'] },
      remoteAddress: nextIp(),
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.json<{ data: Role }>().data.id).toBe(auditor.id);

    // Candidate, reserved, excluded, unknown, and PLATFORM permissions rejected with 400
    for (const bad of [
      'invoices.export',
      'invoices.share',
      'expenses.attach',
      'reports.export',
      'billing.read',
      'platform.tenants.read',
      'unknown.code',
      'party.view',
    ]) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/tenants/${biz.id}/roles`,
            headers: bearer(owner.accessToken, { 'idempotency-key': randKey() }),
            payload: { name: 'Bad ' + bad, permissions: [bad] },
            remoteAddress: nextIp(),
          })
        ).statusCode,
      ).toBe(400);
    }

    // Non-member trying to create "Business Owner" gets 404 (not 403)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/tenants/${biz.id}/roles`,
          headers: bearer(outsider.accessToken, { 'idempotency-key': randKey() }),
          payload: { name: 'Business Owner', permissions: [] },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(404);

    // Owner cannot create/edit/archive Business Owner or rename/archive system roles
    const roles = await getRoles(owner, biz.id);
    const ownerRole = roles.find((r) => r.name === 'Business Owner')!;
    const staffRole = roles.find((r) => r.name === 'Staff')!;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/tenants/${biz.id}/roles`,
          headers: bearer(owner.accessToken, { 'idempotency-key': randKey() }),
          payload: { name: 'business owner', permissions: ['business.read'] },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${biz.id}/roles/${ownerRole.id}`,
          headers: bearer(owner.accessToken),
          payload: { permissions: ['business.read'] },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${biz.id}/roles/${staffRole.id}`,
          headers: bearer(owner.accessToken),
          payload: { archive: true },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${biz.id}/roles/${auditor.id}`,
          headers: bearer(owner.accessToken),
          payload: { name: 'Business Owner' },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);

    // Grant Admin a role containing roles.manage (without audit.read): still cannot grant audit.read or edit Auditor
    const roleMgrRes = await app.inject({
      method: 'POST',
      url: `/api/v1/tenants/${biz.id}/roles`,
      headers: bearer(owner.accessToken, { 'idempotency-key': randKey() }),
      payload: { name: 'Role Manager', permissions: ['roles.manage'] },
      remoteAddress: nextIp(),
    });
    const roleMgr = roleMgrRes.json<{ data: Role }>().data;
    const adminMember = (await getMembers(owner, biz.id)).find(
      (m) => m.userId === adminUser.userId,
    )!;
    const adminRole = roles.find((r) => r.name === 'Business Admin')!;
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${biz.id}/members/${adminMember.id}`,
          headers: bearer(owner.accessToken),
          payload: { roleIds: [adminRole.id, roleMgr.id], version: adminMember.version },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/tenants/${biz.id}/roles`,
          headers: bearer(adminUser.accessToken, { 'idempotency-key': randKey() }),
          payload: { name: 'Escalate', permissions: ['audit.read'] },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${biz.id}/roles/${auditor.id}`,
          headers: bearer(adminUser.accessToken),
          payload: { name: 'Hijack' },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);
    // Cannot archive an assigned custom role (409)
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${biz.id}/roles/${roleMgr.id}`,
          headers: bearer(owner.accessToken),
          payload: { archive: true },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(409);

    // Concurrent PATCH on same custom role (Optional Decision A: Serializable + FOR UPDATE + retry)
    const patchRace = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/api/v1/tenants/${biz.id}/roles/${auditor.id}`,
        headers: bearer(owner.accessToken),
        payload: { permissions: ['business.read', 'audit.read'] },
        remoteAddress: nextIp(),
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/v1/tenants/${biz.id}/roles/${auditor.id}`,
        headers: bearer(owner.accessToken),
        payload: { permissions: ['business.read', 'business.switch'] },
        remoteAddress: nextIp(),
      }),
    ]);
    for (const r of patchRace) expect([200, 409]).toContain(r.statusCode);
    expect(patchRace.some((r) => r.statusCode === 200)).toBe(true);
    const finalAuditor = (await getRoles(owner, biz.id)).find((r) => r.id === auditor.id)!;
    expect(
      JSON.stringify(finalAuditor.permissions) ===
        JSON.stringify(['audit.read', 'business.read']) ||
        JSON.stringify(finalAuditor.permissions) ===
          JSON.stringify(['business.read', 'business.switch']),
    ).toBe(true);
  });
});

describe('E. Memberships, lifecycle and transactional last-owner invariant (API-021, P08-01, API-022)', () => {
  it('enforces member listing, email projection, self-mutation denial, owner protection and cross-tenant isolation', async () => {
    const owner = await createUser();
    const adminUser = await createUser();
    const staffUser = await createUser();
    const bizA = await mustCreateTenant(owner, 'Members A');
    const bizB = await mustCreateTenant(owner, 'Members B');
    await inviteAndAccept(owner, bizA.id, adminUser, 'Business Admin');
    const staffA = await inviteAndAccept(owner, bizA.id, staffUser, 'Staff');
    await inviteAndAccept(owner, bizB.id, staffUser, 'Staff');

    const members = await getMembers(owner, bizA.id);
    const ownerMem = members.find((m) => m.userId === owner.userId)!;
    const adminMem = members.find((m) => m.userId === adminUser.userId)!;
    const staffMem = members.find((m) => m.userId === staffUser.userId)!;

    // Single member detail + search filter + no credential fields
    const search = await app.inject({
      url: `/api/v1/tenants/${bizA.id}/members?search=${encodeURIComponent(staffUser.email.slice(0, 12))}`,
      headers: bearer(adminUser.accessToken),
      remoteAddress: nextIp(),
    });
    expect(search.statusCode).toBe(200);
    expect(search.json<{ data: Member[] }>().data.map((m) => m.id)).toEqual([staffA.membershipId]);
    expect(search.body).not.toMatch(/password_hash|passwordHash|refresh/);

    const detail = await app.inject({
      url: `/api/v1/tenants/${bizA.id}/members/${staffMem.id}`,
      headers: bearer(adminUser.accessToken),
      remoteAddress: nextIp(),
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json<{ data: Member }>().data.email).toBe(staffUser.email);

    // Self-mutation denied
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${bizA.id}/members/${ownerMem.id}`,
          headers: bearer(owner.accessToken),
          payload: { status: 'SUSPENDED', version: ownerMem.version },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);

    // Admin cannot modify Owner
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${bizA.id}/members/${ownerMem.id}`,
          headers: bearer(adminUser.accessToken),
          payload: { status: 'SUSPENDED', version: ownerMem.version },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);

    // Owner cannot assign Business Owner via generic PATCH /members (403)
    const rolesA = await getRoles(owner, bizA.id);
    const ownerRoleA = rolesA.find((r) => r.name === 'Business Owner')!;
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${bizA.id}/members/${staffMem.id}`,
          headers: bearer(owner.accessToken),
          payload: { roleIds: [ownerRoleA.id], version: staffMem.version },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);

    // Admin cannot assign a role above ceiling (Auditor with audit.read)
    const auditor = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/tenants/${bizA.id}/roles`,
        headers: bearer(owner.accessToken, { 'idempotency-key': randKey() }),
        payload: { name: 'Auditor', permissions: ['audit.read'] },
        remoteAddress: nextIp(),
      })
    ).json<{ data: Role }>().data;
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${bizA.id}/members/${staffMem.id}`,
          headers: bearer(adminUser.accessToken),
          payload: { roleIds: [auditor.id], version: staffMem.version },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);

    // Suspend -> immediate 403 on A, still 200 on B; reactivate -> 200; revoke -> 404 on A, cannot reactivate via PATCH (409)
    const susp = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenants/${bizA.id}/members/${staffMem.id}`,
      headers: bearer(adminUser.accessToken),
      payload: { status: 'SUSPENDED', version: staffMem.version },
      remoteAddress: nextIp(),
    });
    expect(susp.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          url: `/api/v1/tenants/${bizA.id}/context`,
          headers: bearer(staffUser.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          url: `/api/v1/tenants/${bizB.id}/context`,
          headers: bearer(staffUser.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(200);
    const react = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenants/${bizA.id}/members/${staffMem.id}`,
      headers: bearer(adminUser.accessToken),
      payload: { status: 'ACTIVE', version: susp.json<{ data: Member }>().data.version },
      remoteAddress: nextIp(),
    });
    expect(react.statusCode).toBe(200);
    const rev = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenants/${bizA.id}/members/${staffMem.id}`,
      headers: bearer(adminUser.accessToken),
      payload: { status: 'REVOKED', version: react.json<{ data: Member }>().data.version },
      remoteAddress: nextIp(),
    });
    expect(rev.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          url: `/api/v1/tenants/${bizA.id}/context`,
          headers: bearer(staffUser.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${bizA.id}/members/${staffMem.id}`,
          headers: bearer(owner.accessToken),
          payload: { status: 'ACTIVE', version: rev.json<{ data: Member }>().data.version },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(409);
    // Global account and Biz B membership remain intact
    expect(
      (
        await app.inject({
          url: '/api/v1/me',
          headers: bearer(staffUser.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          url: `/api/v1/tenants/${bizB.id}/context`,
          headers: bearer(staffUser.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(200);
    // Cross-tenant role ID rejected with 400
    const rolesB = await getRoles(owner, bizB.id);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/v1/tenants/${bizA.id}/members/${adminMem.id}`,
          headers: bearer(owner.accessToken),
          payload: { roleIds: [rolesB[0]?.id], version: adminMem.version },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(400);
  });

  it('protects the last active owner when two owners race to suspend each other', async () => {
    const owner1 = await createUser();
    const owner2 = await createUser();
    const biz = await mustCreateTenant(owner1, 'Dual Owner Co');
    const roles = await getRoles(owner1, biz.id);
    const ownerRole = roles.find((r) => r.name === 'Business Owner')!;

    // Provision second owner via privileged migration role (since HTTP forbids generic owner assignment)
    await inTenantAdmin(biz.id, async (c) => {
      const ins = await c.query<{ id: string }>(
        "INSERT INTO memberships(tenant_id, user_id, status) VALUES ($1, $2, 'ACTIVE') RETURNING id",
        [biz.id, owner2.userId],
      );
      await c.query(
        'INSERT INTO role_assignments(tenant_id, membership_id, role_id) VALUES ($1, $2, $3)',
        [biz.id, ins.rows[0]?.id, ownerRole.id],
      );
    });

    const members = await getMembers(owner1, biz.id);
    const m1 = members.find((m) => m.userId === owner1.userId)!;
    const m2 = members.find((m) => m.userId === owner2.userId)!;

    const race = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/api/v1/tenants/${biz.id}/members/${m2.id}`,
        headers: bearer(owner1.accessToken),
        payload: { status: 'SUSPENDED', version: m2.version },
        remoteAddress: nextIp(),
      }),
      app.inject({
        method: 'PATCH',
        url: `/api/v1/tenants/${biz.id}/members/${m1.id}`,
        headers: bearer(owner2.accessToken),
        payload: { status: 'SUSPENDED', version: m1.version },
        remoteAddress: nextIp(),
      }),
    ]);
    expect(race.filter((r) => r.statusCode === 200)).toHaveLength(1);
    const loser = race.find((r) => r.statusCode !== 200);
    expect([403, 409]).toContain(loser?.statusCode);

    const activeOwners = await inTenantAdmin(biz.id, (c) =>
      c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM memberships m
         JOIN role_assignments ra ON ra.tenant_id = m.tenant_id AND ra.membership_id = m.id
         JOIN tenant_roles tr ON tr.tenant_id = ra.tenant_id AND tr.id = ra.role_id
         WHERE m.tenant_id = $1 AND m.status = 'ACTIVE' AND tr.name = 'Business Owner'`,
        [biz.id],
      ),
    );
    expect(activeOwners.rows[0]?.n).toBe(1);
  });
});

describe('F. Staff invitations, 11-point revalidation and concurrency (API-018..020, P08-02..03)', () => {
  it('supports create, idempotent replay, resend rotation, cooldown, expiry retirement, revoke and re-onboarding', async () => {
    const owner = await createUser();
    const invitee = await createUser();
    const biz = await mustCreateTenant(owner, 'Invite Co');
    const roles = await getRoles(owner, biz.id);
    const staffRole = roles.find((r) => r.name === 'Staff')!;
    const ownerRole = roles.find((r) => r.name === 'Business Owner')!;

    // Reject client-supplied invitedById (400) and inviting Business Owner (403)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/tenants/${biz.id}/invitations`,
          headers: bearer(owner.accessToken, { 'idempotency-key': randKey() }),
          payload: { email: invitee.email, roleId: staffRole.id, invitedById: randomUUID() },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/tenants/${biz.id}/invitations`,
          headers: bearer(owner.accessToken, { 'idempotency-key': randKey() }),
          payload: { email: invitee.email, roleId: ownerRole.id },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);

    // Create + idempotent replay sends exactly 1 mail and never exposes digest
    const key = randKey();
    const beforeMail = inbox.length;
    const c1 = await app.inject({
      method: 'POST',
      url: `/api/v1/tenants/${biz.id}/invitations`,
      headers: bearer(owner.accessToken, { 'idempotency-key': key }),
      payload: { email: invitee.email, roleId: staffRole.id },
      remoteAddress: nextIp(),
    });
    expect(c1.statusCode).toBe(201);
    expect(c1.body).not.toContain('digest');
    const inv = c1.json<{ data: Invitation }>().data;
    expect(inv.invitedById).toBeTruthy();
    const proof1 = inbox[beforeMail]?.proof ?? '';
    expect(c1.body).not.toContain(proof1);

    const c2 = await app.inject({
      method: 'POST',
      url: `/api/v1/tenants/${biz.id}/invitations`,
      headers: bearer(owner.accessToken, { 'idempotency-key': key }),
      payload: { email: invitee.email, roleId: staffRole.id },
      remoteAddress: nextIp(),
    });
    expect(c2.statusCode).toBe(200);
    expect(c2.headers['idempotency-replayed']).toBe('true');
    expect(inbox.length).toBe(beforeMail + 1);

    // Duplicate pending -> 409
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/tenants/${biz.id}/invitations`,
          headers: bearer(owner.accessToken, { 'idempotency-key': randKey() }),
          payload: { email: invitee.email, roleId: staffRole.id },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(409);

    // Resend rotates proof, old proof fails, immediate second resend hits 429 cooldown
    const resend1 = await app.inject({
      method: 'POST',
      url: `/api/v1/tenants/${biz.id}/invitations/${inv.id}/resend`,
      headers: bearer(owner.accessToken),
      payload: {},
      remoteAddress: nextIp(),
    });
    expect(resend1.statusCode).toBe(200);
    const proof2 = inbox.at(-1)?.proof ?? '';
    expect(proof2).not.toBe(proof1);
    const resend2 = await app.inject({
      method: 'POST',
      url: `/api/v1/tenants/${biz.id}/invitations/${inv.id}/resend`,
      headers: bearer(owner.accessToken),
      payload: {},
      remoteAddress: nextIp(),
    });
    expect(resend2.statusCode).toBe(429);
    expect(Number(resend2.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // Old proof invalid (400)
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/me/invitations/accept',
          headers: bearer(invitee.accessToken),
          payload: { proof: proof1 },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(400);

    // Expire pending row -> new invite for same email succeeds (retires expired row)
    await inTenantAdmin(biz.id, (c) =>
      c.query("UPDATE invitations SET expires_at = now() - interval '1 hour' WHERE id = $1", [
        inv.id,
      ]),
    );
    const listExp = await app.inject({
      url: `/api/v1/tenants/${biz.id}/invitations?status=EXPIRED`,
      headers: bearer(owner.accessToken),
      remoteAddress: nextIp(),
    });
    expect(listExp.json<{ data: Invitation[] }>().data.map((x) => x.id)).toContain(inv.id);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/me/invitations/accept',
          headers: bearer(invitee.accessToken),
          payload: { proof: proof2 },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(400);

    const fresh = await app.inject({
      method: 'POST',
      url: `/api/v1/tenants/${biz.id}/invitations`,
      headers: bearer(owner.accessToken, { 'idempotency-key': randKey() }),
      payload: { email: invitee.email, roleId: staffRole.id },
      remoteAddress: nextIp(),
    });
    expect(fresh.statusCode).toBe(201);
    const freshInv = fresh.json<{ data: Invitation }>().data;
    const proof3 = inbox.at(-1)?.proof ?? '';

    // Wrong email cannot accept
    const stranger = await createUser();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/me/invitations/accept',
          headers: bearer(stranger.accessToken),
          payload: { proof: proof3 },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(400);

    // Revoke is idempotent; revoked invite cannot be accepted
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/tenants/${biz.id}/invitations/${freshInv.id}`,
          headers: bearer(owner.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/tenants/${biz.id}/invitations/${freshInv.id}`,
          headers: bearer(owner.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/me/invitations/accept',
          headers: bearer(invitee.accessToken),
          payload: { proof: proof3 },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(400);

    // Accept, replay while active (200), revoke already-accepted (409), invite existing member (409)
    const joined = await inviteAndAccept(owner, biz.id, invitee, 'Staff');
    const replayAcc = await app.inject({
      method: 'POST',
      url: '/api/v1/me/invitations/accept',
      headers: bearer(invitee.accessToken),
      payload: { proof: joined.proof },
      remoteAddress: nextIp(),
    });
    expect(replayAcc.statusCode).toBe(200);
    expect(replayAcc.headers['idempotency-replayed']).toBe('true');
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/tenants/${biz.id}/invitations/${joined.invitation.id}`,
          headers: bearer(owner.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/tenants/${biz.id}/invitations`,
          headers: bearer(owner.accessToken, { 'idempotency-key': randKey() }),
          payload: { email: invitee.email, roleId: staffRole.id },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(409);

    // Remove role -> replay does NOT restore removed role
    const mem = (await getMembers(owner, biz.id)).find((m) => m.id === joined.membershipId)!;
    const stripped = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenants/${biz.id}/members/${mem.id}`,
      headers: bearer(owner.accessToken),
      payload: { roleIds: [], version: mem.version },
      remoteAddress: nextIp(),
    });
    expect(stripped.statusCode).toBe(200);
    const replayStripped = await app.inject({
      method: 'POST',
      url: '/api/v1/me/invitations/accept',
      headers: bearer(invitee.accessToken),
      payload: { proof: joined.proof },
      remoteAddress: nextIp(),
    });
    expect(replayStripped.statusCode).toBe(200);
    expect(replayStripped.json<{ data: { roles: unknown[] } }>().data.roles).toEqual([]);

    // Revoke membership -> replay returns 400 and does NOT reactivate; fresh invite re-onboards
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenants/${biz.id}/members/${mem.id}`,
      headers: bearer(owner.accessToken),
      payload: { status: 'REVOKED', version: stripped.json<{ data: Member }>().data.version },
      remoteAddress: nextIp(),
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/me/invitations/accept',
          headers: bearer(invitee.accessToken),
          payload: { proof: joined.proof },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(400);
    const rejoined = await inviteAndAccept(owner, biz.id, invitee, 'Manager');
    expect(rejoined.membershipId).toBe(joined.membershipId);
    const afterRejoin = (await getMembers(owner, biz.id)).find((m) => m.id === mem.id)!;
    expect(afterRejoin.status).toBe('ACTIVE');
    expect(afterRejoin.roles.map((r) => r.name)).toEqual(['Manager']);

    // Local synthetic delivery failure does not crash the request or leak secrets
    const dUser = await createUser();
    failNextMail = true;
    const dRes = await app.inject({
      method: 'POST',
      url: `/api/v1/tenants/${biz.id}/invitations`,
      headers: bearer(owner.accessToken, { 'idempotency-key': randKey() }),
      payload: { email: dUser.email, roleId: staffRole.id },
      remoteAddress: nextIp(),
    });
    expect(dRes.statusCode).toBe(201);
  });

  it('revalidates inviter eligibility, active membership, staff.invite, role ceiling and legacy NULL attribution', async () => {
    const owner = await createUser();
    const biz = await mustCreateTenant(owner, 'Reval Co');
    const roles = await getRoles(owner, biz.id);
    const staffRole = roles.find((r) => r.name === 'Staff')!;
    const managerRole = roles.find((r) => r.name === 'Manager')!;
    const customRole = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/tenants/${biz.id}/roles`,
        headers: bearer(owner.accessToken, { 'idempotency-key': randKey() }),
        payload: { name: 'Special', permissions: ['business.read', 'staff.read'] },
        remoteAddress: nextIp(),
      })
    ).json<{ data: Role }>().data;

    async function send(from: Session, to: Session, roleId = staffRole.id) {
      const r = await app.inject({
        method: 'POST',
        url: `/api/v1/tenants/${biz.id}/invitations`,
        headers: bearer(from.accessToken, { 'idempotency-key': randKey() }),
        payload: { email: to.email, roleId },
        remoteAddress: nextIp(),
      });
      expect(r.statusCode, r.body).toBe(201);
      return { inv: r.json<{ data: Invitation }>().data, proof: inbox.at(-1)?.proof ?? '' };
    }
    const accept = (who: Session, proof: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/me/invitations/accept',
        headers: bearer(who.accessToken),
        payload: { proof },
        remoteAddress: nextIp(),
      });

    // 1. Legacy NULL invited_by_id rejected until reissued by active admin
    const legacyTarget = await createUser();
    const legacy = await send(owner, legacyTarget);
    await inTenantAdmin(biz.id, (c) =>
      c.query('UPDATE invitations SET invited_by_id = NULL WHERE id = $1', [legacy.inv.id]),
    );
    expect((await accept(legacyTarget, legacy.proof)).statusCode).toBe(400);
    const reissued = await app.inject({
      method: 'POST',
      url: `/api/v1/tenants/${biz.id}/invitations/${legacy.inv.id}/resend`,
      headers: bearer(owner.accessToken),
      payload: {},
      remoteAddress: nextIp(),
    });
    expect(reissued.statusCode).toBe(200);
    expect(reissued.json<{ data: Invitation }>().data.invitedById).toBeTruthy();
    expect((await accept(legacyTarget, inbox.at(-1)?.proof ?? '')).statusCode).toBe(200);

    // 2. Inviter suspended -> acceptance rejected (400)
    const inviter1 = await createUser();
    const inviter1Mem = await inviteAndAccept(owner, biz.id, inviter1, 'Business Admin');
    const t1 = await createUser();
    const s1 = await send(inviter1, t1);
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenants/${biz.id}/members/${inviter1Mem.membershipId}`,
      headers: bearer(owner.accessToken),
      payload: { status: 'SUSPENDED', version: 1 },
      remoteAddress: nextIp(),
    });
    expect((await accept(t1, s1.proof)).statusCode).toBe(400);

    // 3. Inviter lost staff.invite -> acceptance rejected (400)
    const inviter2 = await createUser();
    const inviter2Mem = await inviteAndAccept(owner, biz.id, inviter2, 'Business Admin');
    const t2 = await createUser();
    const s2 = await send(inviter2, t2);
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenants/${biz.id}/members/${inviter2Mem.membershipId}`,
      headers: bearer(owner.accessToken),
      payload: { roleIds: [managerRole.id], version: 1 },
      remoteAddress: nextIp(),
    });
    expect((await accept(t2, s2.proof)).statusCode).toBe(400);

    // 4. Inviter kept staff.invite but lost delegated role permission (staff.read) -> rejected (400)
    const invOnlyRole = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/tenants/${biz.id}/roles`,
        headers: bearer(owner.accessToken, { 'idempotency-key': randKey() }),
        payload: { name: 'Inviter Only', permissions: ['business.read', 'staff.invite'] },
        remoteAddress: nextIp(),
      })
    ).json<{ data: Role }>().data;
    const inviter3 = await createUser();
    const inviter3Mem = await inviteAndAccept(owner, biz.id, inviter3, 'Business Admin');
    const t3 = await createUser();
    const s3 = await send(inviter3, t3, customRole.id);
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenants/${biz.id}/members/${inviter3Mem.membershipId}`,
      headers: bearer(owner.accessToken),
      payload: { roleIds: [invOnlyRole.id], version: 1 },
      remoteAddress: nextIp(),
    });
    expect((await accept(t3, s3.proof)).statusCode).toBe(400);

    // 5. Inviter global account disabled -> rejected (400)
    const inviter4 = await createUser();
    await inviteAndAccept(owner, biz.id, inviter4, 'Business Admin');
    const t4 = await createUser();
    const s4 = await send(inviter4, t4);
    await admin.query('UPDATE users SET disabled_at = now() WHERE id = $1', [inviter4.userId]);
    expect((await accept(t4, s4.proof)).statusCode).toBe(400);

    // 6. Inviter granted platform assignment -> rejected (400)
    const inviter5 = await createUser();
    await inviteAndAccept(owner, biz.id, inviter5, 'Business Admin');
    const t5 = await createUser();
    const s5 = await send(inviter5, t5);
    const superRole = await admin.query<{ id: string }>(
      "SELECT id FROM platform_roles WHERE name = 'Super Admin'",
    );
    await admin.query('INSERT INTO platform_assignments(user_id, role_id) VALUES ($1, $2)', [
      inviter5.userId,
      superRole.rows[0]?.id,
    ]);
    expect((await accept(t5, s5.proof)).statusCode).toBe(400);

    // 7. Concurrent accept, concurrent accept vs revoke, concurrent accept vs inviter suspend
    const t6 = await createUser();
    const s6 = await send(owner, t6);
    const accRace = await Promise.all([accept(t6, s6.proof), accept(t6, s6.proof)]);
    expect(accRace.filter((r) => r.statusCode === 200).length).toBeGreaterThanOrEqual(1);
    expect(
      (
        await inTenantAdmin(biz.id, (c) =>
          c.query('SELECT id FROM memberships WHERE tenant_id = $1 AND user_id = $2', [
            biz.id,
            t6.userId,
          ]),
        )
      ).rowCount,
    ).toBe(1);

    const t7 = await createUser();
    const s7 = await send(owner, t7);
    await Promise.all([
      accept(t7, s7.proof),
      app.inject({
        method: 'DELETE',
        url: `/api/v1/tenants/${biz.id}/invitations/${s7.inv.id}`,
        headers: bearer(owner.accessToken),
        remoteAddress: nextIp(),
      }),
    ]);
    const inv7 = (
      await inTenantAdmin(biz.id, (c) =>
        c.query<{ accepted_at: Date | null; revoked_at: Date | null }>(
          'SELECT accepted_at, revoked_at FROM invitations WHERE id = $1',
          [s7.inv.id],
        ),
      )
    ).rows[0];
    expect(Boolean(inv7?.accepted_at) !== Boolean(inv7?.revoked_at)).toBe(true);

    const inviter8 = await createUser();
    const inviter8Mem = await inviteAndAccept(owner, biz.id, inviter8, 'Business Admin');
    const t8 = await createUser();
    const s8 = await send(inviter8, t8);
    await Promise.all([
      accept(t8, s8.proof),
      app.inject({
        method: 'PATCH',
        url: `/api/v1/tenants/${biz.id}/members/${inviter8Mem.membershipId}`,
        headers: bearer(owner.accessToken),
        payload: { status: 'SUSPENDED', version: 1 },
        remoteAddress: nextIp(),
      }),
    ]);
    // Either accepted before suspend (1 membership, accepted_at set) or rejected after suspend (0 memberships, accepted_at null)
    const inv8 = (
      await inTenantAdmin(biz.id, (c) =>
        c.query<{ accepted_at: Date | null }>('SELECT accepted_at FROM invitations WHERE id = $1', [
          s8.inv.id,
        ]),
      )
    ).rows[0];
    const m8Count = (
      await inTenantAdmin(biz.id, (c) =>
        c.query('SELECT id FROM memberships WHERE tenant_id = $1 AND user_id = $2', [
          biz.id,
          t8.userId,
        ]),
      )
    ).rowCount;
    expect(inv8?.accepted_at ? 1 : 0).toBe(m8Count);

    // 8. Suspended tenant rejects accept with 403
    const t9 = await createUser();
    const s9 = await send(owner, t9);
    await inTenantAdmin(biz.id, (c) =>
      c.query("UPDATE tenants SET status = 'SUSPENDED' WHERE id = $1", [biz.id]),
    );
    expect((await accept(t9, s9.proof)).statusCode).toBe(403);
  });
});

describe('G. Security boundaries, audit log, two-instance consistency and outages (API-074)', () => {
  it('enforces exact Origin, CSRF and profile separation on web mutations and isolates audit logs', async () => {
    const owner = await createUser();
    const staff = await createUser();
    const web = await loginWeb(owner.email);
    const key = randKey();

    // Missing CSRF -> 403, invalid CSRF -> 403, wrong Origin -> 403, mixed mobile+cookie -> 403
    for (const headers of [
      { origin, cookie: web.cookie, 'idempotency-key': key },
      { origin, cookie: web.cookie, 'x-csrf-token': 'bad', 'idempotency-key': key },
      {
        origin: 'https://evil.example.test',
        cookie: web.cookie,
        'x-csrf-token': web.csrfToken,
        'idempotency-key': key,
      },
      { ...bearer(owner.accessToken), cookie: web.cookie, 'idempotency-key': key },
      { ...mobile, authorization: 'Bearer ' + web.accessCookie, 'idempotency-key': key },
    ] as Record<string, string>[]) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants',
        headers,
        payload: { name: 'Web Test', slug: randSlug() },
        remoteAddress: nextIp(),
      });
      expect([401, 403]).toContain(r.statusCode);
    }

    // Valid web mutation succeeds (201)
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: {
        origin,
        cookie: web.cookie,
        'x-csrf-token': web.csrfToken,
        'idempotency-key': key,
      },
      payload: { name: "O'Brien's; DROP TABLE tenants;--", slug: randSlug() },
      remoteAddress: nextIp(),
    });
    expect(created.statusCode, created.body).toBe(201);
    const biz = created.json<{ data: Business }>().data;
    expect(biz.name).toBe("O'Brien's; DROP TABLE tenants;--");

    // Staff denied audit.read -> writes DENIED audit row; owner reads SUCCESS & DENIED
    await inviteAndAccept(owner, biz.id, staff, 'Staff');
    expect(
      (
        await app.inject({
          url: `/api/v1/tenants/${biz.id}/audit`,
          headers: bearer(staff.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);
    const auditRes = await app.inject({
      url: `/api/v1/tenants/${biz.id}/audit?limit=50&sortBy=occurredAt&sortOrder=desc`,
      headers: bearer(owner.accessToken),
      remoteAddress: nextIp(),
    });
    expect(auditRes.statusCode).toBe(200);
    const events = auditRes.json<{ data: { action: string; outcome: string }[] }>().data;
    expect(events.some((e) => e.action === 'TENANT_CREATED' && e.outcome === 'SUCCESS')).toBe(true);
    expect(events.some((e) => e.action === 'AUTHORIZATION_DENIED' && e.outcome === 'DENIED')).toBe(
      true,
    );

    // Offset budget enforced
    expect(
      (
        await app.inject({
          url: `/api/v1/tenants/${biz.id}/audit?page=200&limit=100`,
          headers: bearer(owner.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(400);

    // Two-instance consistency: suspend on app -> immediate 403 on peer
    const staffMem = (await getMembers(owner, biz.id)).find((m) => m.userId === staff.userId)!;
    expect(
      (
        await peer.inject({
          url: `/api/v1/tenants/${biz.id}/context`,
          headers: bearer(staff.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(200);
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/tenants/${biz.id}/members/${staffMem.id}`,
      headers: bearer(owner.accessToken),
      payload: { status: 'SUSPENDED', version: staffMem.version },
      remoteAddress: nextIp(),
    });
    expect(
      (
        await peer.inject({
          url: `/api/v1/tenants/${biz.id}/context`,
          headers: bearer(staff.accessToken),
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);

    // Verify no invite proofs or passwords appear in captured logs
    expect(logs).not.toContain(pass);
    for (const notice of inbox.filter((n) => n.purpose === 'INVITE')) {
      expect(logs).not.toContain(notice.proof);
    }
  });

  it('fails closed with 503 when PostgreSQL or Redis is unreachable', async () => {
    const user = await createUser();
    const downDb = buildApp(
      loadConfig({
        ...baseEnv,
        DATABASE_URL: 'postgresql://kf_application:invalid@127.0.0.1:1/khataflow',
        CONNECT_TIMEOUT_MS: '500',
      }),
    );
    const downRedis = buildApp(
      loadConfig({
        ...baseEnv,
        REDIS_URL: 'redis://127.0.0.1:1',
        CONNECT_TIMEOUT_MS: '500',
      }),
    );
    await Promise.all([downDb.ready(), downRedis.ready()]);
    try {
      const rDb = await downDb.inject({
        url: '/api/v1/me/memberships',
        headers: bearer(user.accessToken),
        remoteAddress: nextIp(),
      });
      expect(rDb.statusCode).toBe(503);
      const rRedis = await downRedis.inject({
        url: '/api/v1/me/memberships',
        headers: bearer(user.accessToken),
        remoteAddress: nextIp(),
      });
      expect(rRedis.statusCode).toBe(503);
    } finally {
      await Promise.all([downDb.close(), downRedis.close()]);
    }
  });
});
