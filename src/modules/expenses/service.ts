// Expense & credit supplier bill service (API-061..064, P09-08, P09-09; D-033 Option A).
import type { Database, TenantTransaction } from '../../infrastructure/database/database.ts';
import { ApplicationError } from '../../shared/problems.ts';
import { lookupOperationIntent } from '../accounting/intent.ts';
import {
  addMoney,
  dbToMoney,
  deepCanonicalFingerprint,
  formatIsoDate,
  formatMoney,
  parseMoney,
  subMoney,
  ZERO_MONEY,
} from '../accounting/money.ts';
import { resolveControlAccounts } from '../accounts/service.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import { postAtomicJournal, reverseJournalInTx, type JournalDto } from '../ledger/posting.ts';
import {
  auditSuccess,
  enforceOffsetBudget,
  inAuthorizedTenant,
  lockAndVerifyActor,
} from '../tenants/context.ts';

export type ExpenseStatus = 'DRAFT' | 'POSTED' | 'REVERSED';
export type ExpenseSettlementType = 'PAID' | 'CREDIT';

export interface ExpenseDto {
  id: string;
  categoryId: string;
  categoryName: string;
  creatorId: string;
  supplierId: string | null;
  methodId: string | null;
  journalId: string | null;
  bookDate: string;
  currency: 'PKR';
  amount: string;
  description: string;
  settlementType: ExpenseSettlementType;
  status: ExpenseStatus;
  allocatedTotal: string;
  outstanding: string;
  version: number;
}

async function fetchExpenseDto(
  tx: TenantTransaction,
  tenantId: string,
  expenseId: string,
): Promise<ExpenseDto> {
  const row = await tx.expense.findUnique({
    where: { tenantId_id: { tenantId, id: expenseId } },
    select: {
      id: true,
      categoryId: true,
      creatorId: true,
      supplierId: true,
      methodId: true,
      journalId: true,
      bookDate: true,
      amount: true,
      description: true,
      version: true,
      category: { select: { name: true } },
      journal: { select: { journalAsReverseOf: { select: { id: true } } } },
      allocationAsExpense: { select: { undoOfId: true, amount: true } },
    },
  });
  if (!row) throw new ApplicationError(404);
  const amount = dbToMoney(row.amount);
  let allocated = ZERO_MONEY;
  for (const a of row.allocationAsExpense) {
    const amt = dbToMoney(a.amount);
    allocated = a.undoOfId === null ? addMoney(allocated, amt) : subMoney(allocated, amt);
  }
  const settlementType: ExpenseSettlementType = row.methodId === null ? 'CREDIT' : 'PAID';
  const reversed =
    row.journal?.journalAsReverseOf !== null && row.journal?.journalAsReverseOf !== undefined;
  const status: ExpenseStatus = !row.journalId ? 'DRAFT' : reversed ? 'REVERSED' : 'POSTED';
  const outstanding =
    settlementType === 'CREDIT' && status === 'POSTED' ? subMoney(amount, allocated) : ZERO_MONEY;
  return {
    id: row.id,
    categoryId: row.categoryId,
    categoryName: row.category.name,
    creatorId: row.creatorId,
    supplierId: row.supplierId,
    methodId: row.methodId,
    journalId: row.journalId,
    bookDate: formatIsoDate(row.bookDate),
    currency: 'PKR',
    amount: formatMoney(amount),
    description: row.description,
    settlementType,
    status,
    allocatedTotal: formatMoney(allocated),
    outstanding: formatMoney(outstanding),
    version: row.version,
  };
}

