// Transactions & durable operation outcome service (API-042..046).
import type { Database } from '../../infrastructure/database/database.ts';
import { ApplicationError } from '../../shared/problems.ts';
import { INTENT_READ_PERMISSION, lookupOperationIntent } from '../accounting/intent.ts';
import {
  addMoney,
  dbToMoney,
  deepCanonicalFingerprint,
  formatIsoDate,
  formatMoney,
  parseMoney,
  ZERO_MONEY,
} from '../accounting/money.ts';
import { SYSTEM_ACCOUNT_CODES, type ControlKind } from '../accounts/service.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import {
  fetchJournalDto,
  postAtomicJournal,
  reverseJournalInTx,
  type JournalDto,
  type PostingLineInput,
} from '../ledger/posting.ts';
import type { TenantPermissionCode } from '../permissions/catalog.ts';
import {
  DeniedActionError,
  enforceOffsetBudget,
  inAuthorizedTenant,
  lockAndVerifyActor,
} from '../tenants/context.ts';

export type DirectTransactionInput =
  | {
      kind: 'TRANSFER';
      bookDate: string;
      description: string;
      fromAccountId: string;
      toAccountId: string;
      amount: string;
    }
  | {
      kind: 'INCOME';
      bookDate: string;
      description: string;
      cashAccountId: string;
      incomeAccountId: string;
      amount: string;
    }
  | {
      kind: 'EXPENSE';
      bookDate: string;
      description: string;
      cashAccountId: string;
      expenseAccountId: string;
      amount: string;
    }
  | {
      kind: 'ADJUSTMENT';
      bookDate: string;
      description: string;
      debitAccountId: string;
      creditAccountId: string;
      amount: string;
    };

export interface TransactionSummaryDto {
  id: string;
  bookDate: string;
  currency: 'PKR';
  description: string;
  sourceType: JournalDto['sourceType'];
  sourceId: string | null;
  reverseOfId: string | null;
  reversedById: string | null;
  amount: string;
  createdAt: string;
}

export interface OperationOutcomeDto {
  operation: string;
  key: string;
  status: 'COMPLETED';
  intentId: string;
  resource: string;
  resourceId: string;
  completedAt: string;
}

const RESTRICTED_CONTROLS = new Set<ControlKind>([
  'RECEIVABLE',
  'PAYABLE',
  'CUSTOMER_ADVANCE',
  'SUPPLIER_ADVANCE',
  'OPENING',
]);

function isCashOrBank(control: ControlKind): boolean {
  return control === 'CASH' || control === 'BANK';
}

function extraPermissionsFor(kind: DirectTransactionInput['kind']): TenantPermissionCode[] {
  // Prevent generic transactions.post from bypassing source-specific permissions.
  switch (kind) {
    case 'TRANSFER':
      return ['transactions.post', 'ledger.post', 'payments.record'];
    case 'INCOME':
      return ['transactions.post', 'payments.record'];
    case 'EXPENSE':
      return ['transactions.post', 'expenses.post', 'payments.record'];
    case 'ADJUSTMENT':
      return ['transactions.post', 'ledger.post'];
  }
}

