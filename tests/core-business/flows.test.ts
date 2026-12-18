import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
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
    throw Error('Run npm run test:core');
  }
  return value;
}

const identityUrl = fixture('KF_AUTH_TEST');
const appUrl = fixture('KF_AUTH_APP');
const ownerUrl = fixture('KF_AUTH_OWNER');
const redisUrl = fixture('KF_AUTH_REDIS');

const admin = new pg.Pool({ connectionString: ownerUrl });
const appPool = new pg.Pool({ connectionString: appUrl });
const keys = temporaryKeys();
const origin = keys.env.AUTH_WEB_ORIGIN;

const inbox: Notice[] = [];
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
  DB_POOL_MAX: '12',
};

const app = buildApp(
  loadConfig(baseEnv),
  {
    mail: (n) => {
      inbox.push(n);
      return Promise.resolve();
    },
  },
  logStream,
);

const pass = secret() + ' # ';
const mobile = { 'x-kf-client': 'mobile' };
const bearer = (token: string, extra: Record<string, string> = {}) => ({
  ...mobile,
  authorization: 'Bearer ' + token,
  ...extra,
});
let seq = 1;
const nextIp = () => {
  const n = seq++;
  return `203.0.${Math.floor(n / 250) % 255}.${(n % 250) + 1}`;
};
const randEmail = () => `cb-${randomUUID()}@example.test`;
const randSlug = () => `cb-${randomUUID().slice(0, 12)}`;
const randKey = () => `k-${randomUUID()}`;

interface Session {
  email: string;
  userId: string;
  accessToken: string;
  refreshToken: string;
}

interface WebSession {
  cookie: string;
  csrfToken: string;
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

async function inTenantApp<T>(
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await appPool.connect();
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
  route: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = mobile,
) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/' + route,
    headers,
    payload: body,
    remoteAddress: nextIp(),
  });
}

async function createUser(): Promise<Session> {
  const email = randEmail();
  expect((await authPost('registrations', { email, password: pass })).statusCode).toBe(200);
  const proof = [...inbox]
    .reverse()
    .find((n) => n.email === email && n.purpose === 'VERIFY')?.proof;
  if (!proof) throw Error('Missing verify proof');
  expect((await authPost('verifications', { proof })).statusCode).toBe(200);
  const login = await authPost('sessions', { email, password: pass });
  expect(login.statusCode, login.body).toBe(200);
  const pair = login.json<{ accessToken: string; refreshToken: string }>();
  const me = await app.inject({
    url: '/api/v1/me',
    headers: bearer(pair.accessToken),
    remoteAddress: nextIp(),
  });
  return { email, userId: me.json<{ userId: string }>().userId, ...pair };
}

async function loginWeb(email: string): Promise<WebSession> {
  const boot = await app.inject({
    url: '/api/v1/auth/csrf',
    headers: { origin },
    remoteAddress: nextIp(),
  });
  const bootCookie = boot.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const bootCsrf = boot.json<{ csrfToken: string }>().csrfToken;
  const r = await authPost(
    'sessions',
    { email, password: pass },
    { origin, cookie: bootCookie, 'x-csrf-token': bootCsrf },
  );
  expect(r.statusCode, r.body).toBe(200);
  const access = r.cookies.find((c) => c.name === '__Host-kf-access')?.value ?? '';
  const state = r.cookies.find((c) => c.name === '__Host-kf-state')?.value ?? '';
  return {
    cookie: `__Host-kf-access=${access}; __Host-kf-state=${state}`,
    csrfToken: r.json<{ csrfToken: string }>().csrfToken,
  };
}

async function createTenant(user: Session, name = 'Lahore Traders'): Promise<string> {
  const r = await app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: bearer(user.accessToken, { 'idempotency-key': randKey() }),
    payload: { name, slug: randSlug() },
    remoteAddress: nextIp(),
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json<{ data: { id: string } }>().data.id;
}