export async function createExpense(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  clientKey: string,
  input: {
    categoryId: string;
    supplierId?: string | null | undefined;
    methodId?: string | null | undefined;
    bookDate: string;
    amount: string;
    description: string;
    currency?: 'PKR' | undefined;
  },
): Promise<{ expense: ExpenseDto; replayed: boolean }> {
  const supplierId = input.supplierId ?? null;
  const methodId = input.methodId ?? null;
  // D-034: must be either paid (methodId set) or credit supplier bill (supplierId set, methodId null).
  if (!methodId && !supplierId) throw new ApplicationError(400);
  const amount = parseMoney(input.amount);
  const description = input.description.trim();
  const fingerprint = deepCanonicalFingerprint({
    categoryId: input.categoryId,
    supplierId,
    methodId,
    bookDate: input.bookDate,
    amount: formatMoney(amount),
    description,
    currency: 'PKR',
  });

  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['expenses.create'],
    { lock: true, retry: true, resource: 'EXPENSE', resourceId: tenantId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, ['expenses.create'], 'EXPENSE', tenantId);
      const existing = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        'expenses.create',
        clientKey,
        fingerprint,
      );
      if (existing) {
        return {
          expense: await fetchExpenseDto(tx, tenantId, existing.resourceId),
          replayed: true,
        };
      }
      if (supplierId) {
        const [supplier] = await tx.lockParties([supplierId]);
        if (!supplier || supplier.kind !== 'SUPPLIER') throw new ApplicationError(404);
        if (supplier.archived_at !== null) throw new ApplicationError(409);
      }
      const cat = await tx.expenseCategory.findUnique({
        where: { tenantId_id: { tenantId, id: input.categoryId } },
        select: { id: true, archivedAt: true },
      });
      if (!cat) throw new ApplicationError(404);
      if (cat.archivedAt !== null) throw new ApplicationError(409);
      if (methodId) {
        const method = await tx.paymentMethod.findUnique({
          where: { tenantId_id: { tenantId, id: methodId } },
          select: { id: true, archivedAt: true },
        });
        if (!method) throw new ApplicationError(404);
        if (method.archivedAt !== null) throw new ApplicationError(409);
      }
      const now = await tx.now();
      const intent = await tx.insertOperationIntent({
        actorId: ctx.membershipId,
        action: 'expenses.create',
        clientKey,
        fingerprint,
        completedAt: now,
      });
      const draft = await tx.insertExpenseDraft({
        categoryId: cat.id,
        creatorId: ctx.membershipId,
        supplierId,
        methodId,
        bookDate: input.bookDate,
        amount: formatMoney(amount),
        description,
      });
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        'EXPENSE_CREATED',
        'EXPENSE',
        draft.id,
        intent.id,
      );
      return { expense: await fetchExpenseDto(tx, tenantId, draft.id), replayed: false };
    },
  );
}

export async function updateExpense(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  expenseId: string,
  input: {
    version: number;
    categoryId?: string | undefined;
    supplierId?: string | null | undefined;
    methodId?: string | null | undefined;
    bookDate?: string | undefined;
    amount?: string | undefined;
    description?: string | undefined;
  },
): Promise<ExpenseDto> {
  if (
    input.categoryId === undefined &&
    input.supplierId === undefined &&
    input.methodId === undefined &&
    input.bookDate === undefined &&
    input.amount === undefined &&
    input.description === undefined
  ) {
    throw new ApplicationError(400);
  }
  const nextAmount = input.amount !== undefined ? formatMoney(parseMoney(input.amount)) : undefined;
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['expenses.update'],
    { lock: true, retry: true, resource: 'EXPENSE', resourceId: expenseId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, ['expenses.update'], 'EXPENSE', expenseId);
      if (input.supplierId) {
        const [supplier] = await tx.lockParties([input.supplierId]);
        if (!supplier || supplier.kind !== 'SUPPLIER') throw new ApplicationError(404);
        if (supplier.archived_at !== null) throw new ApplicationError(409);
      }
      const [exp] = await tx.lockExpenses([expenseId]);
      if (!exp) throw new ApplicationError(404);
      if (exp.journal_id !== null) throw new ApplicationError(409);
      if (exp.version !== input.version) throw new ApplicationError(409);
      const nextSupplier = input.supplierId !== undefined ? input.supplierId : exp.supplier_id;
      const nextMethod = input.methodId !== undefined ? input.methodId : exp.method_id;
      if (!nextMethod && !nextSupplier) throw new ApplicationError(400);
      if (input.categoryId !== undefined) {
        const cat = await tx.expenseCategory.findUnique({
          where: { tenantId_id: { tenantId, id: input.categoryId } },
          select: { id: true, archivedAt: true },
        });
        if (!cat) throw new ApplicationError(404);
        if (cat.archivedAt !== null) throw new ApplicationError(409);
      }
      if (input.methodId) {
        const method = await tx.paymentMethod.findUnique({
          where: { tenantId_id: { tenantId, id: input.methodId } },
          select: { id: true, archivedAt: true },
        });
        if (!method) throw new ApplicationError(404);
        if (method.archivedAt !== null) throw new ApplicationError(409);
      }
      await tx.expense.update({
        where: { tenantId_id: { tenantId, id: expenseId } },
        data: {
          version: exp.version + 1,
          ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
          ...(input.supplierId !== undefined ? { supplierId: input.supplierId } : {}),
          ...(input.methodId !== undefined ? { methodId: input.methodId } : {}),
          ...(input.bookDate !== undefined
            ? { bookDate: new Date(`${input.bookDate}T00:00:00.000Z`) }
            : {}),
          ...(nextAmount !== undefined ? { amount: nextAmount } : {}),
          ...(input.description !== undefined ? { description: input.description.trim() } : {}),
        },
        select: { id: true },
      });
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        'EXPENSE_UPDATED',
        'EXPENSE',
        expenseId,
      );
      return fetchExpenseDto(tx, tenantId, expenseId);
    },
  );
}