export async function postTransaction(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  clientKey: string,
  input: DirectTransactionInput,
): Promise<{ transaction: JournalDto; replayed: boolean }> {
  const amount = parseMoney(input.amount);
  const normAmount = formatMoney(amount);
  const fingerprint = deepCanonicalFingerprint({
    ...input,
    description: input.description.trim(),
    amount: normAmount,
  });
  const required = extraPermissionsFor(input.kind);

  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    required,
    { lock: true, retry: true, resource: 'TRANSACTION', resourceId: tenantId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, required, 'TRANSACTION', tenantId);
      const existing = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        'transactions.post',
        clientKey,
        fingerprint,
      );
      if (existing) {
        return {
          transaction: await fetchJournalDto(tx, tenantId, existing.resourceId),
          replayed: true,
        };
      }

      const [firstId, secondId] =
        input.kind === 'TRANSFER'
          ? [input.fromAccountId, input.toAccountId]
          : input.kind === 'INCOME'
            ? [input.cashAccountId, input.incomeAccountId]
            : input.kind === 'EXPENSE'
              ? [input.cashAccountId, input.expenseAccountId]
              : [input.debitAccountId, input.creditAccountId];
      if (firstId === secondId) throw new ApplicationError(400);

      const locked = await tx.lockAccounts([firstId, secondId]);
      const a1 = locked.find((a) => a.id === firstId);
      const a2 = locked.find((a) => a.id === secondId);
      if (!a1 || !a2) throw new ApplicationError(404);
      if (a1.archived_at !== null || a2.archived_at !== null) throw new ApplicationError(409);

      let lines: PostingLineInput[];
      if (input.kind === 'TRANSFER') {
        if (!isCashOrBank(a1.control) || !isCashOrBank(a2.control)) throw new ApplicationError(400);
        lines = [
          { accountId: a2.id, side: 'DEBIT', amount },
          { accountId: a1.id, side: 'CREDIT', amount },
        ];
      } else if (input.kind === 'INCOME') {
        if (!isCashOrBank(a1.control) || a2.kind !== 'INCOME' || a2.control !== 'GENERAL') {
          throw new ApplicationError(400);
        }
        lines = [
          { accountId: a1.id, side: 'DEBIT', amount },
          { accountId: a2.id, side: 'CREDIT', amount },
        ];
      } else if (input.kind === 'EXPENSE') {
        if (!isCashOrBank(a1.control) || a2.kind !== 'EXPENSE' || a2.control !== 'GENERAL') {
          throw new ApplicationError(400);
        }
        lines = [
          { accountId: a2.id, side: 'DEBIT', amount },
          { accountId: a1.id, side: 'CREDIT', amount },
        ];
      } else {
        // ADJUSTMENT: forbid control accounts, cash/bank (use TRANSFER/INCOME/EXPENSE), and Tax Payable.
        for (const a of [a1, a2]) {
          if (
            RESTRICTED_CONTROLS.has(a.control) ||
            isCashOrBank(a.control) ||
            a.code === SYSTEM_ACCOUNT_CODES.TAX_PAYABLE
          ) {
            throw new ApplicationError(403);
          }
        }
        lines = [
          { accountId: a1.id, side: 'DEBIT', amount },
          { accountId: a2.id, side: 'CREDIT', amount },
        ];
      }

      const posted = await postAtomicJournal(tx, {
        tenantId,
        actorId: ctx.membershipId,
        requestId,
        action: 'transactions.post',
        clientKey,
        fingerprint,
        bookDate: input.bookDate,
        description: input.description,
        lines,
        auditAction: 'TRANSACTION_POSTED',
        auditResource: 'JOURNAL',
        outboxEventType: 'TransactionPosted',
      });
      return {
        transaction: await fetchJournalDto(tx, tenantId, posted.journalId),
        replayed: false,
      };
    },
  );
}

export async function listTransactions(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  query: {
    page: number;
    limit: number;
    from?: string | undefined;
    to?: string | undefined;
    partyId?: string | undefined;
    search?: string | undefined;
    sourceType?: JournalDto['sourceType'] | undefined;
    sortOrder: 'asc' | 'desc';
  },
): Promise<{ items: TransactionSummaryDto[]; total: number }> {
  enforceOffsetBudget(query.page, query.limit);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['transactions.read'],
    { resource: 'TRANSACTION', resourceId: tenantId },
    async (tx) => {
      const term = query.search?.trim();
      const sourceWhere =
        query.sourceType === 'INVOICE'
          ? { invoiceAsJournal: { isNot: null } }
          : query.sourceType === 'PAYMENT'
            ? { paymentAsJournal: { isNot: null } }
            : query.sourceType === 'EXPENSE'
              ? { expenseAsJournal: { isNot: null } }
              : query.sourceType === 'REVERSAL'
                ? { reverseOfId: { not: null } }
                : query.sourceType === 'ALLOCATION'
                  ? {
                      reverseOfId: null,
                      paymentAsJournal: null,
                      allocationAsJournal: { some: {} },
                    }
                  : query.sourceType === 'LEDGER'
                    ? {
                        reverseOfId: null,
                        invoiceAsJournal: null,
                        paymentAsJournal: null,
                        expenseAsJournal: null,
                        allocationAsJournal: { none: {} },
                      }
                    : {};
      const where = {
        tenantId,
        status: 'POSTED' as const,
        ...(query.from || query.to
          ? {
              bookDate: {
                ...(query.from ? { gte: new Date(`${query.from}T00:00:00.000Z`) } : {}),
                ...(query.to ? { lte: new Date(`${query.to}T00:00:00.000Z`) } : {}),
              },
            }
          : {}),
        ...(query.partyId ? { journalLineAsJournal: { some: { partyId: query.partyId } } } : {}),
        ...(term ? { description: { contains: term, mode: 'insensitive' as const } } : {}),
        ...sourceWhere,
      };
      const [total, rows] = await Promise.all([
        tx.journal.count({ where }),
        tx.journal.findMany({
          where,
          orderBy: [
            { bookDate: query.sortOrder },
            { createdAt: query.sortOrder },
            { id: query.sortOrder },
          ],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
          select: {
            id: true,
            bookDate: true,
            description: true,
            reverseOfId: true,
            createdAt: true,
            journalAsReverseOf: { select: { id: true } },
            invoiceAsJournal: { select: { id: true } },
            paymentAsJournal: { select: { id: true } },
            expenseAsJournal: { select: { id: true } },
            allocationAsJournal: { select: { id: true }, take: 1 },
            journalLineAsJournal: { where: { side: 'DEBIT' }, select: { amount: true } },
          },
        }),
      ]);
      return {
        total,
        items: rows.map((r) => {
          let sum = ZERO_MONEY;
          for (const l of r.journalLineAsJournal) sum = addMoney(sum, dbToMoney(l.amount));
          let sourceType: JournalDto['sourceType'] = 'LEDGER';
          let sourceId: string | null = null;
          if (r.reverseOfId) {
            sourceType = 'REVERSAL';
            sourceId = r.reverseOfId;
          } else if (r.invoiceAsJournal) {
            sourceType = 'INVOICE';
            sourceId = r.invoiceAsJournal.id;
          } else if (r.paymentAsJournal) {
            sourceType = 'PAYMENT';
            sourceId = r.paymentAsJournal.id;
          } else if (r.expenseAsJournal) {
            sourceType = 'EXPENSE';
            sourceId = r.expenseAsJournal.id;
          } else if (r.allocationAsJournal.length > 0) {
            sourceType = 'ALLOCATION';
            sourceId = r.allocationAsJournal[0]?.id ?? null;
          }
          return {
            id: r.id,
            bookDate: formatIsoDate(r.bookDate),
            currency: 'PKR',
            description: r.description,
            sourceType,
            sourceId,
            reverseOfId: r.reverseOfId,
            reversedById: r.journalAsReverseOf?.id ?? null,
            amount: formatMoney(sum),
            createdAt: r.createdAt.toISOString(),
          };
        }),
      };
    },
  );
}

