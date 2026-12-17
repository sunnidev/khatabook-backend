import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '../../../generated/prisma/client.ts';
import { z } from 'zod';
import type { Config } from '../../config/env.ts';

export interface VerifiedScope {
  readonly tenantId: string;
}
function delegates(tx: Prisma.TransactionClient) {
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
  });
}
export type TenantTransaction = ReturnType<typeof delegates>;
export interface Database {
  ready(this: void): Promise<boolean>;
  withTenant<T>(scope: VerifiedScope, work: (tx: TenantTransaction) => Promise<T>): Promise<T>;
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
 AND has_table_privilege('public.parties','SELECT')
 AND nullif(current_setting('khata.tenant_id',true),'') IS NULL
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
      await client.$transaction(verify);
      return true;
    },
    async withTenant(scope, work) {
      const tenantId = z.uuid().parse(scope?.tenantId);
      return client.$transaction(async (tx) => {
        await verify(tx);
        await tx.$queryRaw`SELECT set_config('khata.tenant_id',${tenantId},true)`;
        return work(delegates(tx));
      });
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