async function inviteAndAccept(
  inviter: Session,
  tenantId: string,
  invitee: Session,
  roleName: string,
): Promise<{ membershipId: string }> {
  const roles = (
    await app.inject({
      url: `/api/v1/tenants/${tenantId}/roles`,
      headers: bearer(inviter.accessToken),
      remoteAddress: nextIp(),
    })
  ).json<{ data: { id: string; name: string }[] }>().data;
  const role = roles.find((x) => x.name === roleName);
  if (!role) throw Error('Missing role ' + roleName);
  const before = inbox.length;
  const inv = await app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenantId}/invitations`,
    headers: bearer(inviter.accessToken, { 'idempotency-key': randKey() }),
    payload: { email: invitee.email, roleId: role.id },
    remoteAddress: nextIp(),
  });
  expect(inv.statusCode, inv.body).toBe(201);
  const notice = inbox
    .slice(before)
    .find((n) => n.email === invitee.email && n.purpose === 'INVITE');
  if (!notice) throw Error('Missing invite notice');
  const acc = await app.inject({
    method: 'POST',
    url: '/api/v1/me/invitations/accept',
    headers: bearer(invitee.accessToken),
    payload: { proof: notice.proof },
    remoteAddress: nextIp(),
  });
  expect(acc.statusCode, acc.body).toBe(200);
  return acc.json<{ data: { membershipId: string } }>().data;
}

function apiReq(
  user: Session,
  tenantId: string,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  subpath: string,
  payload?: unknown,
  key?: string,
) {
  const headers: Record<string, string> = bearer(user.accessToken);
  if (key !== undefined) headers['idempotency-key'] = key;
  else if (method === 'POST') headers['idempotency-key'] = randKey();
  return app.inject({
    method,
    url: `/api/v1/tenants/${tenantId}${subpath}`,
    headers,
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    remoteAddress: nextIp(),
  });
}

async function getRefs(user: Session, tenantId: string) {
  const accs = (await apiReq(user, tenantId, 'GET', '/accounts')).json<{
    data: {
      id: string;
      code: string;
      name: string;
      kind: string;
      control: string;
      system: boolean;
    }[];
  }>().data;
  const methods = (await apiReq(user, tenantId, 'GET', '/payment-methods')).json<{
    data: { id: string; name: string; accountCode: string }[];
  }>().data;
  const cats = (await apiReq(user, tenantId, 'GET', '/expense-categories')).json<{
    data: { id: string; name: string; accountCode: string }[];
  }>().data;
  const byCode = (code: string) => {
    const a = accs.find((x) => x.code === code);
    if (!a) throw Error('Missing account ' + code);
    return a.id;
  };
  const method = (name: string) => {
    const m = methods.find((x) => x.name === name);
    if (!m) throw Error('Missing method ' + name);
    return m.id;
  };
  const cat = (name: string) => {
    const c = cats.find((x) => x.name === name);
    if (!c) throw Error('Missing category ' + name);
    return c.id;
  };
  return { accs, methods, cats, byCode, method, cat };
}

beforeAll(async () => {
  await app.ready();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await app.inject('/health/ready')).statusCode === 200) break;
    await new Promise((r) => setTimeout(r, 150));
  }
});

afterAll(async () => {
  await Promise.all([app.close(), admin.end(), appPool.end()]);
  keys.close();
});

describe('Phase 09.A — Database privilege matrix, immutability & seed idempotency (D-035)', () => {
  it('enforces exact 230 core-business column/action pairs, 4 DELETEs, blocks direct mutations & preserves ledger.reverse', async () => {
    expect((await app.inject('/health/ready')).statusCode).toBe(200);

    // Exact 53 kf_identity pairs
    const idCount = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.column_privileges
       WHERE grantee = 'kf_identity' AND table_schema = 'public'
         AND privilege_type IN ('SELECT','INSERT','UPDATE')`,
    );
    expect(idCount.rows[0]?.n).toBe(53);

    // Exact 230 core-business pairs (108 SELECT + 82 INSERT + 40 UPDATE) + 108 tenancy pairs = 338
    const coreTables = [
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
    ];
    const breakdown = await admin.query<{ privilege_type: string; n: number }>(
      `SELECT privilege_type, count(*)::int AS n
       FROM information_schema.column_privileges
       WHERE grantee = 'kf_application' AND table_schema = 'public'
         AND table_name = ANY($1::text[])
         AND privilege_type IN ('SELECT','INSERT','UPDATE')
         AND NOT (privilege_type = 'SELECT' AND table_name = 'parties')
       GROUP BY privilege_type ORDER BY privilege_type`,
      [coreTables],
    );
    expect(breakdown.rows).toEqual([
      { privilege_type: 'INSERT', n: 82 },
      { privilege_type: 'SELECT', n: 108 },
      { privilege_type: 'UPDATE', n: 40 },
    ]);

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

    // No SUPERUSER, no BYPASSRLS on runtime roles
    const roles = await admin.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles
       WHERE rolname IN ('kf_application','kf_identity','kf_worker') ORDER BY rolname`,
    );
    for (const r of roles.rows) {
      expect(r.rolsuper).toBe(false);
      expect(r.rolbypassrls).toBe(false);
    }

    // Create a tenant with an issued invoice + payment to test DB-layer triggers directly as kf_application
    const owner = await createUser();
    const tid = await createTenant(owner, 'DB Guard Co');
    const refs = await getRefs(owner, tid);
    const cust = (
      await apiReq(owner, tid, 'POST', '/customers', { code: 'C1', name: 'Buyer' })
    ).json<{ data: { id: string } }>().data;
    const inv = (
      await apiReq(owner, tid, 'POST', '/invoices', {
        partyId: cust.id,
        bookDate: '2026-12-01',
        lines: [{ description: 'Item', quantity: '1', unitPrice: '100' }],
      })
    ).json<{ data: { id: string } }>().data;
    const issued = await apiReq(owner, tid, 'POST', `/invoices/${inv.id}/issue`, { version: 1 });
    expect(issued.statusCode).toBe(200);
    const journalId = issued.json<{ data: { journalId: string } }>().data.journalId;
    const pay = (
      await apiReq(owner, tid, 'POST', '/payments', {
        partyId: cust.id,
        methodId: refs.method('Cash'),
        direction: 'IN',
        bookDate: '2026-12-02',
        amount: '100',
        allocations: [{ invoiceId: inv.id, amount: '100' }],
      })
    ).json<{ data: { id: string } }>().data;

    // 1. UPDATE payments SET id = id blocked by immutable_history trigger (23514)
    await expect(
      inTenantApp(tid, (c) => c.query('UPDATE payments SET id = id WHERE id = $1', [pay.id])),
    ).rejects.toMatchObject({ code: '23514' });

    // 2. DELETE issued invoice & invoice_lines blocked by DB triggers (23514)
    await expect(
      inTenantApp(tid, (c) => c.query('DELETE FROM invoices WHERE id = $1', [inv.id])),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      inTenantApp(tid, (c) => c.query('DELETE FROM invoice_lines WHERE invoice_id = $1', [inv.id])),
    ).rejects.toMatchObject({ code: '23514' });

    // 3. Column/table privilege denials (42501)
    for (const sql of [
      `UPDATE journals SET description = 'x' WHERE id = '${journalId}'`,
      `DELETE FROM journal_lines WHERE journal_id = '${journalId}'`,
      `DELETE FROM payments WHERE id = '${pay.id}'`,
      `DELETE FROM allocations WHERE payment_id = '${pay.id}'`,
      `UPDATE outbox_events SET event_type = 'x'`,
      `SELECT * FROM users`,
    ]) {
      await expect(
        inTenantApp(tid, (c) => c.query(sql)),
        sql,
      ).rejects.toMatchObject({
        code: '42501',
      });
    }

    // 4. kf_application cannot execute backfill-phase09-roles.sql (42501)
    const backfillSql = readFileSync(
      path.join(process.cwd(), 'prisma', 'seed', 'backfill-phase09-roles.sql'),
      'utf8',
    );
    await expect(appPool.query(backfillSql)).rejects.toMatchObject({ code: '42501' });

    // 5. Non-serializable financial write rejected (25001), AND serializable write missing mandatory
    //    audit/outbox triggers deferred commit check (23514) and rolls back journal
    const attemptNoAudit = async (serializable: boolean) => {
      const client = await appPool.connect();
      try {
        await client.query(serializable ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN');
        await client.query("SELECT set_config('khata.tenant_id', $1, true)", [tid]);
        const intent = await client.query<{ id: string }>(
          `INSERT INTO operation_intents(tenant_id, actor_id, action, client_key, fingerprint, completed_at)
           VALUES ($1, (SELECT id FROM memberships WHERE tenant_id = $1 LIMIT 1), 'test.bad', $2, 'fp', now())
           RETURNING id`,
          [tid, randomUUID()],
        );
        const j = await client.query<{ id: string }>(
          `INSERT INTO journals(tenant_id, intent_id, book_date, description)
           VALUES ($1, $2, '2026-12-03', 'No audit') RETURNING id`,
          [tid, intent.rows[0]!.id],
        );
        await client.query(
          `INSERT INTO journal_lines(tenant_id, journal_id, line_no, account_id, side, amount)
           VALUES ($1, $2, 1, $3, 'DEBIT', 10), ($1, $2, 2, $4, 'CREDIT', 10)`,
          [tid, j.rows[0]!.id, refs.byCode('1000'), refs.byCode('4000')],
        );
        await client.query(`UPDATE journals SET status = 'POSTED' WHERE id = $1`, [j.rows[0]!.id]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    };
    await expect(attemptNoAudit(false)).rejects.toMatchObject({ code: '25001' });
    await expect(attemptNoAudit(true)).rejects.toMatchObject({ code: '23514' });
    const leaked = await inTenantAdmin(tid, (c) =>
      c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM journals WHERE description = 'No audit'`,
      ),
    );
    expect(leaked.rows[0]?.n).toBe(0);

    // 6. Repeat reference.sql keeps 55 permissions (39 TENANT + 16 PLATFORM) incl. ledger.reverse
    const refSql = readFileSync(
      path.join(process.cwd(), 'prisma', 'seed', 'reference.sql'),
      'utf8',
    );
    await admin.query(refSql);
    await admin.query(refSql);
    const permCounts = await admin.query<{ scope: string; n: number }>(
      `SELECT scope::text, count(*)::int AS n FROM permissions GROUP BY scope ORDER BY scope`,
    );
    expect(permCounts.rows).toEqual([
      { scope: 'PLATFORM', n: 16 },
      { scope: 'TENANT', n: 39 },
    ]);
    const revPerm = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM permissions WHERE scope = 'TENANT' AND code = 'ledger.reverse'`,
    );
    expect(revPerm.rows[0]?.n).toBe(1);
  });
});

describe('Phase 09.B — Accounting defaults, CoA, methods, categories & P09-03 conflicts (D-034)', () => {
  it('initializes 15 accounts, 2 methods, 6 categories, supports custom CRUD and rejects incompatible codes', async () => {
    const owner = await createUser();
    const staff = await createUser();
    const tid = await createTenant(owner, 'CoA Co');
    await inviteAndAccept(owner, tid, staff, 'Staff');

    const refs = await getRefs(owner, tid);
    expect(refs.accs).toHaveLength(15);
    expect(refs.accs.filter((a) => a.system)).toHaveLength(10);
    expect(refs.methods).toHaveLength(2);
    expect(refs.cats).toHaveLength(6);

    // P09-03 idempotent on already-initialized tenant
    const initAgain = await apiReq(owner, tid, 'POST', '/accounting/initialize');
    expect(initAgain.statusCode).toBe(200);
    expect(initAgain.json<{ data: Record<string, number> }>().data).toEqual({
      accountsCreated: 0,
      paymentMethodsCreated: 0,
      expenseCategoriesCreated: 0,
      documentSeriesCreated: 0,
    });

    // Staff has payments.read -> can read P09-04 payment-methods via anyOf, denied P09-01 create
    expect((await apiReq(staff, tid, 'GET', '/payment-methods')).statusCode).toBe(200);
    expect(
      (
        await apiReq(staff, tid, 'POST', '/accounts', {
          code: '1020',
          name: 'Petty Cash',
          kind: 'ASSET',
          control: 'CASH',
        })
      ).statusCode,
    ).toBe(403);

    // Create custom account, rename & archive
    const key = randKey();
    const petty = await apiReq(
      owner,
      tid,
      'POST',
      '/accounts',
      { code: '1020', name: 'Petty Cash', kind: 'ASSET', control: 'CASH' },
      key,
    );
    expect(petty.statusCode).toBe(201);
    const pettyId = petty.json<{ data: { id: string } }>().data.id;
    const pettyReplay = await apiReq(
      owner,
      tid,
      'POST',
      '/accounts',
      { code: '1020', name: 'Petty Cash', kind: 'ASSET', control: 'CASH' },
      key,
    );
    expect(pettyReplay.statusCode).toBe(200);
    expect(pettyReplay.headers['idempotency-replayed']).toBe('true');

    // Duplicate single-control account (RECEIVABLE) rejected 409
    expect(
      (
        await apiReq(owner, tid, 'POST', '/accounts', {
          code: '1101',
          name: 'Extra AR',
          kind: 'ASSET',
          control: 'RECEIVABLE',
        })
      ).statusCode,
    ).toBe(409);

    // Archiving protected system account rejected 409
    expect(
      (await apiReq(owner, tid, 'PATCH', `/accounts/${refs.byCode('1000')}`, { archived: true }))
        .statusCode,
    ).toBe(409);

    // Rename & archive custom account
    const upd = await apiReq(owner, tid, 'PATCH', `/accounts/${pettyId}`, {
      name: 'Shop Drawer',
      archived: true,
    });
    expect(upd.statusCode).toBe(200);
    expect(upd.json<{ data: { name: string; archivedAt: string | null } }>().data.name).toBe(
      'Shop Drawer',
    );
    expect(upd.json<{ data: { archivedAt: string | null } }>().data.archivedAt).not.toBeNull();

    // Custom payment method & expense category
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payment-methods', {
          name: 'EasyPaisa',
          accountId: refs.byCode('1010'),
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await apiReq(owner, tid, 'POST', '/expense-categories', {
          name: 'Marketing',
          accountId: refs.byCode('5000'),
        })
      ).statusCode,
    ).toBe(201);

    // Incompatible existing account code causes P09-03 to fail safely with 409 without overwriting
    const tid2 = await createTenant(owner, 'Conflict Co');
    await inTenantAdmin(tid2, async (c) => {
      await c.query(`DELETE FROM expense_categories WHERE tenant_id = $1`, [tid2]);
      await c.query(`DELETE FROM payment_methods WHERE tenant_id = $1`, [tid2]);
      await c.query(`DELETE FROM accounts WHERE tenant_id = $1 AND code = '4000'`, [tid2]);
      await c.query(
        `INSERT INTO accounts(tenant_id, code, name, kind, control) VALUES ($1, '4000', 'Legacy Liability', 'LIABILITY', 'GENERAL')`,
        [tid2],
      );
    });
    expect((await apiReq(owner, tid2, 'POST', '/accounting/initialize')).statusCode).toBe(409);
    const intact = await inTenantAdmin(tid2, (c) =>
      c.query<{ name: string; kind: string }>(
        `SELECT name, kind::text FROM accounts WHERE tenant_id = $1 AND code = '4000'`,
        [tid2],
      ),
    );
    expect(intact.rows[0]).toEqual({ name: 'Legacy Liability', kind: 'LIABILITY' });
  });
});

describe('Phase 09.C — Worked 10-event PKR scenario, reports, dashboard & reversals', () => {
  it('reproduces J1–J10 exact trial balance (2900.00), P&L (580.00), cash flow (830.00), statement & reversals', async () => {
    const owner = await createUser();
    const tid = await createTenant(owner, 'Karachi Goods');
    const refs = await getRefs(owner, tid);

    const custA = (
      await apiReq(owner, tid, 'POST', '/customers', {
        code: 'CUST-A',
        name: 'Customer A',
        phone: '03001234567',
        addresses: [
          { purpose: 'BILLING', addressText: 'Clifton Block 2, Karachi', isDefault: true },
        ],
      })
    ).json<{ data: { id: string } }>().data;
    const suppB = (
      await apiReq(owner, tid, 'POST', '/suppliers', { code: 'SUPP-B', name: 'Supplier B' })
    ).json<{ data: { id: string } }>().data;

    // J1: Cust A opening due 500.00
    expect(
      (
        await apiReq(owner, tid, 'POST', '/ledger/entries', {
          kind: 'OPENING',
          bookDate: '2026-12-01',
          description: 'Opening AR Cust A',
          partyId: custA.id,
          side: 'DEBIT',
          amount: '500',
        })
      ).statusCode,
    ).toBe(201);

    // J2: Supp B opening due 900.00
    expect(
      (
        await apiReq(owner, tid, 'POST', '/ledger/entries', {
          kind: 'OPENING',
          bookDate: '2026-12-01',
          description: 'Opening AP Supp B',
          partyId: suppB.id,
          side: 'CREDIT',
          amount: '900.00',
        })
      ).statusCode,
    ).toBe(201);

    // J3: INV-1 net 1000.00 + tax 100.00 = 1100.00
    const inv1Draft = (
      await apiReq(owner, tid, 'POST', '/invoices', {
        partyId: custA.id,
        bookDate: '2026-12-02',
        dueDate: '2026-12-05',
        lines: [{ description: 'Goods', quantity: '10', unitPrice: '100', taxRate: '10' }],
      })
    ).json<{ data: { id: string } }>().data;
    const inv1 = (
      await apiReq(owner, tid, 'POST', `/invoices/${inv1Draft.id}/issue`, { version: 1 })
    ).json<{ data: { id: string; formattedNumber: string; total: string; status: string } }>().data;
    expect(inv1.formattedNumber).toBe('INV-1');
    expect(inv1.total).toBe('1100.00');
    expect(inv1.status).toBe('ISSUED');

    // J4: Receive 400.00 Cash -> allocate 400.00 to INV-1
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payments', {
          partyId: custA.id,
          methodId: refs.method('Cash'),
          direction: 'IN',
          bookDate: '2026-12-03',
          amount: '400.00',
          allocations: [{ invoiceId: inv1.id, amount: '400.00' }],
        })
      ).statusCode,
    ).toBe(201);

    // J5: Receive 800.00 Cash -> allocate 700.00 to INV-1, 100.00 excess advance
    const payJ5 = (
      await apiReq(owner, tid, 'POST', '/payments', {
        partyId: custA.id,
        methodId: refs.method('Cash'),
        direction: 'IN',
        bookDate: '2026-12-04',
        amount: '800.00',
        allocations: [{ invoiceId: inv1.id, amount: '700.00' }],
      })
    ).json<{ data: { id: string; unappliedAmount: string; allocatedTotal: string } }>().data;
    expect(payJ5.allocatedTotal).toBe('700.00');
    expect(payJ5.unappliedAmount).toBe('100.00');

    // J6: INV-2 tax-free 300.00
    const inv2Draft = (
      await apiReq(owner, tid, 'POST', '/invoices', {
        partyId: custA.id,
        bookDate: '2026-12-05',
        lines: [{ description: 'More Goods', quantity: '3', unitPrice: '100' }],
      })
    ).json<{ data: { id: string } }>().data;
    const inv2 = (
      await apiReq(owner, tid, 'POST', `/invoices/${inv2Draft.id}/issue`, { version: 1 })
    ).json<{ data: { id: string; formattedNumber: string } }>().data;
    expect(inv2.formattedNumber).toBe('INV-2');

    // J7: Apply 100.00 advance from J5 to INV-2 (zero-cash reclassification)
    const allocJ7 = await apiReq(owner, tid, 'POST', `/payments/${payJ5.id}/allocations`, {
      bookDate: '2026-12-05',
      allocations: [{ invoiceId: inv2.id, amount: '100.00' }],
    });
    expect(allocJ7.statusCode, allocJ7.body).toBe(201);
    const j7Id = allocJ7.json<{ data: { journal: { id: string } } }>().data.journal.id;

    // J8: Credit supplier bill 600.00 Services from Supp B (methodId NULL)
    const exp1Draft = (
      await apiReq(owner, tid, 'POST', '/expenses', {
        categoryId: refs.cat('Services'),
        supplierId: suppB.id,
        methodId: null,
        bookDate: '2026-12-06',
        amount: '600.00',
        description: 'Supplier services bill',
      })
    ).json<{ data: { id: string } }>().data;
    const exp1 = (
      await apiReq(owner, tid, 'POST', `/expenses/${exp1Draft.id}/post`, { version: 1 })
    ).json<{ data: { id: string; settlementType: string; outstanding: string } }>().data;
    expect(exp1.settlementType).toBe('CREDIT');
    expect(exp1.outstanding).toBe('600.00');

    // J9: Pay Supp B 250.00 Bank -> allocate 250.00 to EXP-1
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payments', {
          partyId: suppB.id,
          methodId: refs.method('Bank'),
          direction: 'OUT',
          bookDate: '2026-12-07',
          amount: '250.00',
          allocations: [{ expenseId: exp1.id, amount: '250.00' }],
        })
      ).statusCode,
    ).toBe(201);

    // J10: Paid cash delivery expense 120.00
    const exp2Draft = (
      await apiReq(owner, tid, 'POST', '/expenses', {
        categoryId: refs.cat('Delivery'),
        methodId: refs.method('Cash'),
        bookDate: '2026-12-07',
        amount: '120.00',
        description: 'Courier',
      })
    ).json<{ data: { id: string } }>().data;
    expect(
      (await apiReq(owner, tid, 'POST', `/expenses/${exp2Draft.id}/post`, { version: 1 }))
        .statusCode,
    ).toBe(200);

    // Verify all 8 reports as of 2026-12-07
    const tb = (await apiReq(owner, tid, 'GET', '/reports/trial-balance?asOf=2026-12-07')).json<{
      data: { summary: Record<string, unknown> };
    }>().data;
    expect(tb.summary).toEqual({
      totalDebit: '2900.00',
      totalCredit: '2900.00',
      balanced: true,
    });

    const pnl = (
      await apiReq(owner, tid, 'GET', '/reports/income-expense?from=2026-12-02&to=2026-12-07')
    ).json<{ data: { summary: Record<string, unknown> } }>().data;
    expect(pnl.summary).toEqual({
      totalIncome: '1300.00',
      totalExpenses: '720.00',
      operatingResult: '580.00',
    });

    const cf = (
      await apiReq(owner, tid, 'GET', '/reports/cash-flow?from=2026-12-01&to=2026-12-07')
    ).json<{ data: { summary: Record<string, unknown> } }>().data;
    expect(cf.summary).toEqual({
      grossInflow: '1200.00',
      grossOutflow: '370.00',
      netCashFlow: '830.00',
      internalTransfersExcluded: 0,
    });

    const recv = (await apiReq(owner, tid, 'GET', '/reports/receivables?asOf=2026-12-07')).json<{
      data: { summary: Record<string, unknown> };
    }>().data;
    expect(recv.summary).toMatchObject({ totalBalance: '700.00', totalAdvance: '0.00' });

    const payb = (await apiReq(owner, tid, 'GET', '/reports/payables?asOf=2026-12-07')).json<{
      data: { summary: Record<string, unknown> };
    }>().data;
    expect(payb.summary).toMatchObject({ totalBalance: '1250.00', totalAdvance: '0.00' });

    expect(
      (await apiReq(owner, tid, 'GET', '/reports/invoices?from=2026-12-01&to=2026-12-07'))
        .statusCode,
    ).toBe(200);
    expect(
      (await apiReq(owner, tid, 'GET', '/reports/payments?from=2026-12-01&to=2026-12-07'))
        .statusCode,
    ).toBe(200);
    expect(
      (await apiReq(owner, tid, 'GET', '/reports/general-ledger?from=2026-12-01&to=2026-12-07'))
        .statusCode,
    ).toBe(200);

    // Dashboard (API-066)
    const dash = (
      await apiReq(owner, tid, 'GET', '/dashboard?from=2026-12-01&to=2026-12-07')
    ).json<{ data: Record<string, unknown> }>().data;
    expect(dash).toMatchObject({
      totalReceivables: '700.00',
      totalPayables: '1250.00',
      cashBalance: '1080.00',
      bankBalance: '-250.00',
      periodIncome: '1300.00',
      periodExpenses: '720.00',
      periodOperatingResult: '580.00',
      periodNetCashFlow: '830.00',
    });

    // Customer A statement (2026-12-03..07)
    const stmt = (
      await apiReq(
        owner,
        tid,
        'GET',
        `/customers/${custA.id}/statement?from=2026-12-03&to=2026-12-07`,
      )
    ).json<{ data: Record<string, unknown> }>().data;
    expect(stmt).toMatchObject({
      openingBalance: '1600.00',
      openingAdvance: '0.00',
      closingBalance: '700.00',
      closingAdvance: '0.00',
    });

    // Internal TRANSFER excluded from cash-flow gross inflow/outflow
    expect(
      (
        await apiReq(owner, tid, 'POST', '/transactions', {
          kind: 'TRANSFER',
          bookDate: '2026-12-07',
          description: 'Deposit cash to bank',
          fromAccountId: refs.byCode('1000'),
          toAccountId: refs.byCode('1010'),
          amount: '500.00',
        })
      ).statusCode,
    ).toBe(201);
    const cfAfterXfer = (
      await apiReq(owner, tid, 'GET', '/reports/cash-flow?from=2026-12-01&to=2026-12-07')
    ).json<{ data: { summary: Record<string, unknown> } }>().data;
    expect(cfAfterXfer.summary).toEqual({
      grossInflow: '1200.00',
      grossOutflow: '370.00',
      netCashFlow: '830.00',
      internalTransfersExcluded: 1,
    });

    // Reversal sequencing
    expect(
      (
        await apiReq(owner, tid, 'POST', `/invoices/${inv1.id}/cancellations`, {
          bookDate: '2026-12-08',
          reason: 'Blocked',
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await apiReq(owner, tid, 'POST', `/payments/${payJ5.id}/reversals`, {
          bookDate: '2026-12-08',
          reason: 'Blocked by J7',
        })
      ).statusCode,
    ).toBe(409);

    // bookDate < original (400), empty reason (400)
    expect(
      (
        await apiReq(owner, tid, 'POST', `/transactions/${j7Id}/reversals`, {
          bookDate: '2026-12-04',
          reason: 'Too early',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await apiReq(owner, tid, 'POST', `/transactions/${j7Id}/reversals`, {
          bookDate: '2026-12-08',
          reason: '   ',
        })
      ).statusCode,
    ).toBe(400);

    // Reverse J7 via API-045 -> J11
    const j11 = await apiReq(owner, tid, 'POST', `/transactions/${j7Id}/reversals`, {
      bookDate: '2026-12-08',
      reason: 'Misapplied',
    });
    expect(j11.statusCode, j11.body).toBe(201);
    const j11Id = j11.json<{ data: { id: string } }>().data.id;

    // Double reversal & reversing a reversal rejected 409
    expect(
      (
        await apiReq(owner, tid, 'POST', `/transactions/${j7Id}/reversals`, {
          bookDate: '2026-12-08',
          reason: 'Again',
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await apiReq(owner, tid, 'POST', `/transactions/${j11Id}/reversals`, {
          bookDate: '2026-12-08',
          reason: 'Reverse a reversal',
        })
      ).statusCode,
    ).toBe(409);

    // Now reverse J5 via API-060 -> J12 (auto-releases inline 700.00 alloc)
    const j12 = await apiReq(owner, tid, 'POST', `/payments/${payJ5.id}/reversals`, {
      bookDate: '2026-12-08',
      reason: 'Bounced',
    });
    expect(j12.statusCode, j12.body).toBe(201);
    const inv1After = (await apiReq(owner, tid, 'GET', `/invoices/${inv1.id}`)).json<{
      data: { outstanding: string; status: string };
    }>().data;
    expect(inv1After).toMatchObject({ outstanding: '700.00', status: 'PARTIAL' });

    // As-of 2026-12-07 remains intact (J11 & J12 are on 2026-12-08)
    const recvHist = (
      await apiReq(owner, tid, 'GET', '/reports/receivables?asOf=2026-12-07')
    ).json<{ data: { summary: Record<string, unknown> } }>().data;
    expect(recvHist.summary).toMatchObject({ totalBalance: '700.00', totalAdvance: '0.00' });

    // Customer edit preserves issued invoice snapshot & billingAddress
    expect(
      (
        await apiReq(owner, tid, 'PATCH', `/customers/${custA.id}`, {
          version: 1,
          name: 'Customer A Renamed',
        })
      ).statusCode,
    ).toBe(200);
    const inv1Snap = (await apiReq(owner, tid, 'GET', `/invoices/${inv1.id}`)).json<{
      data: { customerSnapshot: string; billingAddress: string };
    }>().data;
    expect(inv1Snap.customerSnapshot).toContain('Customer A');
    expect(inv1Snap.customerSnapshot).not.toContain('Renamed');
    expect(inv1Snap.billingAddress).toBe('Clifton Block 2, Karachi');
  });
});

describe('Phase 09.D — Draft lifecycle, BR-FIN-002, expenses, archived parties & supplier advances', () => {
  it('enforces BR-FIN-002 66.02, strict schemas, draft CRUD, expense validation & archived party rules', async () => {
    const owner = await createUser();
    const tid = await createTenant(owner, 'Docs Co');
    const refs = await getRefs(owner, tid);
    const cust = (
      await apiReq(owner, tid, 'POST', '/customers', { code: 'C1', name: 'Buyer' })
    ).json<{ data: { id: string } }>().data;
    const supp = (
      await apiReq(owner, tid, 'POST', '/suppliers', { code: 'S1', name: 'Vendor' })
    ).json<{ data: { id: string } }>().data;

    // Forged total rejected (400 strictObject); both tax & taxRate rejected (400)
    expect(
      (
        await apiReq(owner, tid, 'POST', '/invoices', {
          partyId: cust.id,
          bookDate: '2026-12-01',
          total: '1.00',
          lines: [{ description: 'x', quantity: '1', unitPrice: '100' }],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await apiReq(owner, tid, 'POST', '/invoices', {
          partyId: cust.id,
          bookDate: '2026-12-01',
          lines: [{ description: 'x', quantity: '1', unitPrice: '100', tax: '5', taxRate: '5' }],
        })
      ).statusCode,
    ).toBe(400);

    // BR-FIN-002 66.02 invoice
    const d1 = (
      await apiReq(owner, tid, 'POST', '/invoices', {
        partyId: cust.id,
        bookDate: '2026-12-01',
        lines: [
          {
            description: 'L1',
            quantity: '2',
            unitPrice: '15.555',
            discount: '1.11',
            taxRate: '10',
          },
          { description: 'L2', quantity: '3', unitPrice: '10.005', taxRate: '10' },
        ],
      })
    ).json<{
      data: {
        id: string;
        subtotal: string;
        discountTotal: string;
        taxTotal: string;
        total: string;
      };
    }>().data;
    expect(d1).toMatchObject({
      subtotal: '61.13',
      discountTotal: '1.11',
      taxTotal: '6.00',
      total: '66.02',
    });

    // Update draft (version 1 -> 2), stale version 409
    expect(
      (
        await apiReq(owner, tid, 'PATCH', `/invoices/${d1.id}`, {
          version: 99,
          dueDate: '2026-12-10',
        })
      ).statusCode,
    ).toBe(409);
    const upd = await apiReq(owner, tid, 'PATCH', `/invoices/${d1.id}`, {
      version: 1,
      dueDate: '2026-12-10',
    });
    expect(upd.statusCode).toBe(200);
    expect(upd.json<{ data: { version: number } }>().data.version).toBe(2);

    // Issue draft, then PATCH & DELETE rejected 409
    expect(
      (await apiReq(owner, tid, 'POST', `/invoices/${d1.id}/issue`, { version: 2 })).statusCode,
    ).toBe(200);
    expect(
      (await apiReq(owner, tid, 'PATCH', `/invoices/${d1.id}`, { version: 3, dueDate: null }))
        .statusCode,
    ).toBe(409);
    expect((await apiReq(owner, tid, 'DELETE', `/invoices/${d1.id}?version=3`)).statusCode).toBe(
      409,
    );

    // Zero-total invoice draft cannot be issued (400), can be deleted (200)
    const zeroDraft = (
      await apiReq(owner, tid, 'POST', '/invoices', {
        partyId: cust.id,
        bookDate: '2026-12-01',
        lines: [{ description: 'Free', quantity: '1', unitPrice: '10', discount: '10' }],
      })
    ).json<{ data: { id: string } }>().data;
    expect(
      (await apiReq(owner, tid, 'POST', `/invoices/${zeroDraft.id}/issue`, { version: 1 }))
        .statusCode,
    ).toBe(400);
    expect(
      (await apiReq(owner, tid, 'DELETE', `/invoices/${zeroDraft.id}?version=1`)).statusCode,
    ).toBe(200);

    // Expense with neither methodId nor supplierId rejected on post (400)
    const orphanExp = await apiReq(owner, tid, 'POST', '/expenses', {
      categoryId: refs.cat('Supplies'),
      bookDate: '2026-12-01',
      amount: '50',
      description: 'No method no supplier',
    });
    if (orphanExp.statusCode === 201) {
      const eid = orphanExp.json<{ data: { id: string } }>().data.id;
      expect(
        (await apiReq(owner, tid, 'POST', `/expenses/${eid}/post`, { version: 1 })).statusCode,
      ).toBe(400);
    } else {
      expect(orphanExp.statusCode).toBe(400);
    }

    // Supplier-paid expense: cannot allocate a payment against a PAID expense
    const paidExp = (
      await apiReq(owner, tid, 'POST', '/expenses', {
        categoryId: refs.cat('Supplies'),
        supplierId: supp.id,
        methodId: refs.method('Cash'),
        bookDate: '2026-12-02',
        amount: '40',
        description: 'Cash to vendor',
      })
    ).json<{ data: { id: string } }>().data;
    expect(
      (await apiReq(owner, tid, 'POST', `/expenses/${paidExp.id}/post`, { version: 1 })).statusCode,
    ).toBe(200);
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payments', {
          partyId: supp.id,
          methodId: refs.method('Cash'),
          direction: 'OUT',
          bookDate: '2026-12-02',
          amount: '40',
          allocations: [{ expenseId: paidExp.id, amount: '40' }],
        })
      ).statusCode,
    ).toBe(400);
    // Reverse paid expense (P09-09)
    expect(
      (
        await apiReq(owner, tid, 'POST', `/expenses/${paidExp.id}/reversals`, {
          bookDate: '2026-12-02',
          reason: 'Returned',
        })
      ).statusCode,
    ).toBe(201);

    // Supplier prepayment (SUPPLIER_ADVANCE) + API-058 allocation to credit bill
    const suppAdv = (
      await apiReq(owner, tid, 'POST', '/payments', {
        partyId: supp.id,
        methodId: refs.method('Bank'),
        direction: 'OUT',
        bookDate: '2026-12-03',
        amount: '300',
      })
    ).json<{ data: { id: string } }>().data;
    const suppBill = (
      await apiReq(owner, tid, 'POST', '/expenses', {
        categoryId: refs.cat('Services'),
        supplierId: supp.id,
        bookDate: '2026-12-04',
        amount: '300',
        description: 'Work',
      })
    ).json<{ data: { id: string } }>().data;
    expect(
      (await apiReq(owner, tid, 'POST', `/expenses/${suppBill.id}/post`, { version: 1 }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await apiReq(owner, tid, 'POST', `/payments/${suppAdv.id}/allocations`, {
          bookDate: '2026-12-04',
          allocations: [{ expenseId: suppBill.id, amount: '300' }],
        })
      ).statusCode,
    ).toBe(201);
    // Reversing allocated credit bill blocked 409
    expect(
      (
        await apiReq(owner, tid, 'POST', `/expenses/${suppBill.id}/reversals`, {
          bookDate: '2026-12-04',
          reason: 'Blocked',
        })
      ).statusCode,
    ).toBe(409);

    // Archive customer (still owes 66.02): blocks new invoice & khata, allows settlement of 66.02
    expect((await apiReq(owner, tid, 'POST', `/customers/${cust.id}/archive`)).statusCode).toBe(
      200,
    );
    expect(
      (
        await apiReq(owner, tid, 'POST', '/invoices', {
          partyId: cust.id,
          bookDate: '2026-12-05',
          lines: [{ description: 'x', quantity: '1', unitPrice: '10' }],
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await apiReq(owner, tid, 'POST', '/ledger/entries', {
          kind: 'KHATA',
          bookDate: '2026-12-05',
          description: 'Blocked khata',
          partyId: cust.id,
          counterAccountId: refs.byCode('4000'),
          side: 'DEBIT',
          amount: '10',
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payments', {
          partyId: cust.id,
          methodId: refs.method('Cash'),
          direction: 'IN',
          bookDate: '2026-12-05',
          amount: '66.02',
          allocations: [{ invoiceId: d1.id, amount: '66.02' }],
        })
      ).statusCode,
    ).toBe(201);
    // Overpaying settled archived customer blocked (409)
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payments', {
          partyId: cust.id,
          methodId: refs.method('Cash'),
          direction: 'IN',
          bookDate: '2026-12-05',
          amount: '10.00',
        })
      ).statusCode,
    ).toBe(409);
  });
});

describe('Phase 09.E — RBAC, generic bypass prevention, API-046 & Option A backfill (D-036)', () => {
  it('enforces 39/34/19/8 defaults, prevents generic bypasses, enforces API-046 & verifies Owner-only backfill', async () => {
    const owner = await createUser();
    const adminUser = await createUser();
    const manager = await createUser();
    const staff = await createUser();
    const tid = await createTenant(owner, 'RBAC Fin Co');
    await inviteAndAccept(owner, tid, adminUser, 'Business Admin');
    await inviteAndAccept(owner, tid, manager, 'Manager');
    await inviteAndAccept(owner, tid, staff, 'Staff');

    const permCount = async (u: Session) =>
      (await apiReq(u, tid, 'GET', '/context')).json<{ data: { permissions: string[] } }>().data
        .permissions.length;
    expect(await permCount(owner)).toBe(39);
    expect(await permCount(adminUser)).toBe(34);
    expect(await permCount(manager)).toBe(19);
    expect(await permCount(staff)).toBe(8);

    const refs = await getRefs(owner, tid);
    const cust = (
      await apiReq(owner, tid, 'POST', '/customers', { code: 'C1', name: 'Buyer' })
    ).json<{ data: { id: string } }>().data;

    // Generic bypass: MANUAL blocked on control account (1100) & 2200 Tax Payable (403)
    expect(
      (
        await apiReq(owner, tid, 'POST', '/ledger/entries', {
          kind: 'MANUAL',
          bookDate: '2026-12-01',
          description: 'Bypass AR',
          lines: [
            { accountId: refs.byCode('1100'), partyId: cust.id, side: 'DEBIT', amount: '10' },
            { accountId: refs.byCode('4000'), side: 'CREDIT', amount: '10' },
          ],
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await apiReq(owner, tid, 'POST', '/ledger/entries', {
          kind: 'MANUAL',
          bookDate: '2026-12-01',
          description: 'Bypass Tax',
          lines: [
            { accountId: refs.byCode('2200'), side: 'DEBIT', amount: '10' },
            { accountId: refs.byCode('4000'), side: 'CREDIT', amount: '10' },
          ],
        })
      ).statusCode,
    ).toBe(403);

    // Custom role with ONLY transactions.post + ledger.post (no payments.record / expenses.post / payments.allocate)
    const limitedRole = (
      await apiReq(owner, tid, 'POST', '/roles', {
        name: 'Limited Poster',
        permissions: [
          'business.switch',
          'business.read',
          'ledger.post',
          'ledger.read',
          'transactions.post',
          'transactions.read',
          'customers.read',
          'payments.record',
        ],
      })
    ).json<{ data: { id: string; name: string } }>().data;
    const limited = await createUser();
    await inviteAndAccept(owner, tid, limited, limitedRole.name);

    // API-042 EXPENSE blocked without expenses.post (403)
    expect(
      (
        await apiReq(limited, tid, 'POST', '/transactions', {
          kind: 'EXPENSE',
          bookDate: '2026-12-01',
          description: 'Sneaky exp',
          cashAccountId: refs.byCode('1000'),
          expenseAccountId: refs.byCode('5000'),
          amount: '10',
        })
      ).statusCode,
    ).toBe(403);

    // API-042 ADJUSTMENT blocked on control account (403)
    expect(
      (
        await apiReq(owner, tid, 'POST', '/transactions', {
          kind: 'ADJUSTMENT',
          bookDate: '2026-12-01',
          description: 'Sneaky adj',
          debitAccountId: refs.byCode('1000'),
          creditAccountId: refs.byCode('4000'),
          amount: '10',
        })
      ).statusCode,
    ).toBe(403);

    // API-057 with allocations blocked without payments.allocate (403)
    const inv = (
      await apiReq(owner, tid, 'POST', '/invoices', {
        partyId: cust.id,
        bookDate: '2026-12-01',
        lines: [{ description: 'Item', quantity: '1', unitPrice: '20' }],
      })
    ).json<{ data: { id: string } }>().data;
    await apiReq(owner, tid, 'POST', `/invoices/${inv.id}/issue`, { version: 1 });
    expect(
      (
        await apiReq(limited, tid, 'POST', '/payments', {
          partyId: cust.id,
          methodId: refs.method('Cash'),
          direction: 'IN',
          bookDate: '2026-12-01',
          amount: '20',
          allocations: [{ invoiceId: inv.id, amount: '20' }],
        })
      ).statusCode,
    ).toBe(403);

    // Admin denied invoices.reverse by default (403); after explicit custom role grant -> 201
    expect(
      (
        await apiReq(adminUser, tid, 'POST', `/invoices/${inv.id}/cancellations`, {
          bookDate: '2026-12-01',
          reason: 'Denied',
        })
      ).statusCode,
    ).toBe(403);

    // API-046 source.readOwnOutcome
    const custKey = randKey();
    const c2 = (
      await apiReq(owner, tid, 'POST', '/customers', { code: 'C2', name: 'Own Outcome' }, custKey)
    ).json<{ data: { id: string } }>().data;
    const ownOut = await apiReq(owner, tid, 'GET', `/operations/customers.create/${custKey}`);
    expect(ownOut.statusCode).toBe(200);
    expect(ownOut.json<{ data: { resourceId: string } }>().data.resourceId).toBe(c2.id);
    // Foreign actor (admin) gets 404
    expect(
      (await apiReq(adminUser, tid, 'GET', `/operations/customers.create/${custKey}`)).statusCode,
    ).toBe(404);

    // Option A backfill simulation: strip Phase 09 grants from a tenant with a custom role -> backfill gives ONLY Owner 39
    const p8Owner = await createUser();
    const p8Tid = await createTenant(p8Owner, 'Legacy Phase 08 Co');
    await apiReq(p8Owner, p8Tid, 'POST', '/roles', {
      name: 'Custom Clerk',
      permissions: ['business.read', 'business.switch'],
    });
    const p8Codes = [
      'business.switch',
      'business.read',
      'business.update',
      'staff.read',
      'staff.invite',
      'staff.manage',
      'staff.suspend',
      'roles.read',
      'roles.manage',
      'audit.read',
    ];
    await inTenantAdmin(p8Tid, (c) =>
      c.query(
        `DELETE FROM tenant_grants tg USING permissions p
         WHERE tg.tenant_id = $1 AND tg.permission_id = p.id AND NOT (p.code = ANY($2::text[]))`,
        [p8Tid, p8Codes],
      ),
    );
    const backfillSql = readFileSync(
      path.join(process.cwd(), 'prisma', 'seed', 'backfill-phase09-roles.sql'),
      'utf8',
    );
    await admin.query(backfillSql);
    await admin.query(backfillSql); // idempotent
    const afterBackfill = await inTenantAdmin(p8Tid, (c) =>
      c.query<{ name: string; n: number }>(
        `SELECT r.name, count(tg.permission_id)::int AS n
         FROM tenant_roles r LEFT JOIN tenant_grants tg ON tg.role_id = r.id
         WHERE r.tenant_id = $1 GROUP BY r.name ORDER BY r.name`,
        [p8Tid],
      ),
    );
    expect(afterBackfill.rows).toEqual([
      { name: 'Business Admin', n: 8 },
      { name: 'Business Owner', n: 39 },
      { name: 'Custom Clerk', n: 2 },
      { name: 'Manager', n: 2 },
      { name: 'Staff', n: 2 },
    ]);
  });
});

describe('Phase 09.F — Concurrency, idempotency, isolation, Origin/CSRF & timezone (D-032..036)', () => {
  it('handles concurrent invoice issues, competing allocations, concurrent reversals, tenant isolation & CSRF', async () => {
    const ownerA = await createUser();
    const ownerB = await createUser();
    const tidA = await createTenant(ownerA, 'Alpha');
    const tidB = await createTenant(ownerB, 'Beta');
    const refsA = await getRefs(ownerA, tidA);
    const custA = (
      await apiReq(ownerA, tidA, 'POST', '/customers', { code: 'CA', name: 'Cust A' })
    ).json<{ data: { id: string } }>().data;

    // 4 concurrent distinct draft issues -> 4 distinct monotonic numbers (INV-1..INV-4)
    const drafts = await Promise.all(
      [1, 2, 3, 4].map(
        async (i) =>
          (
            await apiReq(ownerA, tidA, 'POST', '/invoices', {
              partyId: custA.id,
              bookDate: '2026-12-01',
              lines: [{ description: `Item ${i}`, quantity: '1', unitPrice: '100' }],
            })
          ).json<{ data: { id: string } }>().data.id,
      ),
    );
    const issued = await Promise.all(
      drafts.map((id) => apiReq(ownerA, tidA, 'POST', `/invoices/${id}/issue`, { version: 1 })),
    );
    expect(issued.every((r) => r.statusCode === 200)).toBe(true);
    const nums = issued
      .map((r) => r.json<{ data: { formattedNumber: string } }>().data.formattedNumber)
      .sort();
    expect(nums).toEqual(['INV-1', 'INV-2', 'INV-3', 'INV-4']);

    // Idempotent issue replay + payload mismatch 409
    const d5 = (
      await apiReq(ownerA, tidA, 'POST', '/invoices', {
        partyId: custA.id,
        bookDate: '2026-12-01',
        lines: [{ description: 'Item 5', quantity: '1', unitPrice: '100' }],
      })
    ).json<{ data: { id: string } }>().data.id;
    const ik = randKey();
    const first = await apiReq(ownerA, tidA, 'POST', `/invoices/${d5}/issue`, { version: 1 }, ik);
    expect(first.statusCode).toBe(200);
    const replay = await apiReq(ownerA, tidA, 'POST', `/invoices/${d5}/issue`, { version: 1 }, ik);
    expect(replay.statusCode).toBe(200);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.json<{ data: { formattedNumber: string } }>().data.formattedNumber).toBe('INV-5');

    // Competing allocations against same invoice residual (100.00): 1 wins (201), 1 loses (409)
    const adv = (
      await apiReq(ownerA, tidA, 'POST', '/payments', {
        partyId: custA.id,
        methodId: refsA.method('Cash'),
        direction: 'IN',
        bookDate: '2026-12-02',
        amount: '300',
      })
    ).json<{ data: { id: string } }>().data.id;
    const raceAlloc = (
      await Promise.all([
        apiReq(ownerA, tidA, 'POST', `/payments/${adv}/allocations`, {
          bookDate: '2026-12-02',
          allocations: [{ invoiceId: d5, amount: '100' }],
        }),
        apiReq(ownerA, tidA, 'POST', `/payments/${adv}/allocations`, {
          bookDate: '2026-12-02',
          allocations: [{ invoiceId: d5, amount: '100' }],
        }),
      ])
    )
      .map((r) => r.statusCode)
      .sort();
    expect(raceAlloc).toEqual([201, 409]);

    // Concurrent reversal race on INV-1: 1 wins (201), 1 loses (409)
    const raceRev = (
      await Promise.all([
        apiReq(ownerA, tidA, 'POST', `/invoices/${drafts[0]!}/cancellations`, {
          bookDate: '2026-12-02',
          reason: 'Race 1',
        }),
        apiReq(ownerA, tidA, 'POST', `/invoices/${drafts[0]!}/cancellations`, {
          bookDate: '2026-12-02',
          reason: 'Race 2',
        }),
      ])
    )
      .map((r) => r.statusCode)
      .sort();
    expect(raceRev).toEqual([201, 409]);

    // Two-tenant isolation: ownerB cannot read tidA resources (404)
    expect((await apiReq(ownerB, tidA, 'GET', `/invoices/${d5}`)).statusCode).toBe(404);
    expect((await apiReq(ownerB, tidA, 'GET', '/reports/trial-balance')).statusCode).toBe(404);

    // Web Origin + CSRF enforcement (exact METHOD + path)
    const web = await loginWeb(ownerA.email);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/tenants/${tidA}/customers`,
          headers: {
            origin: 'https://evil.example',
            cookie: web.cookie,
            'x-csrf-token': web.csrfToken,
            'idempotency-key': randKey(),
          },
          payload: { code: 'EVIL', name: 'Evil' },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/tenants/${tidA}/customers`,
          headers: {
            origin,
            cookie: web.cookie,
            'idempotency-key': randKey(),
          },
          payload: { code: 'NOCSRF', name: 'No CSRF' },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/tenants/${tidA}/customers`,
          headers: {
            origin,
            cookie: web.cookie,
            'x-csrf-token': web.csrfToken,
            'idempotency-key': randKey(),
          },
          payload: { code: 'WEBOK', name: 'Web OK' },
          remoteAddress: nextIp(),
        })
      ).statusCode,
    ).toBe(201);

    // Timezone edit preserves historical book_date values
    expect(
      (
        await apiReq(ownerA, tidA, 'PATCH', '/business', {
          version: 1,
          timezone: 'America/New_York',
        })
      ).statusCode,
    ).toBe(200);
    const invDate = (await apiReq(ownerA, tidA, 'GET', `/invoices/${d5}`)).json<{
      data: { bookDate: string };
    }>().data.bookDate;
    expect(invDate).toBe('2026-12-01');

    // Direct pool isolation check (no secrets in logs)
    const db = createDatabase(loadConfig(baseEnv), () => {});
    try {
      const aRows = await db.withTenant({ tenantId: tidA }, (tx) =>
        tx.invoice.findMany({ select: { id: true } }),
      );
      const bRows = await db.withTenant({ tenantId: tidB }, (tx) =>
        tx.invoice.findMany({ select: { id: true } }),
      );
      expect(aRows.length).toBeGreaterThanOrEqual(5);
      expect(bRows).toHaveLength(0);
    } finally {
      await db.close();
    }
    expect(logs).not.toContain(pass);
  });
});

