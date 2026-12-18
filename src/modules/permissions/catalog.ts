// D-029 + D-036 canonical permission catalog (owner-approved 2026-12-18 for dev & isolated testing).
export const OWNER_ROLE_NAME = 'Business Owner' as const;
export const ADMIN_ROLE_NAME = 'Business Admin' as const;
export const MANAGER_ROLE_NAME = 'Manager' as const;
export const STAFF_ROLE_NAME = 'Staff' as const;

export const SYSTEM_ROLE_NAMES = new Set<string>([
  OWNER_ROLE_NAME,
  ADMIN_ROLE_NAME,
  MANAGER_ROLE_NAME,
  STAFF_ROLE_NAME,
]);

export type PermissionCategory =
  | 'business'
  | 'staff'
  | 'roles'
  | 'audit'
  | 'customers'
  | 'suppliers'
  | 'ledger'
  | 'transactions'
  | 'invoices'
  | 'payments'
  | 'expenses'
  | 'reports';

export interface PermissionMeta {
  readonly code: TenantPermissionCode;
  readonly category: PermissionCategory;
  readonly description: string;
  readonly delegation: string;
}

export const ACTIVE_TENANT_PERMISSION_CODES = [
  // Phase 08 (10)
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
  // Phase 09 MVP (29)
  'customers.read',
  'customers.create',
  'customers.update',
  'customers.archive',
  'suppliers.read',
  'suppliers.create',
  'suppliers.update',
  'suppliers.archive',
  'ledger.read',
  'ledger.post',
  'ledger.reverse',
  'transactions.read',
  'transactions.post',
  'invoices.read',
  'invoices.create',
  'invoices.update',
  'invoices.deleteDraft',
  'invoices.issue',
  'invoices.reverse',
  'payments.read',
  'payments.record',
  'payments.allocate',
  'payments.reverse',
  'expenses.read',
  'expenses.create',
  'expenses.update',
  'expenses.post',
  'dashboard.read',
  'reports.read',
] as const;

export type TenantPermissionCode = (typeof ACTIVE_TENANT_PERMISSION_CODES)[number];

export const ACTIVE_PERMISSION_SET = new Set<string>(ACTIVE_TENANT_PERMISSION_CODES);

const std = 'Delegable within caller ceiling.';
const rev = 'Delegable only by an existing holder (Owner by default; explicit grant for Admin).';

