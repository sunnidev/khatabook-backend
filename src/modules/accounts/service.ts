// D-034 Chart of Accounts, payment methods, expense categories & document series.
import type { Database, TenantTransaction } from '../../infrastructure/database/database.ts';
import { isUniqueViolation } from '../../infrastructure/database/errors.ts';
import { ApplicationError } from '../../shared/problems.ts';
import { lookupOperationIntent } from '../accounting/intent.ts';
import { deepCanonicalFingerprint } from '../accounting/money.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import {
  auditSuccess,
  inAuthorizedTenant,
  inAuthorizedTenantAny,
  lockAndVerifyActor,
} from '../tenants/context.ts';

export type AccountKind = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'INCOME' | 'EXPENSE';
export type ControlKind =
  | 'GENERAL'
  | 'CASH'
  | 'BANK'
  | 'RECEIVABLE'
  | 'PAYABLE'
  | 'CUSTOMER_ADVANCE'
  | 'SUPPLIER_ADVANCE'
  | 'OPENING';

export const SYSTEM_ACCOUNT_CODES = {
  CASH: '1000',
  BANK: '1010',
  RECEIVABLE: '1100',
  SUPPLIER_ADVANCE: '1200',
  PAYABLE: '2000',
  CUSTOMER_ADVANCE: '2100',
  TAX_PAYABLE: '2200',
  OPENING_EQUITY: '3000',
  SALES_REVENUE: '4000',
  OPERATING_EXPENSES: '5000',
} as const;

export const PROTECTED_SYSTEM_CODES = new Set<string>(Object.values(SYSTEM_ACCOUNT_CODES));

export const SINGLE_CONTROL_KINDS = new Set<ControlKind>([
  'RECEIVABLE',
  'PAYABLE',
  'CUSTOMER_ADVANCE',
  'SUPPLIER_ADVANCE',
  'OPENING',
]);

interface AccountSeed {
  readonly code: string;
  readonly name: string;
  readonly kind: AccountKind;
  readonly control: ControlKind;
  readonly system: boolean;
}

// 10 protected system accounts + 5 starter expense accounts (D-034).
export const DEFAULT_ACCOUNTS: readonly AccountSeed[] = Object.freeze([
  { code: '1000', name: 'Cash', kind: 'ASSET', control: 'CASH', system: true },
  { code: '1010', name: 'Bank', kind: 'ASSET', control: 'BANK', system: true },
  {
    code: '1100',
    name: 'Accounts Receivable',
    kind: 'ASSET',
    control: 'RECEIVABLE',
    system: true,
  },
  {
    code: '1200',
    name: 'Supplier Advances',
    kind: 'ASSET',
    control: 'SUPPLIER_ADVANCE',
    system: true,
  },
  { code: '2000', name: 'Accounts Payable', kind: 'LIABILITY', control: 'PAYABLE', system: true },
  {
    code: '2100',
    name: 'Customer Advances',
    kind: 'LIABILITY',
    control: 'CUSTOMER_ADVANCE',
    system: true,
  },
  {
    code: '2200',
    name: 'Sales Tax Payable',
    kind: 'LIABILITY',
    control: 'GENERAL',
    system: true,
  },
  {
    code: '3000',
    name: 'Opening Balance Equity',
    kind: 'EQUITY',
    control: 'OPENING',
    system: true,
  },
  { code: '4000', name: 'Sales Revenue', kind: 'INCOME', control: 'GENERAL', system: true },
  { code: '5000', name: 'Operating Expenses', kind: 'EXPENSE', control: 'GENERAL', system: true },
  // 5 starter expense accounts (non-system, renameable/archivable if unused)
  { code: '5010', name: 'Supplies Expense', kind: 'EXPENSE', control: 'GENERAL', system: false },
  { code: '5020', name: 'Utilities Expense', kind: 'EXPENSE', control: 'GENERAL', system: false },
  { code: '5030', name: 'Rent Expense', kind: 'EXPENSE', control: 'GENERAL', system: false },
  { code: '5040', name: 'Delivery Expense', kind: 'EXPENSE', control: 'GENERAL', system: false },
  { code: '5050', name: 'Services Expense', kind: 'EXPENSE', control: 'GENERAL', system: false },
]);

export const DEFAULT_PAYMENT_METHODS = Object.freeze([
  { name: 'Cash', accountCode: '1000' },
  { name: 'Bank', accountCode: '1010' },
]);