describe('Phase 09.G — Remaining §27 endpoints, bypasses, edge cases & suspension/revocation', () => {
  it('exercises valid ledger/transaction kinds, admin reversal delegation, API-046 revocation & duplicate issue race', async () => {
    const owner = await createUser();
    const adminUser = await createUser();
    const noPay = await createUser();
    const tid = await createTenant(owner, 'Coverage Co');
    const adminMem = await inviteAndAccept(owner, tid, adminUser, 'Business Admin');
    const refs = await getRefs(owner, tid);

    // Role with ledger.post + customers.read + customers.create (no payments.record)
    const noPayRole = (
      await apiReq(owner, tid, 'POST', '/roles', {
        name: 'Ledger No Pay',
        permissions: [
          'business.switch',
          'business.read',
          'ledger.post',
          'ledger.read',
          'customers.read',
          'customers.create',
        ],
      })
    ).json<{ data: { id: string; name: string } }>().data;
    await inviteAndAccept(owner, tid, noPay, noPayRole.name);

    const custKey = randKey();
    const cust = (
      await apiReq(noPay, tid, 'POST', '/customers', { code: 'C-NP', name: 'NP Buyer' }, custKey)
    ).json<{ data: { id: string } }>().data;

    // Idempotency payload mismatch on same key -> 409
    expect(
      (await apiReq(noPay, tid, 'POST', '/customers', { code: 'C-NP', name: 'Different' }, custKey))
        .statusCode,
    ).toBe(409);

    // KHATA touching cash without payments.record -> 403
    expect(
      (
        await apiReq(noPay, tid, 'POST', '/ledger/entries', {
          kind: 'KHATA',
          bookDate: '2026-12-01',
          description: 'Cash khata bypass',
          partyId: cust.id,
          counterAccountId: refs.byCode('1000'),
          side: 'CREDIT',
          amount: '10',
        })
      ).statusCode,
    ).toBe(403);

    // Revoke customers.read from role -> API-046 returns 403 for own prior intent
    expect(
      (
        await apiReq(owner, tid, 'PATCH', `/roles/${noPayRole.id}`, {
          permissions: ['business.switch', 'business.read', 'ledger.read'],
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (await apiReq(noPay, tid, 'GET', `/operations/customers.create/${custKey}`)).statusCode,
    ).toBe(403);

    // Valid KHATA (non-cash), valid MANUAL (non-control), valid INCOME, EXPENSE, ADJUSTMENT
    expect(
      (
        await apiReq(owner, tid, 'POST', '/ledger/entries', {
          kind: 'KHATA',
          bookDate: '2026-12-01',
          description: 'Khata sale',
          partyId: cust.id,
          counterAccountId: refs.byCode('4000'),
          side: 'DEBIT',
          amount: '50',
        })
      ).statusCode,
    ).toBe(201);
    const manual = await apiReq(owner, tid, 'POST', '/ledger/entries', {
      kind: 'MANUAL',
      bookDate: '2026-12-01',
      description: 'Reclass expense',
      lines: [
        { accountId: refs.byCode('5010'), side: 'DEBIT', amount: '25' },
        { accountId: refs.byCode('5000'), side: 'CREDIT', amount: '25' },
      ],
    });
    expect(manual.statusCode, manual.body).toBe(201);
    // Unbalanced MANUAL rejected 400
    expect(
      (
        await apiReq(owner, tid, 'POST', '/ledger/entries', {
          kind: 'MANUAL',
          bookDate: '2026-12-01',
          description: 'Unbalanced',
          lines: [
            { accountId: refs.byCode('5010'), side: 'DEBIT', amount: '25' },
            { accountId: refs.byCode('5000'), side: 'CREDIT', amount: '20' },
          ],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await apiReq(owner, tid, 'POST', '/transactions', {
          kind: 'INCOME',
          bookDate: '2026-12-01',
          description: 'Walk-in cash sale',
          cashAccountId: refs.byCode('1000'),
          incomeAccountId: refs.byCode('4000'),
          amount: '150',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await apiReq(owner, tid, 'POST', '/transactions', {
          kind: 'EXPENSE',
          bookDate: '2026-12-01',
          description: 'Direct tea expense',
          cashAccountId: refs.byCode('1000'),
          expenseAccountId: refs.byCode('5000'),
          amount: '15',
        })
      ).statusCode,
    ).toBe(201);
    const adj = await apiReq(owner, tid, 'POST', '/transactions', {
      kind: 'ADJUSTMENT',
      bookDate: '2026-12-01',
      description: 'Expense reclass',
      debitAccountId: refs.byCode('5020'),
      creditAccountId: refs.byCode('5000'),
      amount: '10',
    });
    expect(adj.statusCode, adj.body).toBe(201);
    const adjId = adj.json<{ data: { id: string } }>().data.id;

    // Duplicate invoice issue race with SAME key -> both 200, exact same formattedNumber
    const dRace = (
      await apiReq(owner, tid, 'POST', '/invoices', {
        partyId: cust.id,
        bookDate: '2026-12-02',
        lines: [{ description: 'Race Item', quantity: '1', unitPrice: '80' }],
      })
    ).json<{ data: { id: string } }>().data.id;
    const sameKey = randKey();
    const [r1, r2] = await Promise.all([
      apiReq(owner, tid, 'POST', `/invoices/${dRace}/issue`, { version: 1 }, sameKey),
      apiReq(owner, tid, 'POST', `/invoices/${dRace}/issue`, { version: 1 }, sameKey),
    ]);
    expect([r1.statusCode, r2.statusCode]).toEqual([200, 200]);
    const n1 = r1.json<{ data: { formattedNumber: string } }>().data.formattedNumber;
    const n2 = r2.json<{ data: { formattedNumber: string } }>().data.formattedNumber;
    expect(n1).toBe('INV-1');
    expect(n2).toBe('INV-1');

    // Grant Admin explicit custom role with invoices.reverse -> cancel succeeds (201)
    const revRole = (
      await apiReq(owner, tid, 'POST', '/roles', {
        name: 'Invoice Reverser',
        permissions: ['invoices.reverse'],
      })
    ).json<{ data: { id: string } }>().data;
    const roles = (await apiReq(owner, tid, 'GET', '/roles')).json<{
      data: { id: string; name: string }[];
    }>().data;
    const adminRoleId = roles.find((r) => r.name === 'Business Admin')!.id;
    expect(
      (
        await apiReq(owner, tid, 'PATCH', `/members/${adminMem.membershipId}`, {
          version: 1,
          roleIds: [adminRoleId, revRole.id],
        })
      ).statusCode,
    ).toBe(200);
    const cancelled = await apiReq(adminUser, tid, 'POST', `/invoices/${dRace}/cancellations`, {
      bookDate: '2026-12-02',
      reason: 'Delegated reversal',
    });
    expect(cancelled.statusCode, cancelled.body).toBe(201);
    expect(
      (await apiReq(owner, tid, 'GET', `/invoices/${dRace}`)).json<{ data: { status: string } }>()
        .data.status,
    ).toBe('CANCELLED');

    // Exercise list/get/update/archive/statement endpoints
    const supp = (
      await apiReq(owner, tid, 'POST', '/suppliers', { code: 'S-1', name: 'Supp One' })
    ).json<{ data: { id: string } }>().data;
    expect((await apiReq(owner, tid, 'GET', '/customers?search=NP')).statusCode).toBe(200);
    expect((await apiReq(owner, tid, 'GET', `/customers/${cust.id}`)).statusCode).toBe(200);
    expect((await apiReq(owner, tid, 'GET', '/suppliers')).statusCode).toBe(200);
    expect((await apiReq(owner, tid, 'GET', `/suppliers/${supp.id}`)).statusCode).toBe(200);
    expect(
      (await apiReq(owner, tid, 'PATCH', `/suppliers/${supp.id}`, { version: 1, name: 'Supp 1B' }))
        .statusCode,
    ).toBe(200);
    expect((await apiReq(owner, tid, 'GET', `/suppliers/${supp.id}/statement`)).statusCode).toBe(
      200,
    );
    expect((await apiReq(owner, tid, 'POST', `/suppliers/${supp.id}/archive`)).statusCode).toBe(
      200,
    );
    expect((await apiReq(owner, tid, 'GET', '/ledger?limit=10')).statusCode).toBe(200);
    expect((await apiReq(owner, tid, 'GET', '/transactions?limit=10')).statusCode).toBe(200);
    expect((await apiReq(owner, tid, 'GET', `/transactions/${adjId}`)).statusCode).toBe(200);
    expect((await apiReq(owner, tid, 'GET', '/invoices')).statusCode).toBe(200);
    expect((await apiReq(owner, tid, 'GET', '/payments')).statusCode).toBe(200);
    expect((await apiReq(owner, tid, 'GET', '/expenses')).statusCode).toBe(200);

    // Expense draft update, post & repeated post with new key (409)
    const exp = (
      await apiReq(owner, tid, 'POST', '/expenses', {
        categoryId: refs.cat('Supplies'),
        methodId: refs.method('Cash'),
        bookDate: '2026-12-03',
        amount: '20',
        description: 'Pens',
      })
    ).json<{ data: { id: string } }>().data;
    expect(
      (await apiReq(owner, tid, 'PATCH', `/expenses/${exp.id}`, { version: 1, amount: '30' }))
        .statusCode,
    ).toBe(200);
    expect((await apiReq(owner, tid, 'GET', `/expenses/${exp.id}`)).statusCode).toBe(200);
    expect(
      (await apiReq(owner, tid, 'POST', `/expenses/${exp.id}/post`, { version: 2 })).statusCode,
    ).toBe(200);
    expect(
      (await apiReq(owner, tid, 'POST', `/expenses/${exp.id}/post`, { version: 3 })).statusCode,
    ).toBe(409);

    // Invalid account mappings on payment-methods & expense-categories (400)
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payment-methods', {
          name: 'Bad Method',
          accountId: refs.byCode('4000'),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await apiReq(owner, tid, 'POST', '/expense-categories', {
          name: 'Bad Cat',
          accountId: refs.byCode('1000'),
        })
      ).statusCode,
    ).toBe(400);
  });

  it('rejects wrong-party, cross-tenant and excess allocations, USD currency, bad dates, suspended tenant & revoked member', async () => {
    const owner = await createUser();
    const other = await createUser();
    const tid = await createTenant(owner, 'Edge Co');
    const tidOther = await createTenant(other, 'Other Co');
    const refs = await getRefs(owner, tid);
    const refsOther = await getRefs(other, tidOther);

    const c1 = (await apiReq(owner, tid, 'POST', '/customers', { code: 'C1', name: 'One' })).json<{
      data: { id: string };
    }>().data;
    const c2 = (await apiReq(owner, tid, 'POST', '/customers', { code: 'C2', name: 'Two' })).json<{
      data: { id: string };
    }>().data;
    const cOther = (
      await apiReq(other, tidOther, 'POST', '/customers', { code: 'CO', name: 'Other' })
    ).json<{ data: { id: string } }>().data;

    // Unsupported currency & inverted report range
    expect(
      (
        await apiReq(owner, tid, 'POST', '/invoices', {
          partyId: c1.id,
          bookDate: '2026-12-01',
          currency: 'USD',
          lines: [{ description: 'x', quantity: '1', unitPrice: '10' }],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await apiReq(owner, tid, 'GET', '/reports/trial-balance?from=2026-12-10&to=2026-12-01'))
        .statusCode,
    ).toBe(400);

    // Cross-tenant account in MANUAL rejected 404
    expect(
      (
        await apiReq(owner, tid, 'POST', '/ledger/entries', {
          kind: 'MANUAL',
          bookDate: '2026-12-01',
          description: 'Cross tenant',
          lines: [
            { accountId: refsOther.byCode('5000'), side: 'DEBIT', amount: '10' },
            { accountId: refs.byCode('5010'), side: 'CREDIT', amount: '10' },
          ],
        })
      ).statusCode,
    ).toBe(404);

    // Multi-invoice allocation in one API-057 + duplicate payment replay
    const makeIssued = async (u: Session, t: string, pid: string, amt: string) => {
      const d = (
        await apiReq(u, t, 'POST', '/invoices', {
          partyId: pid,
          bookDate: '2026-12-01',
          lines: [{ description: 'Item', quantity: '1', unitPrice: amt }],
        })
      ).json<{ data: { id: string } }>().data.id;
      expect((await apiReq(u, t, 'POST', `/invoices/${d}/issue`, { version: 1 })).statusCode).toBe(
        200,
      );
      return d;
    };
    const inv1 = await makeIssued(owner, tid, c1.id, '40');
    const inv2 = await makeIssued(owner, tid, c1.id, '60');
    const invC2 = await makeIssued(owner, tid, c2.id, '50');
    const invOther = await makeIssued(other, tidOther, cOther.id, '50');

    // Wrong-party allocation (400), cross-tenant allocation (404), excess allocation (400/409)
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payments', {
          partyId: c1.id,
          methodId: refs.method('Cash'),
          direction: 'IN',
          bookDate: '2026-12-02',
          amount: '50',
          allocations: [{ invoiceId: invC2, amount: '50' }],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payments', {
          partyId: c1.id,
          methodId: refs.method('Cash'),
          direction: 'IN',
          bookDate: '2026-12-02',
          amount: '50',
          allocations: [{ invoiceId: invOther, amount: '50' }],
        })
      ).statusCode,
    ).toBe(404);
    expect(
      [400, 409].includes(
        (
          await apiReq(owner, tid, 'POST', '/payments', {
            partyId: c1.id,
            methodId: refs.method('Cash'),
            direction: 'IN',
            bookDate: '2026-12-02',
            amount: '100',
            allocations: [{ invoiceId: inv1, amount: '50' }],
          })
        ).statusCode,
      ),
    ).toBe(true);

    // Multi-allocation payment + replay
    const pk = randKey();
    const p1 = await apiReq(
      owner,
      tid,
      'POST',
      '/payments',
      {
        partyId: c1.id,
        methodId: refs.method('Cash'),
        direction: 'IN',
        bookDate: '2026-12-02',
        amount: '100',
        allocations: [
          { invoiceId: inv1, amount: '40' },
          { invoiceId: inv2, amount: '60' },
        ],
      },
      pk,
    );
    expect(p1.statusCode, p1.body).toBe(201);
    const pid = p1.json<{ data: { id: string } }>().data.id;
    const pReplay = await apiReq(
      owner,
      tid,
      'POST',
      '/payments',
      {
        partyId: c1.id,
        methodId: refs.method('Cash'),
        direction: 'IN',
        bookDate: '2026-12-02',
        amount: '100.00',
        allocations: [
          { invoiceId: inv1, amount: '40.00' },
          { invoiceId: inv2, amount: '60.00' },
        ],
      },
      pk,
    );
    expect(pReplay.statusCode).toBe(200);
    expect(pReplay.headers['idempotency-replayed']).toBe('true');
    expect((await apiReq(owner, tid, 'GET', `/payments/${pid}`)).statusCode).toBe(200);

    // Unregistered web mutation method PUT /invoices/:id rejected 403/404
    const web = await loginWeb(owner.email);
    expect(
      [403, 404].includes(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/v1/tenants/${tid}/invoices/${inv1}`,
            headers: { origin, cookie: web.cookie, 'x-csrf-token': web.csrfToken },
            payload: {},
            remoteAddress: nextIp(),
          })
        ).statusCode,
      ),
    ).toBe(true);

    // Concurrent membership revocation + invoice creation, then immediate 404 (D-031 private miss)
    const staff = await createUser();
    const sm = await inviteAndAccept(owner, tid, staff, 'Staff');
    const [revRes, invRes] = await Promise.all([
      apiReq(owner, tid, 'PATCH', `/members/${sm.membershipId}`, { version: 1, status: 'REVOKED' }),
      apiReq(staff, tid, 'POST', '/invoices', {
        partyId: c1.id,
        bookDate: '2026-12-03',
        lines: [{ description: 'Race', quantity: '1', unitPrice: '5' }],
      }),
    ]);
    expect(revRes.statusCode).toBe(200);
    expect([201, 403, 404]).toContain(invRes.statusCode);
    expect(
      (
        await apiReq(staff, tid, 'POST', '/invoices', {
          partyId: c1.id,
          bookDate: '2026-12-03',
          lines: [{ description: 'After revoke', quantity: '1', unitPrice: '5' }],
        })
      ).statusCode,
    ).toBe(404);

    // Suspended business blocks financial mutation (403)
    await inTenantAdmin(tid, (c) =>
      c.query(`UPDATE tenants SET status = 'SUSPENDED' WHERE id = $1`, [tid]),
    );
    expect(
      (
        await apiReq(owner, tid, 'POST', '/invoices', {
          partyId: c1.id,
          bookDate: '2026-12-03',
          lines: [{ description: 'Suspended', quantity: '1', unitPrice: '5' }],
        })
      ).statusCode,
    ).toBe(403);
  });
});

describe('Phase 09.H — Closeout chronological date, reversal & cash-bypass regressions', () => {
  it('prevents allocations and reversals from preceding underlying source or allocation-undo dates', async () => {
    const owner = await createUser();
    const tid = await createTenant(owner, 'Chrono Co');
    const refs = await getRefs(owner, tid);
    const cust = (
      await apiReq(owner, tid, 'POST', '/customers', { code: 'CH-C', name: 'Chrono Buyer' })
    ).json<{ data: { id: string } }>().data;
    const supp = (
      await apiReq(owner, tid, 'POST', '/suppliers', { code: 'CH-S', name: 'Chrono Vendor' })
    ).json<{ data: { id: string } }>().data;

    // 1. Future-dated invoice (2026-12-10) & credit supplier bill (2026-12-10)
    const invDraft = (
      await apiReq(owner, tid, 'POST', '/invoices', {
        partyId: cust.id,
        bookDate: '2026-12-10',
        lines: [{ description: 'Future item', quantity: '1', unitPrice: '100' }],
      })
    ).json<{ data: { id: string } }>().data;
    expect(
      (await apiReq(owner, tid, 'POST', `/invoices/${invDraft.id}/issue`, { version: 1 }))
        .statusCode,
    ).toBe(200);

    const billDraft = (
      await apiReq(owner, tid, 'POST', '/expenses', {
        categoryId: refs.cat('Services'),
        supplierId: supp.id,
        bookDate: '2026-12-10',
        amount: '80',
        description: 'Future bill',
      })
    ).json<{ data: { id: string } }>().data;
    expect(
      (await apiReq(owner, tid, 'POST', `/expenses/${billDraft.id}/post`, { version: 1 }))
        .statusCode,
    ).toBe(200);

    // Inline API-057 allocation preceding invoice/bill book_date rejected (400)
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payments', {
          partyId: cust.id,
          methodId: refs.method('Cash'),
          direction: 'IN',
          bookDate: '2026-12-05',
          amount: '100',
          allocations: [{ invoiceId: invDraft.id, amount: '100' }],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payments', {
          partyId: supp.id,
          methodId: refs.method('Bank'),
          direction: 'OUT',
          bookDate: '2026-12-05',
          amount: '80',
          allocations: [{ expenseId: billDraft.id, amount: '80' }],
        })
      ).statusCode,
    ).toBe(400);

    // Proper workflow: record unapplied advance on 2026-12-05, allocate on/after 2026-12-10
    const advC = (
      await apiReq(owner, tid, 'POST', '/payments', {
        partyId: cust.id,
        methodId: refs.method('Cash'),
        direction: 'IN',
        bookDate: '2026-12-05',
        amount: '100',
      })
    ).json<{ data: { id: string } }>().data;
    const advS = (
      await apiReq(owner, tid, 'POST', '/payments', {
        partyId: supp.id,
        methodId: refs.method('Bank'),
        direction: 'OUT',
        bookDate: '2026-12-05',
        amount: '80',
      })
    ).json<{ data: { id: string } }>().data;

    // Standalone API-058 preceding payment (2026-12-04) or target (2026-12-07) rejected (400)
    expect(
      (
        await apiReq(owner, tid, 'POST', `/payments/${advC.id}/allocations`, {
          bookDate: '2026-12-04',
          allocations: [{ invoiceId: invDraft.id, amount: '100' }],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await apiReq(owner, tid, 'POST', `/payments/${advC.id}/allocations`, {
          bookDate: '2026-12-07',
          allocations: [{ invoiceId: invDraft.id, amount: '100' }],
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await apiReq(owner, tid, 'POST', `/payments/${advS.id}/allocations`, {
          bookDate: '2026-12-07',
          allocations: [{ expenseId: billDraft.id, amount: '80' }],
        })
      ).statusCode,
    ).toBe(400);

    // Allocate on 2026-12-10 succeeds; historical asOf 2026-12-07 shows advance with 0.00 AR/AP (never negative)
    expect(
      (
        await apiReq(owner, tid, 'POST', `/payments/${advC.id}/allocations`, {
          bookDate: '2026-12-10',
          allocations: [{ invoiceId: invDraft.id, amount: '100' }],
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await apiReq(owner, tid, 'POST', `/payments/${advS.id}/allocations`, {
          bookDate: '2026-12-10',
          allocations: [{ expenseId: billDraft.id, amount: '80' }],
        })
      ).statusCode,
    ).toBe(201);

    const recvMid = (await apiReq(owner, tid, 'GET', '/reports/receivables?asOf=2026-12-07')).json<{
      data: { summary: Record<string, unknown> };
    }>().data;
    expect(recvMid.summary).toMatchObject({ totalBalance: '0.00', totalAdvance: '100.00' });
    const payMid = (await apiReq(owner, tid, 'GET', '/reports/payables?asOf=2026-12-07')).json<{
      data: { summary: Record<string, unknown> };
    }>().data;
    expect(payMid.summary).toMatchObject({ totalBalance: '0.00', totalAdvance: '80.00' });
    const recvEnd = (await apiReq(owner, tid, 'GET', '/reports/receivables?asOf=2026-12-10')).json<{
      data: { summary: Record<string, unknown> };
    }>().data;
    expect(recvEnd.summary).toMatchObject({ totalBalance: '0.00', totalAdvance: '0.00' });

    // 2. Reversal cannot precede a released/undone external allocation journal
    const inv2 = (
      await apiReq(owner, tid, 'POST', '/invoices', {
        partyId: cust.id,
        bookDate: '2026-12-01',
        lines: [{ description: 'Item', quantity: '1', unitPrice: '50' }],
      })
    ).json<{ data: { id: string } }>().data;
    expect(
      (await apiReq(owner, tid, 'POST', `/invoices/${inv2.id}/issue`, { version: 1 })).statusCode,
    ).toBe(200);
    const p1 = (
      await apiReq(owner, tid, 'POST', '/payments', {
        partyId: cust.id,
        methodId: refs.method('Cash'),
        direction: 'IN',
        bookDate: '2026-12-05',
        amount: '50',
        allocations: [{ invoiceId: inv2.id, amount: '50' }],
      })
    ).json<{ data: { id: string } }>().data;
    expect(
      (
        await apiReq(owner, tid, 'POST', `/payments/${p1.id}/reversals`, {
          bookDate: '2026-12-08',
          reason: 'Undo payment',
        })
      ).statusCode,
    ).toBe(201);
    // Cancelling inv2 on 2026-12-03 (< undo date 2026-12-08) rejected 400; 2026-12-08 succeeds
    expect(
      (
        await apiReq(owner, tid, 'POST', `/invoices/${inv2.id}/cancellations`, {
          bookDate: '2026-12-03',
          reason: 'Backdated before undo',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await apiReq(owner, tid, 'POST', `/invoices/${inv2.id}/cancellations`, {
          bookDate: '2026-12-08',
          reason: 'Valid cancel after undo',
        })
      ).statusCode,
    ).toBe(201);

    // 3. Payment reversal cannot precede a reversed standalone API-058 allocation
    const inv3 = (
      await apiReq(owner, tid, 'POST', '/invoices', {
        partyId: cust.id,
        bookDate: '2026-12-01',
        lines: [{ description: 'Item 3', quantity: '1', unitPrice: '40' }],
      })
    ).json<{ data: { id: string } }>().data;
    expect(
      (await apiReq(owner, tid, 'POST', `/invoices/${inv3.id}/issue`, { version: 1 })).statusCode,
    ).toBe(200);
    const p2 = (
      await apiReq(owner, tid, 'POST', '/payments', {
        partyId: cust.id,
        methodId: refs.method('Cash'),
        direction: 'IN',
        bookDate: '2026-12-01',
        amount: '40',
      })
    ).json<{ data: { id: string } }>().data;
    const alloc2 = (
      await apiReq(owner, tid, 'POST', `/payments/${p2.id}/allocations`, {
        bookDate: '2026-12-05',
        allocations: [{ invoiceId: inv3.id, amount: '40' }],
      })
    ).json<{ data: { journal: { id: string } } }>().data;
    expect(
      (
        await apiReq(owner, tid, 'POST', `/transactions/${alloc2.journal.id}/reversals`, {
          bookDate: '2026-12-08',
          reason: 'Undo alloc',
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await apiReq(owner, tid, 'POST', `/payments/${p2.id}/reversals`, {
          bookDate: '2026-12-06',
          reason: 'Before alloc undo',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await apiReq(owner, tid, 'POST', `/payments/${p2.id}/reversals`, {
          bookDate: '2026-12-08',
          reason: 'After alloc undo',
        })
      ).statusCode,
    ).toBe(201);
  });

  it('blocks MANUAL cash/bank and TRANSFER without payments.record and rejects archived-party overpayment with allocation', async () => {
    const owner = await createUser();
    const clerk = await createUser();
    const tid = await createTenant(owner, 'AuthClose Co');
    const refs = await getRefs(owner, tid);
    const role = (
      await apiReq(owner, tid, 'POST', '/roles', {
        name: 'Ledger No Cash',
        permissions: [
          'business.switch',
          'business.read',
          'ledger.post',
          'ledger.read',
          'transactions.post',
          'transactions.read',
        ],
      })
    ).json<{ data: { id: string; name: string } }>().data;
    await inviteAndAccept(owner, tid, clerk, role.name);

    // MANUAL touching CASH without payments.record -> 403
    expect(
      (
        await apiReq(clerk, tid, 'POST', '/ledger/entries', {
          kind: 'MANUAL',
          bookDate: '2026-12-01',
          description: 'Cash bypass',
          lines: [
            { accountId: refs.byCode('1000'), side: 'DEBIT', amount: '10' },
            { accountId: refs.byCode('4000'), side: 'CREDIT', amount: '10' },
          ],
        })
      ).statusCode,
    ).toBe(403);

    // TRANSFER without payments.record -> 403
    expect(
      (
        await apiReq(clerk, tid, 'POST', '/transactions', {
          kind: 'TRANSFER',
          bookDate: '2026-12-01',
          description: 'Transfer bypass',
          fromAccountId: refs.byCode('1000'),
          toAccountId: refs.byCode('1010'),
          amount: '10',
        })
      ).statusCode,
    ).toBe(403);

    // Archived customer with 50.00 due: paying 60.00 with 50.00 inline allocation rejected 409
    const cust = (
      await apiReq(owner, tid, 'POST', '/customers', { code: 'AC-1', name: 'Arch Cust' })
    ).json<{ data: { id: string } }>().data;
    const inv = (
      await apiReq(owner, tid, 'POST', '/invoices', {
        partyId: cust.id,
        bookDate: '2026-12-01',
        lines: [{ description: 'Item', quantity: '1', unitPrice: '50' }],
      })
    ).json<{ data: { id: string } }>().data;
    expect(
      (await apiReq(owner, tid, 'POST', `/invoices/${inv.id}/issue`, { version: 1 })).statusCode,
    ).toBe(200);
    expect((await apiReq(owner, tid, 'POST', `/customers/${cust.id}/archive`)).statusCode).toBe(
      200,
    );
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payments', {
          partyId: cust.id,
          methodId: refs.method('Cash'),
          direction: 'IN',
          bookDate: '2026-12-02',
          amount: '60',
          allocations: [{ invoiceId: inv.id, amount: '50' }],
        })
      ).statusCode,
    ).toBe(409);
    // Exact 50.00 settlement succeeds
    expect(
      (
        await apiReq(owner, tid, 'POST', '/payments', {
          partyId: cust.id,
          methodId: refs.method('Cash'),
          direction: 'IN',
          bookDate: '2026-12-02',
          amount: '50',
          allocations: [{ invoiceId: inv.id, amount: '50' }],
        })
      ).statusCode,
    ).toBe(201);
  });
});
