// Shared durable operation_intents lookup & recording helper + API-046 read permission map.
import type { TenantTransaction } from '../../infrastructure/database/database.ts';
import { ApplicationError } from '../../shared/problems.ts';
import type { TenantPermissionCode } from '../permissions/catalog.ts';

export interface ExistingIntentResult {
  readonly id: string;
  readonly resourceId: string;
  readonly resource: string;
  readonly completedAt: Date | null;
}

export async function lookupOperationIntent(
  tx: TenantTransaction,
  tenantId: string,
  actorId: string,
  action: string,
  clientKey: string,
  fingerprint: string,
): Promise<ExistingIntentResult | undefined> {
  const existing = await tx.operationIntent.findUnique({
    where: {
      tenantId_actorId_action_clientKey: { tenantId, actorId, action, clientKey },
    },
    select: { id: true, fingerprint: true, completedAt: true },
  });
  if (!existing) return undefined;
  if (existing.fingerprint !== fingerprint) throw new ApplicationError(409);
  const ev = await tx.auditEvent.findFirst({
    where: { tenantId, intentId: existing.id, outcome: 'SUCCESS' },
    select: { resourceId: true, resource: true },
    orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
  });
  if (!ev) throw new ApplicationError(409);
  return {
    id: existing.id,
    resourceId: ev.resourceId,
    resource: ev.resource,
    completedAt: existing.completedAt,
  };
}

// Maps every recorded OperationIntent action name to the concrete read permission
// required by API-046 (source.readOwnOutcome) before disclosing committed outcome.
export const INTENT_READ_PERMISSION: Readonly<Record<string, TenantPermissionCode>> = Object.freeze(
  {
    'roles.create': 'roles.read',
    'invitations.create': 'staff.invite',
    'customers.create': 'customers.read',
    'customers.archive': 'customers.read',
    'suppliers.create': 'suppliers.read',
    'suppliers.archive': 'suppliers.read',
    'accounts.create': 'ledger.read',
    'payment-methods.create': 'payments.read',
    'expense-categories.create': 'expenses.read',
    'ledger.post': 'ledger.read',
    'transactions.post': 'transactions.read',
    'transactions.reverse': 'transactions.read',
    'invoices.create': 'invoices.read',
    'invoices.issue': 'invoices.read',
    'invoices.cancel': 'invoices.read',
    'payments.record': 'payments.read',
    'payments.allocate': 'payments.read',
    'payments.reverse': 'payments.read',
    'expenses.create': 'expenses.read',
    'expenses.post': 'expenses.read',
    'expenses.reverse': 'expenses.read',
  },
);
