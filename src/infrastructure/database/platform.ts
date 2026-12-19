import { PrismaClient, type Prisma } from '../../../generated/prisma/client.ts';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { ApplicationError } from '../../shared/problems.ts';

// D-041 is a closed allowlist. Include PUBLIC, inherited grants and unexpected relations.
const expected = [
  'announcements.approved_by_id:SELECT',
  'announcements.approved_by_id:UPDATE',
  'announcements.archived_at:SELECT',
  'announcements.audience:INSERT',
  'announcements.audience:SELECT',
  'announcements.author_id:INSERT',
  'announcements.author_id:SELECT',
  'announcements.body:INSERT',
  'announcements.body:SELECT',
  'announcements.id:SELECT',
  'announcements.published_at:SELECT',
  'announcements.published_at:UPDATE',
  'announcements.title:INSERT',
  'announcements.title:SELECT',
  'operator_mfa_factors.confirmed_at:SELECT',
  'operator_mfa_factors.encrypted_secret:SELECT',
  'operator_mfa_factors.last_counter:SELECT',
  'operator_mfa_factors.last_counter:UPDATE',
  'operator_mfa_factors.user_id:SELECT',
  'permissions.code:SELECT',
  'permissions.id:SELECT',
  'permissions.scope:SELECT',
  'platform_assignments.role_id:SELECT',
  'platform_assignments.user_id:SELECT',
  'platform_audit.action:INSERT',
  'platform_audit.action:SELECT',
  'platform_audit.actor_id:INSERT',
  'platform_audit.actor_id:SELECT',
  'platform_audit.id:SELECT',
  'platform_audit.occurred_at:SELECT',
  'platform_audit.outcome:INSERT',
  'platform_audit.outcome:SELECT',
  'platform_audit.reason:INSERT',
  'platform_audit.reason:SELECT',
  'platform_audit.request_id:INSERT',
  'platform_audit.request_id:SELECT',
  'platform_audit.resource:INSERT',
  'platform_audit.resource:SELECT',
  'platform_audit.resource_id:INSERT',
  'platform_audit.resource_id:SELECT',
  'platform_grants.permission_id:INSERT',
  'platform_grants.permission_id:SELECT',
  'platform_grants.role_id:INSERT',
  'platform_grants.role_id:SELECT',
  'platform_grants.scope:SELECT',
  'platform_operation_intents.actor_id:INSERT',
  'platform_operation_intents.actor_id:SELECT',
  'platform_operation_intents.fingerprint:INSERT',
  'platform_operation_intents.fingerprint:SELECT',
  'platform_operation_intents.key:INSERT',
  'platform_operation_intents.key:SELECT',
  'platform_operation_intents.operation:INSERT',
  'platform_operation_intents.operation:SELECT',
  'platform_operation_intents.result:INSERT',
  'platform_operation_intents.result:SELECT',
  'platform_outbox.announcement_id:INSERT',
  'platform_refresh_verifiers.consumed_at:SELECT',
  'platform_refresh_verifiers.consumed_at:UPDATE',
  'platform_refresh_verifiers.digest:INSERT',
  'platform_refresh_verifiers.digest:SELECT',
  'platform_refresh_verifiers.expires_at:INSERT',
  'platform_refresh_verifiers.expires_at:SELECT',
  'platform_refresh_verifiers.session_id:INSERT',
  'platform_refresh_verifiers.session_id:SELECT',
  'platform_roles.id:SELECT',
  'platform_roles.name:SELECT',
  'platform_roles.version:SELECT',
  'platform_roles.version:UPDATE',
  'platform_sessions.authenticated_at:INSERT',
  'platform_sessions.authenticated_at:SELECT',
  'platform_sessions.authenticated_at:UPDATE',
  'platform_sessions.created_at:INSERT',
  'platform_sessions.created_at:SELECT',
  'platform_sessions.expires_at:INSERT',
  'platform_sessions.expires_at:SELECT',
  'platform_sessions.id:INSERT',
  'platform_sessions.id:SELECT',
  'platform_sessions.last_seen_at:INSERT',
  'platform_sessions.last_seen_at:SELECT',
  'platform_sessions.last_seen_at:UPDATE',
  'platform_sessions.revoked_at:SELECT',
  'platform_sessions.revoked_at:UPDATE',
  'platform_sessions.user_id:INSERT',
  'platform_sessions.user_id:SELECT',
  'platform_settings.key:SELECT',
  'platform_settings.updated_at:SELECT',
  'platform_settings.updated_at:UPDATE',
  'platform_settings.updated_by_id:SELECT',
  'platform_settings.updated_by_id:UPDATE',
  'platform_settings.value_json:SELECT',
  'platform_settings.value_json:UPDATE',
  'platform_settings.version:SELECT',
  'platform_settings.version:UPDATE',
  'users.created_at:SELECT',
  'users.disabled_at:SELECT',
  'users.email:SELECT',
  'users.id:SELECT',
  'users.verified_at:SELECT',
  'users.version:SELECT',
].join();