export const DEFAULT_EXPENSE_CATEGORIES = Object.freeze([
  { name: 'General Operating', accountCode: '5000' },
  { name: 'Supplies', accountCode: '5010' },
  { name: 'Utilities', accountCode: '5020' },
  { name: 'Rent', accountCode: '5030' },
  { name: 'Delivery', accountCode: '5040' },
  { name: 'Services', accountCode: '5050' },
]);

export const DEFAULT_INVOICE_SERIES = Object.freeze({ kind: 'INVOICE', prefix: 'INV-' });

export interface AccountDto {
  id: string;
  code: string;
  name: string;
  kind: AccountKind;
  control: ControlKind;
  system: boolean;
  archivedAt: string | null;
}

export interface PaymentMethodDto {
  id: string;
  name: string;
  accountId: string;
  accountCode: string;
  accountName: string;
  archivedAt: string | null;
}

export interface ExpenseCategoryDto {
  id: string;
  name: string;
  accountId: string;
  accountCode: string;
  accountName: string;
  archivedAt: string | null;
}

export interface InitializeResultDto {
  accountsCreated: number;
  paymentMethodsCreated: number;
  expenseCategoriesCreated: number;
  documentSeriesCreated: number;
}

export function isValidAccountClassification(kind: AccountKind, control: ControlKind): boolean {
  if (control === 'GENERAL' || control === 'OPENING') return true;
  if (
    control === 'CASH' ||
    control === 'BANK' ||
    control === 'RECEIVABLE' ||
    control === 'SUPPLIER_ADVANCE'
  )
    return kind === 'ASSET';
  return kind === 'LIABILITY';
}

// Idempotent initialization; never overwrites existing records or touches tenant_grants.
// Fails safely (409) if an existing account code has incompatible (kind, control) or an
// existing payment method / expense category maps to an incompatible account kind.
export async function initializeAccountingDefaults(
  tx: TenantTransaction,
  tenantId: string,
): Promise<InitializeResultDto> {
  let accountsCreated = 0;
  let paymentMethodsCreated = 0;
  let expenseCategoriesCreated = 0;
  let documentSeriesCreated = 0;

  const existingAccounts = await tx.account.findMany({
    where: { tenantId },
    select: { id: true, code: true, kind: true, control: true },
  });
  const byCode = new Map(existingAccounts.map((a) => [a.code, a]));
  const idByCode = new Map<string, string>();
  for (const a of existingAccounts) idByCode.set(a.code, a.id);

  for (const seed of DEFAULT_ACCOUNTS) {
    const found = byCode.get(seed.code);
    if (found) {
      if (found.kind !== seed.kind || found.control !== seed.control) {
        throw new ApplicationError(409);
      }
      idByCode.set(seed.code, found.id);
    } else {
      if (SINGLE_CONTROL_KINDS.has(seed.control)) {
        const dupControl = existingAccounts.find((a) => a.control === seed.control);
        if (dupControl) throw new ApplicationError(409);
      }
      const inserted = await tx.insertAccount({
        code: seed.code,
        name: seed.name,
        kind: seed.kind,
        control: seed.control,
      });
      idByCode.set(seed.code, inserted.id);
      accountsCreated++;
    }
  }

  const existingMethods = await tx.paymentMethod.findMany({
    where: { tenantId },
    select: {
      id: true,
      name: true,
      account: { select: { kind: true, control: true } },
    },
  });
  const methodByName = new Map(existingMethods.map((m) => [m.name, m]));
  for (const pm of DEFAULT_PAYMENT_METHODS) {
    const found = methodByName.get(pm.name);
    if (found) {
      if (
        found.account.kind !== 'ASSET' ||
        (found.account.control !== 'CASH' && found.account.control !== 'BANK')
      ) {
        throw new ApplicationError(409);
      }
    } else {
      const accountId = idByCode.get(pm.accountCode);
      if (!accountId) throw new ApplicationError(500);
      await tx.insertPaymentMethod({ name: pm.name, accountId });
      paymentMethodsCreated++;
    }
  }

  const existingCats = await tx.expenseCategory.findMany({
    where: { tenantId },
    select: { id: true, name: true, account: { select: { kind: true } } },
  });
  const catByName = new Map(existingCats.map((c) => [c.name, c]));
  for (const cat of DEFAULT_EXPENSE_CATEGORIES) {
    const found = catByName.get(cat.name);
    if (found) {
      if (found.account.kind !== 'EXPENSE') throw new ApplicationError(409);
    } else {
      const accountId = idByCode.get(cat.accountCode);
      if (!accountId) throw new ApplicationError(500);
      await tx.insertExpenseCategory({ name: cat.name, accountId });
      expenseCategoriesCreated++;
    }
  }

  const existingSeries = await tx.documentSeries.findUnique({
    where: {
      tenantId_kind_prefix: {
        tenantId,
        kind: DEFAULT_INVOICE_SERIES.kind,
        prefix: DEFAULT_INVOICE_SERIES.prefix,
      },
    },
    select: { id: true },
  });
  if (!existingSeries) {
    await tx.insertDocumentSeries({
      kind: DEFAULT_INVOICE_SERIES.kind,
      prefix: DEFAULT_INVOICE_SERIES.prefix,
    });
    documentSeriesCreated++;
  }

  return {
    accountsCreated,
    paymentMethodsCreated,
    expenseCategoriesCreated,
    documentSeriesCreated,
  };
}