export async function postExpense(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  expenseId: string,
  clientKey: string,
  input: { version: number },
): Promise<{ expense: ExpenseDto; replayed: boolean }> {
  const fingerprint = deepCanonicalFingerprint({
    action: 'expenses.post',
    expenseId,
    version: input.version,
  });
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['expenses.post'],
    { lock: true, retry: true, resource: 'EXPENSE', resourceId: expenseId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, ['expenses.post'], 'EXPENSE', expenseId);
      const existing = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        'expenses.post',
        clientKey,
        fingerprint,
      );
      if (existing) {
        return {
          expense: await fetchExpenseDto(tx, tenantId, existing.resourceId),
          replayed: true,
        };
      }
      const preview = await tx.expense.findUnique({
        where: { tenantId_id: { tenantId, id: expenseId } },
        select: {
          supplierId: true,
          category: { select: { accountId: true } },
          method: { select: { accountId: true } },
        },
      });
      if (!preview) throw new ApplicationError(404);
      if (preview.supplierId) {
        const [supplier] = await tx.lockParties([preview.supplierId]);
        if (!supplier || supplier.kind !== 'SUPPLIER') throw new ApplicationError(404);
        if (supplier.archived_at !== null) throw new ApplicationError(409);
      }
      // Lock accounts (#6) before expenses (#8) to preserve deterministic lock order.
      const acctIdsToLock = [
        preview.category.accountId,
        ...(preview.method ? [preview.method.accountId] : []),
      ];
      await tx.lockAccounts(acctIdsToLock);
      const [exp] = await tx.lockExpenses([expenseId]);
      if (!exp) throw new ApplicationError(404);
      if (exp.journal_id !== null) throw new ApplicationError(409);
      if (exp.version !== input.version) throw new ApplicationError(409);
      if (!exp.method_id && !exp.supplier_id) throw new ApplicationError(400);

      const cat = await tx.expenseCategory.findUnique({
        where: { tenantId_id: { tenantId, id: exp.category_id } },
        select: { id: true, name: true, accountId: true, archivedAt: true },
      });
      if (!cat || cat.archivedAt !== null) throw new ApplicationError(409);
      const catAcct = await tx.account.findUnique({
        where: { tenantId_id: { tenantId, id: cat.accountId } },
        select: { id: true, kind: true, archivedAt: true },
      });
      if (!catAcct || catAcct.archivedAt !== null || catAcct.kind !== 'EXPENSE') {
        throw new ApplicationError(409);
      }

      const amount = dbToMoney(exp.amount);
      const controls = await resolveControlAccounts(tx, tenantId);
      let creditAccountId: string;
      let creditPartyId: string | null = null;
      if (exp.method_id) {
        const method = await tx.paymentMethod.findUnique({
          where: { tenantId_id: { tenantId, id: exp.method_id } },
          select: { id: true, accountId: true, archivedAt: true },
        });
        if (!method || method.archivedAt !== null) throw new ApplicationError(409);
        const methodAcct = await tx.account.findUnique({
          where: { tenantId_id: { tenantId, id: method.accountId } },
          select: { id: true, archivedAt: true },
        });
        if (!methodAcct || methodAcct.archivedAt !== null) throw new ApplicationError(409);
        creditAccountId = methodAcct.id;
      } else {
        if (!exp.supplier_id) throw new ApplicationError(400);
        creditAccountId = controls.payableId;
        creditPartyId = exp.supplier_id;
      }

      await postAtomicJournal(tx, {
        tenantId,
        actorId: ctx.membershipId,
        requestId,
        action: 'expenses.post',
        clientKey,
        fingerprint,
        bookDate: formatIsoDate(exp.book_date),
        description: exp.method_id
          ? `Expense (${cat.name}): ${exp.description}`
          : `Supplier Bill (${cat.name}): ${exp.description}`,
        lines: [
          { accountId: catAcct.id, partyId: null, side: 'DEBIT', amount },
          { accountId: creditAccountId, partyId: creditPartyId, side: 'CREDIT', amount },
        ],
        auditAction: 'EXPENSE_POSTED',
        auditResource: 'EXPENSE',
        outboxEventType: 'ExpensePosted',
        attachSources: async (journalId) => {
          await tx.expense.update({
            where: { tenantId_id: { tenantId, id: expenseId } },
            data: { journalId, version: exp.version + 1 },
            select: { id: true },
          });
          return expenseId;
        },
      });
      return { expense: await fetchExpenseDto(tx, tenantId, expenseId), replayed: false };
    },
  );
}