export async function getTransaction(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  journalId: string,
): Promise<JournalDto> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['transactions.read'],
    { resource: 'TRANSACTION', resourceId: journalId },
    (tx) => fetchJournalDto(tx, tenantId, journalId),
  );
}

export async function reverseTransaction(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  journalId: string,
  clientKey: string,
  input: { bookDate: string; reason: string },
): Promise<{ journal: JournalDto; replayed: boolean }> {
  const reason = input.reason.trim();
  const fingerprint = deepCanonicalFingerprint({
    action: 'transactions.reverse',
    journalId,
    bookDate: input.bookDate,
    reason,
  });
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    [], // Dynamic source.reverse evaluated inside reverseJournalInTx after locking actor.
    { lock: true, retry: true, resource: 'JOURNAL', resourceId: journalId },
    async (tx, ctx) => {
      const actorAuth = await lockAndVerifyActor(tx, tenantId, ctx, [], 'JOURNAL', journalId);
      return reverseJournalInTx(tx, {
        tenantId,
        actorId: ctx.membershipId,
        actorPermissions: actorAuth.permissions,
        requestId,
        action: 'transactions.reverse',
        clientKey,
        fingerprint,
        targetJournalId: journalId,
        bookDate: input.bookDate,
        reason,
        auditAction: 'TRANSACTION_REVERSED',
        auditResource: 'JOURNAL',
        outboxEventType: 'TransactionReversed',
      });
    },
  );
}

export async function getOperationOutcome(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  operation: string,
  clientKey: string,
): Promise<OperationOutcomeDto> {
  const requiredPerm = INTENT_READ_PERMISSION[operation];
  if (!requiredPerm) throw new ApplicationError(404);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    [],
    { resource: 'OPERATION_INTENT', resourceId: tenantId },
    async (tx, ctx) => {
      if (!ctx.permissions.has(requiredPerm)) {
        throw new DeniedActionError(403, {
          membershipId: ctx.membershipId,
          action: 'AUTHORIZATION_DENIED',
          resource: 'OPERATION_INTENT',
          resourceId: tenantId,
        });
      }
      // Strictly caller's own intent (source.readOwnOutcome); foreign actor returns 404.
      const intent = await tx.operationIntent.findUnique({
        where: {
          tenantId_actorId_action_clientKey: {
            tenantId,
            actorId: ctx.membershipId,
            action: operation,
            clientKey,
          },
        },
        select: { id: true, completedAt: true },
      });
      if (!intent?.completedAt) throw new ApplicationError(404);
      const ev = await tx.auditEvent.findFirst({
        where: { tenantId, intentId: intent.id, outcome: 'SUCCESS' },
        select: { resource: true, resourceId: true },
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      });
      if (!ev) throw new ApplicationError(404);
      return {
        operation,
        key: clientKey,
        status: 'COMPLETED',
        intentId: intent.id,
        resource: ev.resource,
        resourceId: ev.resourceId,
        completedAt: intent.completedAt.toISOString(),
      };
    },
  );
}