export interface ControlAccountMap {
  readonly receivableId: string;
  readonly payableId: string;
  readonly customerAdvanceId: string;
  readonly supplierAdvanceId: string;
  readonly openingEquityId: string;
  readonly salesRevenueId: string;
  readonly taxPayableId: string;
}

export async function resolveControlAccounts(
  tx: TenantTransaction,
  tenantId: string,
): Promise<ControlAccountMap> {
  const rows = await tx.account.findMany({
    where: { tenantId, archivedAt: null },
    select: { id: true, code: true, kind: true, control: true },
  });
  const findControl = (control: ControlKind) => rows.find((r) => r.control === control);
  const ar = findControl('RECEIVABLE');
  const ap = findControl('PAYABLE');
  const custAdv = findControl('CUSTOMER_ADVANCE');
  const suppAdv = findControl('SUPPLIER_ADVANCE');
  const opening = rows.find((r) => r.control === 'OPENING' && r.kind === 'EQUITY');
  const sales = rows.find(
    (r) => r.code === SYSTEM_ACCOUNT_CODES.SALES_REVENUE && r.kind === 'INCOME',
  );
  const tax = rows.find(
    (r) => r.code === SYSTEM_ACCOUNT_CODES.TAX_PAYABLE && r.kind === 'LIABILITY',
  );
  if (!ar || !ap || !custAdv || !suppAdv || !opening || !sales || !tax) {
    throw new ApplicationError(409);
  }
  return {
    receivableId: ar.id,
    payableId: ap.id,
    customerAdvanceId: custAdv.id,
    supplierAdvanceId: suppAdv.id,
    openingEquityId: opening.id,
    salesRevenueId: sales.id,
    taxPayableId: tax.id,
  };
}

function toAccountDto(row: {
  id: string;
  code: string;
  name: string;
  kind: AccountKind;
  control: ControlKind;
  archivedAt: Date | null;
}): AccountDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    kind: row.kind,
    control: row.control,
    system: PROTECTED_SYSTEM_CODES.has(row.code),
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
  };
}

export async function listAccounts(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  query: {
    kind?: AccountKind | undefined;
    control?: ControlKind | undefined;
    includeArchived: boolean;
  },
): Promise<AccountDto[]> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['ledger.read'],
    { resource: 'ACCOUNT', resourceId: tenantId },
    async (tx) => {
      const rows = await tx.account.findMany({
        where: {
          tenantId,
          ...(query.kind ? { kind: query.kind } : {}),
          ...(query.control ? { control: query.control } : {}),
          ...(query.includeArchived ? {} : { archivedAt: null }),
        },
        orderBy: [{ code: 'asc' }, { id: 'asc' }],
        select: { id: true, code: true, name: true, kind: true, control: true, archivedAt: true },
      });
      return rows.map(toAccountDto);
    },
  );
}