export const ACTIVE_TENANT_PERMISSIONS: readonly PermissionMeta[] = Object.freeze([
  // Phase 08 (10)
  {
    code: 'business.switch',
    category: 'business',
    description: 'Enter and resolve active context for an eligible business.',
    delegation: std,
  },
  {
    code: 'business.read',
    category: 'business',
    description: 'Read current business profile, status and settings.',
    delegation: std,
  },
  {
    code: 'business.update',
    category: 'business',
    description: 'Update authorized business settings and initialize accounting defaults.',
    delegation: std,
  },
  {
    code: 'staff.read',
    category: 'staff',
    description: 'List and view business members and their assigned roles.',
    delegation: std,
  },
  {
    code: 'staff.invite',
    category: 'staff',
    description: 'Create, list, resend and revoke staff invitations within caller ceiling.',
    delegation: 'Delegable; invited role must be a subset of caller permissions.',
  },
  {
    code: 'staff.manage',
    category: 'staff',
    description: 'Assign and remove delegated non-owner roles on business members.',
    delegation: 'Delegable; cannot modify Owners, self or out-of-ceiling roles.',
  },
  {
    code: 'staff.suspend',
    category: 'staff',
    description: 'Suspend, reactivate or revoke non-owner memberships.',
    delegation: 'Delegable; cannot modify Owners, self or the last active Owner.',
  },
  {
    code: 'roles.read',
    category: 'roles',
    description: 'List tenant roles and inspect the eligible permission ceiling.',
    delegation: std,
  },
  {
    code: 'roles.manage',
    category: 'roles',
    description: 'Create, update and archive custom tenant roles within caller ceiling.',
    delegation: 'Delegable; cannot modify Business Owner or grant outside ceiling.',
  },
  {
    code: 'audit.read',
    category: 'audit',
    description: 'Read redacted append-only tenant audit events.',
    delegation: rev,
  },
  // Phase 09 MVP (29)
  {
    code: 'customers.read',
    category: 'customers',
    description: 'List and inspect customer records and derived balances.',
    delegation: std,
  },
  {
    code: 'customers.create',
    category: 'customers',
    description: 'Create customer directory records and addresses.',
    delegation: std,
  },
  {
    code: 'customers.update',
    category: 'customers',
    description: 'Update customer contact details and addresses.',
    delegation: std,
  },
  {
    code: 'customers.archive',
    category: 'customers',
    description: 'Soft-archive customer records while preserving accounting history.',
    delegation: std,
  },
  {
    code: 'suppliers.read',
    category: 'suppliers',
    description: 'List and inspect supplier records and derived balances.',
    delegation: std,
  },
  {
    code: 'suppliers.create',
    category: 'suppliers',
    description: 'Create supplier directory records and addresses.',
    delegation: std,
  },
  {
    code: 'suppliers.update',
    category: 'suppliers',
    description: 'Update supplier contact details and addresses.',
    delegation: std,
  },
  {
    code: 'suppliers.archive',
    category: 'suppliers',
    description: 'Soft-archive supplier records while preserving accounting history.',
    delegation: std,
  },
  {
    code: 'ledger.read',
    category: 'ledger',
    description: 'Read chart of accounts, posted ledger entries and party statements.',
    delegation: std,
  },
  {
    code: 'ledger.post',
    category: 'ledger',
    description: 'Post opening balances, Khata/manual journals and manage custom accounts.',
    delegation: std,
  },
  {
    code: 'ledger.reverse',
    category: 'ledger',
    description: 'Post full linked reversals of direct ledger, transaction and expense journals.',
    delegation: rev,
  },
  {
    code: 'transactions.read',
    category: 'transactions',
    description: 'List and inspect unified posted transaction history and reversal links.',
    delegation: std,
  },
  {
    code: 'transactions.post',
    category: 'transactions',
    description: 'Post direct categorized transactions (transfers, income, expense, adjustments).',
    delegation: std,
  },
  {
    code: 'invoices.read',
    category: 'invoices',
    description: 'List and inspect sales invoices, lines, allocations and residuals.',
    delegation: std,
  },
  {
    code: 'invoices.create',
    category: 'invoices',
    description: 'Create sales invoice drafts with server-calculated totals.',
    delegation: std,
  },
  {
    code: 'invoices.update',
    category: 'invoices',
    description: 'Edit unposted sales invoice drafts using optimistic concurrency.',
    delegation: std,
  },
  {
    code: 'invoices.deleteDraft',
    category: 'invoices',
    description: 'Delete unposted sales invoice drafts.',
    delegation: std,
  },
  {
    code: 'invoices.issue',
    category: 'invoices',
    description: 'Issue sales invoice drafts, assigning an immutable INV- number and journal.',
    delegation: std,
  },
  {
    code: 'invoices.reverse',
    category: 'invoices',
    description: 'Cancel issued sales invoices via a full linked reversal journal.',
    delegation: rev,
  },
  {
    code: 'payments.read',
    category: 'payments',
    description: 'List and inspect customer collections, supplier disbursements and allocations.',
    delegation: std,
  },
  {
    code: 'payments.record',
    category: 'payments',
    description: 'Record posted customer collections and supplier disbursements.',
    delegation: std,
  },
  {
    code: 'payments.allocate',
    category: 'payments',
    description:
      'Allocate payments or unapplied advances against eligible invoices or credit bills.',
    delegation: std,
  },
  {
    code: 'payments.reverse',
    category: 'payments',
    description: 'Reverse posted payments and standalone advance allocation journals.',
    delegation: rev,
  },
  {
    code: 'expenses.read',
    category: 'expenses',
    description: 'List and inspect expenses, credit supplier bills and expense categories.',
    delegation: std,
  },
  {
    code: 'expenses.create',
    category: 'expenses',
    description: 'Create paid expense or credit supplier bill drafts.',
    delegation: std,
  },
  {
    code: 'expenses.update',
    category: 'expenses',
    description: 'Edit unposted expense drafts using optimistic concurrency.',
    delegation: std,
  },
  {
    code: 'expenses.post',
    category: 'expenses',
    description: 'Post expense or credit supplier bill drafts to the ledger.',
    delegation: std,
  },
  {
    code: 'dashboard.read',
    category: 'reports',
    description: 'Read authorized business dashboard financial summary measures.',
    delegation: std,
  },
  {
    code: 'reports.read',
    category: 'reports',
    description: 'Run basic posted financial reports (trial balance, P&L, cash flow, aging, GL).',
    delegation: std,
  },
]);

