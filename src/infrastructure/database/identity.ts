import pg from 'pg';
import type { Config } from '../../config/env.ts';
import type { AuthConfig } from '../../config/auth.ts';
import { ApplicationError } from '../../shared/problems.ts';

// Compare effective column permissions, including implicit table and PUBLIC grants.
const permitted = [
  'challenges.digest:INSERT',
  'challenges.digest:SELECT',
  'challenges.expires_at:INSERT',
  'challenges.expires_at:SELECT',
  'challenges.purpose:INSERT',
  'challenges.purpose:SELECT',
  'challenges.used_at:SELECT',
  'challenges.used_at:UPDATE',
  'challenges.user_id:INSERT',
  'challenges.user_id:SELECT',
  'devices.id:SELECT',
  'devices.label:INSERT',
  'devices.label:SELECT',
  'devices.revoked_at:SELECT',
  'devices.user_id:INSERT',
  'devices.user_id:SELECT',
  'platform_assignments.user_id:SELECT',
  'platform_audit.action:INSERT',
  'platform_audit.actor_id:INSERT',
  'platform_audit.outcome:INSERT',
  'platform_audit.request_id:INSERT',
  'platform_audit.resource:INSERT',
  'platform_audit.resource_id:INSERT',
  'refresh_verifiers.consumed_at:SELECT',
  'refresh_verifiers.consumed_at:UPDATE',
  'refresh_verifiers.digest:INSERT',
  'refresh_verifiers.digest:SELECT',
  'refresh_verifiers.expires_at:INSERT',
  'refresh_verifiers.expires_at:SELECT',
  'refresh_verifiers.issued_at:SELECT',
  'refresh_verifiers.session_id:INSERT',
  'refresh_verifiers.session_id:SELECT',
  'sessions.audience:INSERT',
  'sessions.audience:SELECT',
  'sessions.created_at:SELECT',
  'sessions.device_id:INSERT',
  'sessions.device_id:SELECT',
  'sessions.expires_at:INSERT',
  'sessions.expires_at:SELECT',
  'sessions.id:SELECT',
  'sessions.revoked_at:SELECT',
  'sessions.revoked_at:UPDATE',
  'sessions.user_id:INSERT',
  'sessions.user_id:SELECT',
  'users.disabled_at:SELECT',
  'users.email:INSERT',
  'users.email:SELECT',
  'users.id:SELECT',
  'users.password_hash:INSERT',
  'users.password_hash:SELECT',
  'users.password_hash:UPDATE',
  'users.verified_at:SELECT',
  'users.verified_at:UPDATE',
];
async function verify(db: pg.PoolClient) {
  const result = await db.query<{ safe: boolean; grants: string[] }>(`
 SELECT current_user='kf_identity' AND session_user=current_user AND NOT
 (rolinherit OR rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls
 OR has_schema_privilege('public','CREATE')
 OR EXISTS(SELECT FROM pg_auth_members WHERE member=r.oid)
 OR EXISTS(SELECT FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND
 (c.relowner=r.oid OR (c.relkind='r' AND has_table_privilege(c.oid,'TRUNCATE,DELETE,TRIGGER')))))
 AND coalesce(current_setting('khata.tenant_id',true),'')='' AS safe,
 ARRAY(SELECT c.relname||'.'||a.attname||':'||p
 FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
 CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p
 WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m')
 AND a.attnum>0 AND NOT a.attisdropped AND has_column_privilege(c.oid,a.attnum,p)) AS grants
 FROM pg_roles r WHERE rolname=current_user`);
  const row = result.rows[0];
  if (!row?.safe || row.grants.sort().join() !== permitted.join()) throw new ApplicationError(503);
}