export async function createAccount(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  clientKey: string,
  input: { code: string; name: string; kind: AccountKind; control: ControlKind },
): Promise<{ account: AccountDto; replayed: boolean }> {
  if (!isValidAccountClassification(input.kind, input.control)) throw new ApplicationError(400);
  if (SINGLE_CONTROL_KINDS.has(input.control)) throw new ApplicationError(409);
  const code = input.code.trim();
  const name = input.name.trim();
  const fingerprint = deepCanonicalFingerprint({
    code,
    name,
    kind: input.kind,
    control: input.control,
  });

  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['ledger.post'],
    { lock: true, retry: true, resource: 'ACCOUNT', resourceId: tenantId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, ['ledger.post'], 'ACCOUNT', tenantId);
      const existingIntent = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        'accounts.create',
        clientKey,
        fingerprint,
      );
      if (existingIntent) {
        const found = await tx.account.findUnique({
          where: { tenantId_id: { tenantId, id: existingIntent.resourceId } },
          select: { id: true, code: true, name: true, kind: true, control: true, archivedAt: true },
        });
        if (!found) throw new ApplicationError(404);
        return { account: toAccountDto(found), replayed: true };
      }
      const dup = await tx.account.findUnique({
        where: { tenantId_code: { tenantId, code } },
        select: { id: true },
      });
      if (dup) throw new ApplicationError(409);
      const now = await tx.now();
      const intent = await tx.insertOperationIntent({
        actorId: ctx.membershipId,
        action: 'accounts.create',
        clientKey,
        fingerprint,
        completedAt: now,
      });
      let created: { id: string };
      try {
        created = await tx.insertAccount({
          code,
          name,
          kind: input.kind,
          control: input.control,
        });
      } catch (e) {
        if (isUniqueViolation(e)) throw new ApplicationError(409);
        throw e;
      }
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        'ACCOUNT_CREATED',
        'ACCOUNT',
        created.id,
        intent.id,
      );
      return {
        account: {
          id: created.id,
          code,
          name,
          kind: input.kind,
          control: input.control,
          system: PROTECTED_SYSTEM_CODES.has(code),
          archivedAt: null,
        },
        replayed: false,
      };
    },
  );
}

export async function updateAccount(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  accountId: string,
  input: { name?: string | undefined; archived?: boolean | undefined },
): Promise<AccountDto> {
  if (input.name === undefined && input.archived === undefined) throw new ApplicationError(400);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['ledger.post'],
    { lock: true, retry: true, resource: 'ACCOUNT', resourceId: accountId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, ['ledger.post'], 'ACCOUNT', accountId);
      const [row] = await tx.lockAccounts([accountId]);
      if (!row) throw new ApplicationError(404);
      if (input.archived === true && PROTECTED_SYSTEM_CODES.has(row.code)) {
        throw new ApplicationError(409);
      }
      const now = await tx.now();
      const updated = await tx.account.update({
        where: { tenantId_id: { tenantId, id: accountId } },
        data: {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.archived !== undefined ? { archivedAt: input.archived ? now : null } : {}),
        },
        select: { id: true, code: true, name: true, kind: true, control: true, archivedAt: true },
      });
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        input.archived === true ? 'ACCOUNT_ARCHIVED' : 'ACCOUNT_UPDATED',
        'ACCOUNT',
        accountId,
      );
      return toAccountDto(updated);
    },
  );
}

export async function initializeAccounting(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
): Promise<InitializeResultDto> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['business.update'],
    { lock: true, retry: true, resource: 'ACCOUNTING', resourceId: tenantId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, ['business.update'], 'ACCOUNTING', tenantId);
      const result = await initializeAccountingDefaults(tx, tenantId);
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        'ACCOUNTING_INITIALIZED',
        'TENANT',
        tenantId,
      );
      return result;
    },
  );
}

export async function listPaymentMethods(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  includeArchived: boolean,
): Promise<PaymentMethodDto[]> {
  return inAuthorizedTenantAny(
    db,
    tenantId,
    principal,
    requestId,
    ['payments.read', 'expenses.read', 'ledger.read'],
    { resource: 'PAYMENT_METHOD', resourceId: tenantId },
    async (tx) => {
      const rows = await tx.paymentMethod.findMany({
        where: { tenantId, ...(includeArchived ? {} : { archivedAt: null }) },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          name: true,
          accountId: true,
          archivedAt: true,
          account: { select: { code: true, name: true } },
        },
      });
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        accountId: r.accountId,
        accountCode: r.account.code,
        accountName: r.account.name,
        archivedAt: r.archivedAt ? r.archivedAt.toISOString() : null,
      }));
    },
  );
}