// New-business development defaults (39 / 34 / 19 / 8; existing tenants follow Option A backfill).
export const DEFAULT_ROLE_GRANTS: Readonly<Record<string, readonly TenantPermissionCode[]>> =
  Object.freeze({
    [OWNER_ROLE_NAME]: [...ACTIVE_TENANT_PERMISSION_CODES],
    [ADMIN_ROLE_NAME]: [
      // Phase 08 (8 — excludes roles.manage, audit.read)
      'business.switch',
      'business.read',
      'business.update',
      'staff.read',
      'staff.invite',
      'staff.manage',
      'staff.suspend',
      'roles.read',
      // Phase 09 (26 — excludes ledger.reverse, invoices.reverse, payments.reverse)
      'customers.read',
      'customers.create',
      'customers.update',
      'customers.archive',
      'suppliers.read',
      'suppliers.create',
      'suppliers.update',
      'suppliers.archive',
      'ledger.read',
      'ledger.post',
      'transactions.read',
      'transactions.post',
      'invoices.read',
      'invoices.create',
      'invoices.update',
      'invoices.deleteDraft',
      'invoices.issue',
      'payments.read',
      'payments.record',
      'payments.allocate',
      'expenses.read',
      'expenses.create',
      'expenses.update',
      'expenses.post',
      'dashboard.read',
      'reports.read',
    ],
    [MANAGER_ROLE_NAME]: [
      // Phase 08 (2)
      'business.switch',
      'business.read',
      // Phase 09 (17 — reads + party/draft create & update; no archive/delete/issue/post/record/allocate/reverse)
      'customers.read',
      'customers.create',
      'customers.update',
      'suppliers.read',
      'suppliers.create',
      'suppliers.update',
      'ledger.read',
      'transactions.read',
      'invoices.read',
      'invoices.create',
      'invoices.update',
      'payments.read',
      'expenses.read',
      'expenses.create',
      'expenses.update',
      'dashboard.read',
      'reports.read',
    ],
    [STAFF_ROLE_NAME]: [
      // Phase 08 (2)
      'business.switch',
      'business.read',
      // Phase 09 (6 — read parties/invoices/payments/expenses + create invoice drafts)
      'customers.read',
      'suppliers.read',
      'invoices.read',
      'invoices.create',
      'payments.read',
      'expenses.read',
    ],
  });

export function isOwnerRoleName(name: string): boolean {
  return name.trim().toLowerCase() === OWNER_ROLE_NAME.toLowerCase();
}

export function isSystemRoleName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  for (const sys of SYSTEM_ROLE_NAMES) if (sys.toLowerCase() === normalized) return true;
  return false;
}

export function isSubset(required: Iterable<string>, granted: ReadonlySet<string>): boolean {
  for (const code of required) if (!granted.has(code)) return false;
  return true;
}
