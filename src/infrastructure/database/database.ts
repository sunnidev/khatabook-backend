import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../../../generated/prisma/client.ts';
import { z } from 'zod';
import type { Config } from '../../config/env.ts';

export interface VerifiedScope {
  readonly tenantId: string;
}
export interface UserMembershipRow {
  tenant_id: string;
  tenant_slug: string;
  tenant_name: string;
  tenant_status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
  membership_id: string;
  membership_status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
  membership_version: number;
  role_names: string[];
}
export interface InvitationLookupRow {
  tenant_id: string;
  id: string;
  role_id: string;
  email: string;
  invited_by_id: string | null;
  expires_at: Date;
  accepted_at: Date | null;
  revoked_at: Date | null;
}
export interface CreationIntentRow {
  id: string;
  fingerprint: string;
  tenant_id: string;
  created_at: Date;
}

const uuid = z.uuid();
const uuidArray = z.array(uuid);
const digest43 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const clientKeySchema = z
  .string()
  .min(8)
  .max(128)
  .refine((v) => v.trim().length >= 8 && /^[\x21-\x7e]+$/.test(v));
const fingerprint64 = z.string().regex(/^[a-f0-9]{64}$/);

function delegates(tx: Prisma.TransactionClient, tenantId: string) {
  // Deliberately exclude raw SQL, global identities, platform and the client lifecycle.
  return Object.freeze({
    tenant: tx.tenant,
    tenantSettings: tx.tenantSettings,
    membership: tx.membership,
    tenantRole: tx.tenantRole,
    tenantGrant: tx.tenantGrant,
    roleAssignment: tx.roleAssignment,
    invitation: tx.invitation,
    party: tx.party,
    address: tx.address,
    account: tx.account,
    expenseCategory: tx.expenseCategory,
    paymentMethod: tx.paymentMethod,
    documentSeries: tx.documentSeries,
    operationIntent: tx.operationIntent,
    journal: tx.journal,
    journalLine: tx.journalLine,
    invoice: tx.invoice,
    invoiceLine: tx.invoiceLine,
    expense: tx.expense,
    payment: tx.payment,
    allocation: tx.allocation,
    auditEvent: tx.auditEvent,
    outboxEvent: tx.outboxEvent,
    delivery: tx.delivery,
    inboxItem: tx.inboxItem,
    exportRequest: tx.exportRequest,
    fileAsset: tx.fileAsset,
    tenantPermissions() {
      return tx.permission.findMany({
        where: { scope: 'TENANT' },
        select: { id: true, code: true },
        orderBy: { code: 'asc' },
      });
    },
    async now() {
      const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      return row?.now ?? new Date();
    },
    async memberEmails() {
      const rows = await tx.$queryRaw<{ user_id: string; email: string }[]>`
        SELECT user_id, email FROM public.kf_lookup_tenant_member_emails(${tenantId}::uuid)`;
      return new Map(rows.map((r) => [r.user_id, r.email]));
    },
    async insertTenant(data: { slug: string; name: string }) {
      const [row] = await tx.$queryRaw<
        {
          id: string;
          slug: string;
          name: string;
          status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
          created_at: Date;
          archived_at: Date | null;
        }[]
      >`INSERT INTO public.tenants(id, slug, name) VALUES (${tenantId}::uuid, ${data.slug}, ${data.name})
        RETURNING id, slug, name, status, created_at, archived_at`;
      if (!row) throw new Error('Tenant insert returned no row');
      return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        status: row.status,
        createdAt: row.created_at,
        archivedAt: row.archived_at,
      };
    },
    async insertTenantSettings(data: { currency: 'PKR'; timezone: string }) {
      const [row] = await tx.$queryRaw<{ currency: string; timezone: string; version: number }[]>`
        INSERT INTO public.tenant_settings(tenant_id, currency, timezone)
        VALUES (${tenantId}::uuid, ${data.currency}, ${data.timezone})
        RETURNING currency, timezone, version`;
      if (!row) throw new Error('TenantSettings insert returned no row');
      return row;
    },
    async insertMembership(data: { userId: string; status: 'ACTIVE' }) {
      const uid = uuid.parse(data.userId);
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO public.memberships(tenant_id, user_id, status)
        VALUES (${tenantId}::uuid, ${uid}::uuid, ${data.status}::public.member_state)
        RETURNING id`;
      if (!row) throw new Error('Membership insert returned no row');
      return row;
    },
    async insertOperationIntent(data: {
      actorId: string;
      action: string;
      clientKey: string;
      fingerprint: string;
      completedAt: Date;
    }) {
      const aid = uuid.parse(data.actorId);
      const key = clientKeySchema.parse(data.clientKey);
      const fp = fingerprint64.parse(data.fingerprint);
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO public.operation_intents(tenant_id, actor_id, action, client_key, fingerprint, completed_at)
        VALUES (${tenantId}::uuid, ${aid}::uuid, ${data.action}, ${key}, ${fp}, ${data.completedAt})
        RETURNING id`;
      if (!row) throw new Error('OperationIntent insert returned no row');
      return row;
    },
    async insertAuditEvent(data: {
      actorId: string;
      intentId?: string | undefined;
      action: string;
      resource: string;
      resourceId: string;
      requestId: string;
      outcome: 'SUCCESS' | 'DENIED';
    }) {
      const aid = uuid.parse(data.actorId);
      const rid = uuid.parse(data.resourceId);
      const reqId = uuid.parse(data.requestId);
      const iid = data.intentId ? uuid.parse(data.intentId) : null;
      await tx.$executeRaw`
        INSERT INTO public.audit_events(tenant_id, actor_id, intent_id, action, resource, resource_id, request_id, outcome)
        VALUES (${tenantId}::uuid, ${aid}::uuid, ${iid}::uuid, ${data.action}, ${data.resource}, ${rid}::uuid, ${reqId}::uuid, ${data.outcome})`;
    },
    async recordTenantCreationIntent(data: {
      userId: string;
      clientKey: string;
      fingerprint: string;
    }) {
      const uid = uuid.parse(data.userId);
      const key = clientKeySchema.parse(data.clientKey);
      const fp = fingerprint64.parse(data.fingerprint);
      // No RETURNING clause: kf_application holds INSERT-only privilege on tenant_creation_intents.
      await tx.$executeRaw`
        INSERT INTO public.tenant_creation_intents(user_id, client_key, fingerprint, tenant_id)
        VALUES (${uid}::uuid, ${key}, ${fp}, ${tenantId}::uuid)`;
    },
    async lockTenant() {
      const [row] = await tx.$queryRaw<
        {
          id: string;
          slug: string;
          name: string;
          status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
          created_at: Date;
          archived_at: Date | null;
        }[]
      >`SELECT id, slug, name, status, created_at, archived_at FROM public.tenants WHERE id = ${tenantId}::uuid FOR UPDATE`;
      return row;
    },
    async lockSettings() {
      const [row] = await tx.$queryRaw<
        { id: string; currency: string; timezone: string; version: number }[]
      >`SELECT id, currency, timezone, version FROM public.tenant_settings WHERE tenant_id = ${tenantId}::uuid FOR UPDATE`;
      return row;
    },
    async lockMemberships(ids?: readonly string[]) {
      if (ids !== undefined) {
        const parsed = [...new Set(uuidArray.parse(ids))].sort();
        if (!parsed.length) return [];
        const list = Prisma.join(parsed.map((id) => Prisma.sql`${id}::uuid`));
        return tx.$queryRaw<
          {
            id: string;
            user_id: string;
            status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
            version: number;
          }[]
        >`SELECT id, user_id, status, version FROM public.memberships WHERE tenant_id = ${tenantId}::uuid AND id IN (${list}) ORDER BY id ASC FOR UPDATE`;
      }
      return tx.$queryRaw<
        {
          id: string;
          user_id: string;
          status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
          version: number;
        }[]
      >`SELECT id, user_id, status, version FROM public.memberships WHERE tenant_id = ${tenantId}::uuid ORDER BY id ASC FOR UPDATE`;
    },
    async lockActiveOwners() {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT m.id
        FROM public.memberships m
        WHERE m.tenant_id = ${tenantId}::uuid
          AND m.status = 'ACTIVE'
          AND EXISTS (
            SELECT 1
            FROM public.role_assignments ra
            JOIN public.tenant_roles tr ON tr.tenant_id = ra.tenant_id AND tr.id = ra.role_id
            WHERE ra.tenant_id = m.tenant_id
              AND ra.membership_id = m.id
              AND tr.name = 'Business Owner'
              AND tr.archived_at IS NULL
          )
        ORDER BY m.id ASC
        FOR UPDATE OF m`;
      return rows.map((r) => r.id);
    },
    async lockRoles(ids?: readonly string[]) {
      if (ids !== undefined) {
        const parsed = [...new Set(uuidArray.parse(ids))].sort();
        if (!parsed.length) return [];
        const list = Prisma.join(parsed.map((id) => Prisma.sql`${id}::uuid`));
        return tx.$queryRaw<{ id: string; name: string; archived_at: Date | null }[]>`
          SELECT id, name, archived_at FROM public.tenant_roles WHERE tenant_id = ${tenantId}::uuid AND id IN (${list}) ORDER BY id ASC FOR UPDATE`;
      }
      return tx.$queryRaw<{ id: string; name: string; archived_at: Date | null }[]>`
        SELECT id, name, archived_at FROM public.tenant_roles WHERE tenant_id = ${tenantId}::uuid ORDER BY id ASC FOR UPDATE`;
    },
    async lockInvitation(id: string) {
      const iid = uuid.parse(id);
      const [row] = await tx.$queryRaw<InvitationLookupRow[]>`
        SELECT tenant_id, id, role_id, email, invited_by_id, expires_at, accepted_at, revoked_at
        FROM public.invitations WHERE tenant_id = ${tenantId}::uuid AND id = ${iid}::uuid FOR UPDATE`;
      return row;
    },
    async consumeInvitation(id: string) {
      const iid = uuid.parse(id);
      const count = await tx.$executeRaw`
        UPDATE public.invitations
        SET accepted_at = clock_timestamp()
        WHERE tenant_id = ${tenantId}::uuid
          AND id = ${iid}::uuid
          AND accepted_at IS NULL
          AND revoked_at IS NULL
          AND expires_at > clock_timestamp()`;
      return count === 1;
    },
    async retireExpiredInvitations(email: string) {
      return tx.$executeRaw`
        UPDATE public.invitations
        SET revoked_at = clock_timestamp()
        WHERE tenant_id = ${tenantId}::uuid
          AND email = ${email}
          AND accepted_at IS NULL
          AND revoked_at IS NULL
          AND expires_at <= clock_timestamp()`;
    },
  });
}
export type TenantTransaction = ReturnType<typeof delegates>;
export interface Database {
  ready(this: void): Promise<boolean>;
  withTenant<T>(scope: VerifiedScope, work: (tx: TenantTransaction) => Promise<T>): Promise<T>;
  listUserMemberships(this: void, userId: string): Promise<UserMembershipRow[]>;
  findInvitationByDigest(this: void, digest: string): Promise<InvitationLookupRow | undefined>;
  lookupTenantCreationIntent(
    this: void,
    userId: string,
    clientKey: string,
  ): Promise<CreationIntentRow | undefined>;
  close(this: void): Promise<void>;
}

// Check the connected identity and the migrated relations, not only the supplied URI.
async function verify(tx: Prisma.TransactionClient) {
  const [status] = await tx.$queryRaw<{ allowed: boolean }[]>`
 SELECT current_user='kf_application' AND session_user=current_user AND
 NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
 AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid)
 AND NOT has_schema_privilege('public','CREATE')
 AND NOT has_table_privilege('public.users','SELECT')
 AND NOT has_column_privilege('public.users','email','SELECT')
 AND NOT has_column_privilege('public.users','password_hash','SELECT')
 AND (to_regclass('public.tenant_creation_intents') IS NULL OR (
   NOT has_table_privilege('public.tenant_creation_intents','SELECT,UPDATE,DELETE')
   AND NOT has_any_column_privilege('public.tenant_creation_intents','SELECT,UPDATE')
 ))
 AND has_table_privilege('public.parties','SELECT')
 AND nullif(current_setting('khata.tenant_id',true),'') IS NULL
 AND nullif(current_setting('khata.lookup_user_id',true),'') IS NULL
 AND nullif(current_setting('khata.lookup_invite_digest',true),'') IS NULL
 AND (SELECT count(*)=27 AND bool_and(relforcerowsecurity)
 FROM pg_class WHERE relnamespace='public'::regnamespace AND relrowsecurity)
 AND NOT EXISTS (SELECT FROM pg_class c WHERE relnamespace='public'::regnamespace AND relkind='r'
 AND (relowner=r.oid OR has_table_privilege(c.oid,'TRUNCATE')))
 AS allowed FROM pg_roles r WHERE rolname=current_user`;
  if (!status?.allowed) throw new Error('Database role or isolation check failed');
}
export function createDatabase(config: Config, onFailure: () => void): Database {
  const pool = new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    connectionTimeoutMillis: config.CONNECT_TIMEOUT_MS,
    idleTimeoutMillis: config.DB_IDLE_MS,
    statement_timeout: config.DB_QUERY_MS,
    query_timeout: config.DB_QUERY_MS + 500,
    idle_in_transaction_session_timeout: config.DB_TRANSACTION_MS,
  });
  pool.on('error', onFailure);
  const client = new PrismaClient({
    adapter: new PrismaPg(pool, { disposeExternalPool: false }),
    transactionOptions: {
      isolationLevel: 'Serializable',
      maxWait: config.CONNECT_TIMEOUT_MS,
      timeout: config.DB_TRANSACTION_MS,
    },
  });
  return {
    async ready() {
      await client.$transaction(verify, { isolationLevel: 'ReadCommitted' });
      return true;
    },
    async withTenant(scope, work) {
      const tenantId = uuid.parse(scope?.tenantId);
      return client.$transaction(async (tx) => {
        await verify(tx);
        await tx.$queryRaw`SELECT set_config('khata.tenant_id',${tenantId},true)`;
        return work(delegates(tx, tenantId));
      });
    },
    async listUserMemberships(userId) {
      const uid = uuid.parse(userId);
      return client.$transaction(
        async (tx) => {
          await verify(tx);
          return tx.$queryRaw<
            UserMembershipRow[]
          >`SELECT tenant_id, tenant_slug, tenant_name, tenant_status, membership_id, membership_status, membership_version, role_names FROM public.kf_list_user_memberships(${uid}::uuid)`;
        },
        { isolationLevel: 'ReadCommitted' },
      );
    },
    async findInvitationByDigest(digest) {
      const d = digest43.parse(digest);
      return client.$transaction(
        async (tx) => {
          await verify(tx);
          const [row] = await tx.$queryRaw<
            InvitationLookupRow[]
          >`SELECT tenant_id, id, role_id, email, invited_by_id, expires_at, accepted_at, revoked_at FROM public.kf_find_invitation_by_digest(${d}::text)`;
          return row;
        },
        { isolationLevel: 'ReadCommitted' },
      );
    },
    async lookupTenantCreationIntent(userId, clientKey) {
      const uid = uuid.parse(userId);
      const key = clientKeySchema.parse(clientKey);
      return client.$transaction(
        async (tx) => {
          await verify(tx);
          const [row] = await tx.$queryRaw<
            CreationIntentRow[]
          >`SELECT id, fingerprint, tenant_id, created_at FROM public.kf_lookup_tenant_creation_intent(${uid}::uuid, ${key}::text)`;
          return row;
        },
        { isolationLevel: 'ReadCommitted' },
      );
    },
    async close() {
      try {
        await client.$disconnect();
      } finally {
        await pool.end();
      }
    },
  };
}