export async function createPaymentMethod(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  clientKey: string,
  input: { name: string; accountId: string },
): Promise<{ paymentMethod: PaymentMethodDto; replayed: boolean }> {
  const name = input.name.trim();
  const fingerprint = deepCanonicalFingerprint({ name, accountId: input.accountId });
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['business.update'],
    { lock: true, retry: true, resource: 'PAYMENT_METHOD', resourceId: tenantId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, ['business.update'], 'PAYMENT_METHOD', tenantId);
      const existing = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        'payment-methods.create',
        clientKey,
        fingerprint,
      );
      if (existing) {
        const found = await tx.paymentMethod.findUnique({
          where: { tenantId_id: { tenantId, id: existing.resourceId } },
          select: {
            id: true,
            name: true,
            accountId: true,
            archivedAt: true,
            account: { select: { code: true, name: true } },
          },
        });
        if (!found) throw new ApplicationError(404);
        return {
          paymentMethod: {
            id: found.id,
            name: found.name,
            accountId: found.accountId,
            accountCode: found.account.code,
            accountName: found.account.name,
            archivedAt: found.archivedAt ? found.archivedAt.toISOString() : null,
          },
          replayed: true,
        };
      }
      const [acct] = await tx.lockAccounts([input.accountId]);
      if (!acct) throw new ApplicationError(404);
      if (
        acct.archived_at !== null ||
        acct.kind !== 'ASSET' ||
        (acct.control !== 'CASH' && acct.control !== 'BANK')
      ) {
        throw new ApplicationError(400);
      }
      const now = await tx.now();
      const intent = await tx.insertOperationIntent({
        actorId: ctx.membershipId,
        action: 'payment-methods.create',
        clientKey,
        fingerprint,
        completedAt: now,
      });
      let created: { id: string };
      try {
        created = await tx.insertPaymentMethod({ name, accountId: acct.id });
      } catch (e) {
        if (isUniqueViolation(e)) throw new ApplicationError(409);
        throw e;
      }
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        'PAYMENT_METHOD_CREATED',
        'PAYMENT_METHOD',
        created.id,
        intent.id,
      );
      return {
        paymentMethod: {
          id: created.id,
          name,
          accountId: acct.id,
          accountCode: acct.code,
          accountName: acct.name,
          archivedAt: null,
        },
        replayed: false,
      };
    },
  );
}

export async function listExpenseCategories(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  includeArchived: boolean,
): Promise<ExpenseCategoryDto[]> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['expenses.read'],
    { resource: 'EXPENSE_CATEGORY', resourceId: tenantId },
    async (tx) => {
      const rows = await tx.expenseCategory.findMany({
        where: { tenantId, ...(includeArchived ? {} : { archivedAt: null }) },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          name: true,
          accountId: true,
          archivedAt: true,
          account: { select: { code: true, name: true } },
        },
      });
      return rows.map((r) => ({
        id: r.id,
        name: r.name,
        accountId: r.accountId,
        accountCode: r.account.code,
        accountName: r.account.name,
        archivedAt: r.archivedAt ? r.archivedAt.toISOString() : null,
      }));
    },
  );
}

export async function createExpenseCategory(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  clientKey: string,
  input: { name: string; accountId: string },
): Promise<{ expenseCategory: ExpenseCategoryDto; replayed: boolean }> {
  const name = input.name.trim();
  const fingerprint = deepCanonicalFingerprint({ name, accountId: input.accountId });
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['business.update'],
    { lock: true, retry: true, resource: 'EXPENSE_CATEGORY', resourceId: tenantId },
    async (tx, ctx) => {
      await lockAndVerifyActor(
        tx,
        tenantId,
        ctx,
        ['business.update'],
        'EXPENSE_CATEGORY',
        tenantId,
      );
      const existing = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        'expense-categories.create',
        clientKey,
        fingerprint,
      );
      if (existing) {
        const found = await tx.expenseCategory.findUnique({
          where: { tenantId_id: { tenantId, id: existing.resourceId } },
          select: {
            id: true,
            name: true,
            accountId: true,
            archivedAt: true,
            account: { select: { code: true, name: true } },
          },
        });
        if (!found) throw new ApplicationError(404);
        return {
          expenseCategory: {
            id: found.id,
            name: found.name,
            accountId: found.accountId,
            accountCode: found.account.code,
            accountName: found.account.name,
            archivedAt: found.archivedAt ? found.archivedAt.toISOString() : null,
          },
          replayed: true,
        };
      }
      const [acct] = await tx.lockAccounts([input.accountId]);
      if (!acct) throw new ApplicationError(404);
      if (acct.archived_at !== null || acct.kind !== 'EXPENSE') throw new ApplicationError(400);
      const now = await tx.now();
      const intent = await tx.insertOperationIntent({
        actorId: ctx.membershipId,
        action: 'expense-categories.create',
        clientKey,
        fingerprint,
        completedAt: now,
      });
      let created: { id: string };
      try {
        created = await tx.insertExpenseCategory({ name, accountId: acct.id });
      } catch (e) {
        if (isUniqueViolation(e)) throw new ApplicationError(409);
        throw e;
      }
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        'EXPENSE_CATEGORY_CREATED',
        'EXPENSE_CATEGORY',
        created.id,
        intent.id,
      );
      return {
        expenseCategory: {
          id: created.id,
          name,
          accountId: acct.id,
          accountCode: acct.code,
          accountName: acct.name,
          archivedAt: null,
        },
        replayed: false,
      };
    },
  );
}