export interface Account {
  id: string;
  email: string;
  verified: boolean;
  blocked: boolean;
  operator?: boolean;
}
export interface Family {
  id: string;
  user_id: string;
  expires_at: Date;
  created_at: Date;
  device_id: string;
  active: boolean;
}
type Verifier = Family & { used: boolean; valid: boolean };
function repository(db: pg.PoolClient) {
  async function one<T extends pg.QueryResultRow>(sql: string, values: unknown[]) {
    return (await db.query<T>(sql, values)).rows[0];
  }
  const family = `SELECT s.id,s.user_id,s.device_id,s.created_at,s.expires_at,
 (s.audience='TENANT' AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND d.revoked_at IS NULL) AS active`;
  const join = ' FROM sessions s JOIN devices d ON d.id=s.device_id AND d.user_id=s.user_id ';
  return {
    async audit(
      request: string,
      action: string,
      actor?: string,
      sid?: string,
      outcome = 'SUCCESS',
    ) {
      await db.query(
        'INSERT INTO platform_audit(actor_id,action,resource,resource_id,request_id,outcome) VALUES ($1,$2,$3,$4,$5,$6)',
        [
          actor ?? null,
          action,
          sid ? 'SESSION' : actor ? 'USER' : 'REQUEST',
          sid ?? actor ?? request,
          request,
          outcome,
        ],
      );
    },
    async register(email: string, hash: string) {
      return one<{ id: string }>(
        'INSERT INTO users(email,password_hash) VALUES ($1,$2) ON CONFLICT(email) DO NOTHING RETURNING id',
        [email, hash],
      );
    },
    async lookup(email: string) {
      return one<{ id: string }>('SELECT id FROM users WHERE email=$1', [email]);
    },
    async lock(id: string) {
      const user = await one<Account>(
        'SELECT id,email,verified_at IS NOT NULL AS verified,disabled_at IS NOT NULL AS blocked FROM users WHERE id=$1 FOR UPDATE',
        [id],
      );
      if (user && (await one('SELECT user_id FROM platform_assignments WHERE user_id=$1', [id]))) {
        user.blocked = true;
        user.operator = true;
      }
      return user;
    },
    async isEligible(id: string) {
      const row = await one<{ ok: boolean }>(
        'SELECT (verified_at IS NOT NULL AND disabled_at IS NULL AND NOT EXISTS (SELECT 1 FROM platform_assignments WHERE user_id = $1)) AS ok FROM users WHERE id = $1',
        [id],
      );
      return row?.ok === true;
    },
    async password(id: string) {
      return (
        await one<{ password_hash: string }>('SELECT password_hash FROM users WHERE id=$1', [id])
      )?.password_hash;
    },
    async replace(id: string, hash: string) {
      await db.query('UPDATE users SET password_hash=$2 WHERE id=$1', [id, hash]);
    },
    async confirm(id: string) {
      await db.query('UPDATE users SET verified_at=clock_timestamp() WHERE id=$1', [id]);
    },
    async retire(id: string, purpose: string) {
      await db.query(
        'UPDATE challenges SET used_at=clock_timestamp() WHERE user_id=$1 AND purpose=$2 AND used_at IS NULL',
        [id, purpose],
      );
    },
    async challenge(id: string, purpose: string, digest: string, seconds: number) {
      await db.query(
        "INSERT INTO challenges(user_id,purpose,digest,expires_at) VALUES ($1,$2,$3,clock_timestamp()+$4*interval '1 second')",
        [id, purpose, digest, seconds],
      );
    },
    challengeOwner: (digest: string, purpose: string) =>
      one<{ user_id: string }>('SELECT user_id FROM challenges WHERE digest=$1 AND purpose=$2', [
        digest,
        purpose,
      ]),
    async consume(id: string, digest: string, purpose: string) {
      return (
        (
          await db.query(
            'UPDATE challenges SET used_at=clock_timestamp() WHERE user_id=$1 AND digest=$2 AND purpose=$3 AND expires_at>clock_timestamp() AND used_at IS NULL',
            [id, digest, purpose],
          )
        ).rowCount === 1
      );
    },
    async start(id: string, label: string, seconds: number) {
      const device = await one<{ id: string }>(
        'INSERT INTO devices(user_id,label) VALUES ($1,$2) RETURNING id',
        [id, label],
      );
      const next = await one<{ id: string; expires_at: Date }>(
        "INSERT INTO sessions(user_id,device_id,audience,expires_at) VALUES ($1,$2,'TENANT',clock_timestamp()+$3*interval '1 second') RETURNING id,expires_at",
        [id, device?.id, seconds],
      );
      if (!next) throw new ApplicationError(503);
      return next;
    },
    async insertVerifier(sid: string, digest: string, until: Date, idle: number) {
      await db.query(
        "INSERT INTO refresh_verifiers(session_id,digest,expires_at) VALUES ($1,$2,least($3::timestamptz,clock_timestamp()+$4*interval '1 second'))",
        [sid, digest, until, idle],
      );
    },
    owner: (digest: string) =>
      one<{ user_id: string }>(
        'SELECT s.user_id FROM refresh_verifiers v JOIN sessions s ON s.id=v.session_id WHERE v.digest=$1',
        [digest],
      ),
    verifier: (digest: string) =>
      one<Verifier>(
        family +
          ', v.consumed_at IS NOT NULL AS used,v.expires_at>clock_timestamp() AS valid' +
          join +
          'JOIN refresh_verifiers v ON v.session_id=s.id WHERE v.digest=$1 FOR UPDATE OF s,v',
        [digest],
      ),
    consumeRefresh: (digest: string) =>
      one(
        'UPDATE refresh_verifiers SET consumed_at=clock_timestamp() WHERE digest=$1 AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING session_id',
        [digest],
      ),
    current: (id: string, sid: string) =>
      one<Family>(
        family +
          join +
          ' JOIN refresh_verifiers v ON v.session_id=s.id WHERE s.user_id=$1 AND s.id=$2 AND v.consumed_at IS NULL AND v.expires_at>clock_timestamp() FOR UPDATE OF s',
        [id, sid],
      ),
    async revoke(id: string, sid?: string) {
      return (
        await db.query(
          "UPDATE sessions SET revoked_at=clock_timestamp() WHERE user_id=$1 AND audience='TENANT' AND revoked_at IS NULL AND ($2::uuid IS NULL OR id=$2)",
          [id, sid ?? null],
        )
      ).rowCount;
    },
    async sessions(id: string) {
      return (
        await db.query<{
          id: string;
          label: string;
          created_at: Date;
          issued_at: Date;
          expires_at: Date;
        }>(
          `SELECT s.id,d.label,s.created_at,v.issued_at,least(s.expires_at,v.expires_at) AS expires_at ` +
            join +
            `
      JOIN refresh_verifiers v ON v.session_id=s.id WHERE s.user_id=$1 AND s.audience='TENANT' AND s.revoked_at IS NULL AND d.revoked_at IS NULL AND v.consumed_at IS NULL AND v.expires_at>clock_timestamp() AND s.expires_at>clock_timestamp() ORDER BY s.created_at DESC,s.id`,
          [id],
        )
      ).rows;
    },
  };
}
export type Identity = ReturnType<typeof repository>;
export function identityStore(c: Config, auth: AuthConfig, onFailure: () => void) {
  const pool = new pg.Pool({
    connectionString: auth.IDENTITY_DATABASE_URL,
    max: auth.IDENTITY_POOL_MAX,
    connectionTimeoutMillis: c.CONNECT_TIMEOUT_MS,
    idleTimeoutMillis: c.DB_IDLE_MS,
    statement_timeout: c.DB_QUERY_MS,
    query_timeout: c.DB_QUERY_MS + 500,
    idle_in_transaction_session_timeout: c.DB_TRANSACTION_MS,
  });
  pool.on('error', onFailure);
  async function transaction<T>(work: (repo: Identity) => Promise<T>): Promise<T> {
    const db = await pool.connect().catch(() => {
      throw new ApplicationError(503);
    });
    let discard = false;
    try {
      await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await db.query('SET LOCAL search_path=pg_catalog,public,pg_temp');
      await verify(db);
      const result = await work(repository(db));
      await db.query('COMMIT');
      return result;
    } catch (e) {
      try {
        await db.query('ROLLBACK');
      } catch {
        discard = true;
      }
      if (e instanceof ApplicationError) throw e;
      throw new ApplicationError(503);
    } finally {
      db.release(discard);
    }
  }
  return {
    transaction,
    ready: () => transaction(() => Promise.resolve(true)),
    close: () => pool.end(),
  };
}
export type Store = ReturnType<typeof identityStore>;