export type Tx = Prisma.TransactionClient;
export function platformStore(connectionString: string) {
  const pool = new pg.Pool({
    connectionString,
    max: 4,
    connectionTimeoutMillis: 2000,
    statement_timeout: 4000,
  });
  pool.on('error', () => {
    /* failed transactions surface as unavailable */
  });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool, { disposeExternalPool: false }) });
  return {
    async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      try {
        return await prisma.$transaction(async (tx) => {
          const [safe] = await tx.$queryRaw<{ ok: boolean; grants: string[] }[]>`
 SELECT current_user='kf_platform' AND current_user=session_user AND NOT (rolsuper OR rolbypassrls OR rolinherit OR rolcreatedb OR rolcreaterole OR rolreplication)
 AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid)
 AND NOT has_schema_privilege('public','CREATE')
 AND NOT has_column_privilege('users','password_hash','SELECT')
 AND NOT has_any_column_privilege('refresh_verifiers','SELECT')
 AND NOT has_any_column_privilege('invoices','SELECT')
 AND NOT has_any_column_privilege('platform_audit','UPDATE')
 AND NOT has_table_privilege('platform_audit','DELETE')
 AND NOT EXISTS(SELECT 1 FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND
 (c.relowner=r.oid OR (c.relkind IN ('r','p','v','m') AND
 (has_table_privilege(c.oid,'TRUNCATE,TRIGGER') OR (c.relname<>'platform_grants' AND has_table_privilege(c.oid,'DELETE'))))))
 AND has_table_privilege('platform_grants','DELETE')
 AND NOT EXISTS(SELECT 1 FROM pg_proc f WHERE f.pronamespace='public'::regnamespace AND f.prosecdef
 AND has_function_privilege(f.oid,'EXECUTE') AND f.proname NOT IN ('kf_platform_account','kf_platform_members','kf_platform_registry','kf_platform_transition'))
 AS ok, ARRAY(SELECT c.relname||'.'||a.attname||':'||p
 FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
 CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p
 WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m')
 AND a.attnum>0 AND NOT a.attisdropped AND has_column_privilege(c.oid,a.attnum,p)) AS grants
 FROM pg_roles r WHERE rolname=current_user`;
          if (!safe?.ok || safe.grants.sort().join() !== expected) throw new ApplicationError(503);
          return fn(tx);
        });
      } catch (e) {
        if (e instanceof ApplicationError) throw e;
        throw new ApplicationError(503);
      }
    },
    async close() {
      await prisma.$disconnect();
      await pool.end();
    },
  };
}

export async function audit(
  tx: Tx,
  request: string,
  actor: string | null,
  action: string,
  resource: string,
  target: string,
  reason?: string,
  outcome = 'ALLOWED',
) {
  await tx.$executeRaw`INSERT INTO platform_audit(actor_id,action,resource,resource_id,request_id,outcome,reason) VALUES(${actor}::uuid,${action},${resource},${target}::uuid,${request}::uuid,${outcome},${reason ?? null})`;
}
export async function operator(tx: Tx, id: string) {
  const [row] = await tx.$queryRaw<{ email: string; roles: string[]; permissions: string[] }[]>`
 SELECT u.email,array_agg(DISTINCT r.name ORDER BY r.name) roles,array_agg(DISTINCT p.code ORDER BY p.code) permissions
 FROM users u JOIN operator_mfa_factors f ON f.user_id=u.id
 JOIN platform_assignments a ON a.user_id=u.id JOIN platform_roles r ON r.id=a.role_id
 JOIN platform_grants g ON g.role_id=r.id JOIN permissions p ON p.id=g.permission_id
 WHERE u.id=${id}::uuid AND u.verified_at IS NOT NULL AND u.disabled_at IS NULL AND p.scope='PLATFORM' AND p.code NOT LIKE 'platform.support.%'
 GROUP BY u.email`;
  if (!row) throw new ApplicationError(401);
  return row;
}
export async function lockConsole(tx: Tx, exclusive: boolean) {
  // Serialise directory and role changes against authentication and permission resolution.
  if (exclusive) await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(110041)`;
  else await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock_shared(110041)`;
}