export async function listExpenses(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  query: {
    page: number;
    limit: number;
    categoryId?: string | undefined;
    supplierId?: string | undefined;
    settlementType?: ExpenseSettlementType | undefined;
    from?: string | undefined;
    to?: string | undefined;
    sortOrder: 'asc' | 'desc';
  },
): Promise<{ items: ExpenseDto[]; total: number }> {
  enforceOffsetBudget(query.page, query.limit);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['expenses.read'],
    { resource: 'EXPENSE', resourceId: tenantId },
    async (tx) => {
      const where = {
        tenantId,
        ...(query.categoryId ? { categoryId: query.categoryId } : {}),
        ...(query.supplierId ? { supplierId: query.supplierId } : {}),
        ...(query.settlementType === 'CREDIT'
          ? { methodId: null }
          : query.settlementType === 'PAID'
            ? { methodId: { not: null } }
            : {}),
        ...(query.from || query.to
          ? {
              bookDate: {
                ...(query.from ? { gte: new Date(`${query.from}T00:00:00.000Z`) } : {}),
                ...(query.to ? { lte: new Date(`${query.to}T00:00:00.000Z`) } : {}),
              },
            }
          : {}),
      };
      const [total, rows] = await Promise.all([
        tx.expense.count({ where }),
        tx.expense.findMany({
          where,
          orderBy: [{ bookDate: query.sortOrder }, { id: query.sortOrder }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
          select: { id: true },
        }),
      ]);
      const items: ExpenseDto[] = [];
      for (const r of rows) items.push(await fetchExpenseDto(tx, tenantId, r.id));
      return { total, items };
    },
  );
}

export async function getExpense(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  expenseId: string,
): Promise<ExpenseDto> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['expenses.read'],
    { resource: 'EXPENSE', resourceId: expenseId },
    (tx) => fetchExpenseDto(tx, tenantId, expenseId),
  );
}

export async function reverseExpense(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  expenseId: string,
  clientKey: string,
  input: { bookDate: string; reason: string },
): Promise<{ journal: JournalDto; replayed: boolean }> {
  const reason = input.reason.trim();
  const fingerprint = deepCanonicalFingerprint({
    action: 'expenses.reverse',
    expenseId,
    bookDate: input.bookDate,
    reason,
  });
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['ledger.reverse'],
    { lock: true, retry: true, resource: 'EXPENSE', resourceId: expenseId },
    async (tx, ctx) => {
      const actorAuth = await lockAndVerifyActor(
        tx,
        tenantId,
        ctx,
        ['ledger.reverse'],
        'EXPENSE',
        expenseId,
      );
      const [exp] = await tx.lockExpenses([expenseId]);
      if (!exp) throw new ApplicationError(404);
      if (!exp.journal_id) throw new ApplicationError(409);
      return reverseJournalInTx(tx, {
        tenantId,
        actorId: ctx.membershipId,
        actorPermissions: actorAuth.permissions,
        requestId,
        action: 'expenses.reverse',
        clientKey,
        fingerprint,
        targetJournalId: exp.journal_id,
        bookDate: input.bookDate,
        reason,
        auditAction: 'EXPENSE_REVERSED',
        auditResource: 'EXPENSE',
        outboxEventType: 'ExpenseReversed',
        forcedPermission: 'ledger.reverse',
      });
    },
  );
}
