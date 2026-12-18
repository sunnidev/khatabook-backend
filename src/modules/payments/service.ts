// Payments & allocations service (API-056..060).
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
  type Money,
} from '../accounting/money.ts';
import { resolveControlAccounts } from '../accounts/service.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import {
  fetchJournalDto,
  postAtomicJournal,
  reverseJournalInTx,
  type JournalDto,
  type PostingLineInput,
} from '../ledger/posting.ts';
import { computePartyBalances } from '../parties/service.ts';
import type { TenantPermissionCode } from '../permissions/catalog.ts';
import { enforceOffsetBudget, inAuthorizedTenant, lockAndVerifyActor } from '../tenants/context.ts';

export type PaymentDirection = 'IN' | 'OUT';

export interface AllocationTargetInput {
  invoiceId?: string | undefined;
  expenseId?: string | undefined;
  amount: string;
}

export interface PaymentAllocationDto {
  id: string;
  invoiceId: string | null;
  expenseId: string | null;
  journalId: string;
  undoOfId: string | null;
  amount: string;
}

export interface PaymentDto {
  id: string;
  partyId: string;
  methodId: string;
  methodName: string;
  journalId: string;
  direction: PaymentDirection;
  bookDate: string;
  currency: 'PKR';
  amount: string;
  allocatedTotal: string;
  unappliedAmount: string;
  reference: string | null;
  reversed: boolean;
  reversedById: string | null;
  allocations: PaymentAllocationDto[];
}

async function activeAllocatedFor(
  tx: TenantTransaction,
  tenantId: string,
  filter: { paymentId?: string; invoiceId?: string; expenseId?: string },
): Promise<Money> {
  const rows = await tx.allocation.findMany({
    where: { tenantId, ...filter },
    select: { undoOfId: true, amount: true },
  });
  let sum = ZERO_MONEY;
  for (const r of rows) {
    const amt = dbToMoney(r.amount);
    sum = r.undoOfId === null ? addMoney(sum, amt) : subMoney(sum, amt);
  }
  return sum;
}

async function fetchPaymentDto(
  tx: TenantTransaction,
  tenantId: string,
  paymentId: string,
): Promise<PaymentDto> {
  const row = await tx.payment.findUnique({
    where: { tenantId_id: { tenantId, id: paymentId } },
    select: {
      id: true,
      partyId: true,
      methodId: true,
      journalId: true,
      direction: true,
      bookDate: true,
      amount: true,
      reference: true,
      method: { select: { name: true } },
      journal: { select: { journalAsReverseOf: { select: { id: true } } } },
      allocationAsPayment: {
        orderBy: [{ id: 'asc' }],
        select: {
          id: true,
          invoiceId: true,
          expenseId: true,
          journalId: true,
          undoOfId: true,
          amount: true,
        },
      },
    },
  });
  if (!row) throw new ApplicationError(404);
  const amount = dbToMoney(row.amount);
  let allocated = ZERO_MONEY;
  const allocations: PaymentAllocationDto[] = row.allocationAsPayment.map((a) => {
    const amt = dbToMoney(a.amount);
    allocated = a.undoOfId === null ? addMoney(allocated, amt) : subMoney(allocated, amt);
    return {
      id: a.id,
      invoiceId: a.invoiceId,
      expenseId: a.expenseId,
      journalId: a.journalId,
      undoOfId: a.undoOfId,
      amount: formatMoney(amt),
    };
  });
  const reversedById = row.journal.journalAsReverseOf?.id ?? null;
  const reversed = reversedById !== null;
  return {
    id: row.id,
    partyId: row.partyId,
    methodId: row.methodId,
    methodName: row.method.name,
    journalId: row.journalId,
    direction: row.direction,
    bookDate: formatIsoDate(row.bookDate),
    currency: 'PKR',
    amount: formatMoney(amount),
    allocatedTotal: formatMoney(allocated),
    unappliedAmount: formatMoney(reversed ? ZERO_MONEY : subMoney(amount, allocated)),
    reference: row.reference,
    reversed,
    reversedById,
    allocations,
  };
}

function validateAndParseAllocations(
  direction: PaymentDirection,
  inputs: readonly AllocationTargetInput[],
): { invoiceId: string | null; expenseId: string | null; amount: Money }[] {
  const seen = new Set<string>();
  return inputs.map((item) => {
    if (Boolean(item.invoiceId) === Boolean(item.expenseId)) throw new ApplicationError(400);
    if (direction === 'IN' && !item.invoiceId) throw new ApplicationError(400);
    if (direction === 'OUT' && !item.expenseId) throw new ApplicationError(400);
    const key = item.invoiceId ? `I:${item.invoiceId}` : `E:${item.expenseId}`;
    if (seen.has(key)) throw new ApplicationError(400);
    seen.add(key);
    return {
      invoiceId: item.invoiceId ?? null,
      expenseId: item.expenseId ?? null,
      amount: parseMoney(item.amount),
    };
  });
}

async function lockAndValidateTargets(
  tx: TenantTransaction,
  tenantId: string,
  partyId: string,
  allocationBookDate: string,
  parsed: readonly { invoiceId: string | null; expenseId: string | null; amount: Money }[],
): Promise<Money> {
  const invoiceIds = parsed.map((a) => a.invoiceId).filter((id): id is string => id !== null);
  const expenseIds = parsed.map((a) => a.expenseId).filter((id): id is string => id !== null);
  const lockedInvoices = invoiceIds.length ? await tx.lockInvoices(invoiceIds) : [];
  const lockedExpenses = expenseIds.length ? await tx.lockExpenses(expenseIds) : [];
  const invMap = new Map(lockedInvoices.map((i) => [i.id, i]));
  const expMap = new Map(lockedExpenses.map((e) => [e.id, e]));

  let appliedSum = ZERO_MONEY;
  for (const item of parsed) {
    if (item.invoiceId) {
      const inv = invMap.get(item.invoiceId);
      if (!inv) throw new ApplicationError(404);
      if (inv.party_id !== partyId) throw new ApplicationError(400);
      if (!inv.journal_id) throw new ApplicationError(409);
      // Allocation cannot precede the underlying invoice book_date (prevents negative historical AR).
      if (allocationBookDate < formatIsoDate(inv.book_date)) throw new ApplicationError(400);
      const rev = await tx.journal.findFirst({
        where: { tenantId, reverseOfId: inv.journal_id },
        select: { id: true },
      });
      if (rev) throw new ApplicationError(409);
      const used = await activeAllocatedFor(tx, tenantId, { invoiceId: inv.id });
      const residual = subMoney(dbToMoney(inv.total), used);
      if (item.amount > residual) throw new ApplicationError(409);
    } else if (item.expenseId) {
      const exp = expMap.get(item.expenseId);
      if (!exp) throw new ApplicationError(404);
      // Credit supplier bills only (method_id IS NULL per kf_check_allocation:146).
      if (exp.method_id !== null || exp.supplier_id !== partyId) throw new ApplicationError(400);
      if (!exp.journal_id) throw new ApplicationError(409);
      // Allocation cannot precede the underlying credit supplier bill book_date (prevents negative historical AP).
      if (allocationBookDate < formatIsoDate(exp.book_date)) throw new ApplicationError(400);
      const rev = await tx.journal.findFirst({
        where: { tenantId, reverseOfId: exp.journal_id },
        select: { id: true },
      });
      if (rev) throw new ApplicationError(409);
      const used = await activeAllocatedFor(tx, tenantId, { expenseId: exp.id });
      const residual = subMoney(dbToMoney(exp.amount), used);
      if (item.amount > residual) throw new ApplicationError(409);
    }
    appliedSum = addMoney(appliedSum, item.amount);
  }
  return appliedSum;
}

export async function recordPayment(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  clientKey: string,
  input: {
    partyId: string;
    methodId: string;
    direction: PaymentDirection;
    bookDate: string;
    amount: string;
    reference?: string | null | undefined;
    currency?: 'PKR' | undefined;
    allocations?: AllocationTargetInput[] | undefined;
  },
): Promise<{ payment: PaymentDto; replayed: boolean }> {
  const amount = parseMoney(input.amount);
  const parsedAllocs = validateAndParseAllocations(input.direction, input.allocations ?? []);
  const required: TenantPermissionCode[] =
    parsedAllocs.length > 0 ? ['payments.record', 'payments.allocate'] : ['payments.record'];
  const ref =
    input.reference !== undefined && input.reference !== null
      ? input.reference.trim() || null
      : null;
  const fingerprint = deepCanonicalFingerprint({
    partyId: input.partyId,
    methodId: input.methodId,
    direction: input.direction,
    bookDate: input.bookDate,
    amount: formatMoney(amount),
    reference: ref,
    currency: 'PKR',
    allocations: parsedAllocs.map((a) => ({
      invoiceId: a.invoiceId,
      expenseId: a.expenseId,
      amount: formatMoney(a.amount),
    })),
  });

  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    required,
    { lock: true, retry: true, resource: 'PAYMENT', resourceId: tenantId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, required, 'PAYMENT', tenantId);
      const existing = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        'payments.record',
        clientKey,
        fingerprint,
      );
      if (existing) {
        return {
          payment: await fetchPaymentDto(tx, tenantId, existing.resourceId),
          replayed: true,
        };
      }

      // Lock party (#5) -> payment method account (#6) -> targets (#7 invoices / #8 expenses).
      const [party] = await tx.lockParties([input.partyId]);
      if (!party) throw new ApplicationError(404);
      const expectedKind = input.direction === 'IN' ? 'CUSTOMER' : 'SUPPLIER';
      if (party.kind !== expectedKind) throw new ApplicationError(400);

      // Archived party: allowed only to settle an existing open balance (never create a new excess advance).
      if (party.archived_at !== null) {
        const bal = await computePartyBalances(tx, tenantId, party.id, party.kind);
        if (bal.netPosition <= ZERO_MONEY || amount > bal.netPosition) {
          throw new ApplicationError(409);
        }
      }

      const method = await tx.paymentMethod.findUnique({
        where: { tenantId_id: { tenantId, id: input.methodId } },
        select: { id: true, name: true, accountId: true, archivedAt: true },
      });
      if (!method) throw new ApplicationError(404);
      if (method.archivedAt !== null) throw new ApplicationError(409);
      const [methodAcct] = await tx.lockAccounts([method.accountId]);
      if (!methodAcct || methodAcct.archived_at !== null) throw new ApplicationError(409);

      const appliedSum = await lockAndValidateTargets(
        tx,
        tenantId,
        party.id,
        input.bookDate,
        parsedAllocs,
      );
      if (appliedSum > amount) throw new ApplicationError(409);
      const unapplied = subMoney(amount, appliedSum);

      const controls = await resolveControlAccounts(tx, tenantId);
      const lines: PostingLineInput[] = [];
      if (input.direction === 'IN') {
        lines.push({ accountId: methodAcct.id, partyId: null, side: 'DEBIT', amount });
        if (appliedSum > ZERO_MONEY) {
          lines.push({
            accountId: controls.receivableId,
            partyId: party.id,
            side: 'CREDIT',
            amount: appliedSum,
          });
        }
        if (unapplied > ZERO_MONEY) {
          lines.push({
            accountId: controls.customerAdvanceId,
            partyId: party.id,
            side: 'CREDIT',
            amount: unapplied,
          });
        }
      } else {
        if (appliedSum > ZERO_MONEY) {
          lines.push({
            accountId: controls.payableId,
            partyId: party.id,
            side: 'DEBIT',
            amount: appliedSum,
          });
        }
        if (unapplied > ZERO_MONEY) {
          lines.push({
            accountId: controls.supplierAdvanceId,
            partyId: party.id,
            side: 'DEBIT',
            amount: unapplied,
          });
        }
        lines.push({ accountId: methodAcct.id, partyId: null, side: 'CREDIT', amount });
      }

      const posted = await postAtomicJournal(tx, {
        tenantId,
        actorId: ctx.membershipId,
        requestId,
        action: 'payments.record',
        clientKey,
        fingerprint,
        bookDate: input.bookDate,
        description:
          input.direction === 'IN'
            ? `Customer Receipt (${method.name})${ref ? ` ${ref}` : ''}`
            : `Supplier Payment (${method.name})${ref ? ` ${ref}` : ''}`,
        lines,
        auditAction: 'PAYMENT_RECORDED',
        auditResource: 'PAYMENT',
        outboxEventType: 'PaymentRecorded',
        attachSources: async (journalId) => {
          const pay = await tx.insertPayment({
            partyId: party.id,
            methodId: method.id,
            journalId,
            direction: input.direction,
            bookDate: input.bookDate,
            amount: formatMoney(amount),
            reference: ref,
          });
          for (const alloc of parsedAllocs) {
            await tx.insertAllocation({
              paymentId: pay.id,
              invoiceId: alloc.invoiceId,
              expenseId: alloc.expenseId,
              journalId,
              undoOfId: null,
              amount: formatMoney(alloc.amount),
            });
          }
          return pay.id;
        },
      });
      return { payment: await fetchPaymentDto(tx, tenantId, posted.subjectId), replayed: false };
    },
  );
}

export async function allocatePayment(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  paymentId: string,
  clientKey: string,
  input: { bookDate: string; allocations: AllocationTargetInput[] },
): Promise<{ journal: JournalDto; payment: PaymentDto; replayed: boolean }> {
  if (input.allocations.length === 0) throw new ApplicationError(400);
  const fingerprint = deepCanonicalFingerprint({
    action: 'payments.allocate',
    paymentId,
    bookDate: input.bookDate,
    allocations: input.allocations.map((a) => ({
      invoiceId: a.invoiceId ?? null,
      expenseId: a.expenseId ?? null,
      amount: formatMoney(parseMoney(a.amount)),
    })),
  });

  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['payments.allocate'],
    { lock: true, retry: true, resource: 'PAYMENT', resourceId: paymentId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, ['payments.allocate'], 'PAYMENT', paymentId);
      const existing = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        'payments.allocate',
        clientKey,
        fingerprint,
      );
      if (existing) {
        return {
          journal: await fetchJournalDto(tx, tenantId, existing.resourceId),
          payment: await fetchPaymentDto(tx, tenantId, paymentId),
          replayed: true,
        };
      }

      // Lock payment (#7b) BEFORE target invoices/expenses (#8/#9) to match kf_check_allocation().
      const [pay] = await tx.lockPayments([paymentId]);
      if (!pay) throw new ApplicationError(404);
      const parsedAllocs = validateAndParseAllocations(pay.direction, input.allocations);
      const applySum = await lockAndValidateTargets(
        tx,
        tenantId,
        pay.party_id,
        input.bookDate,
        parsedAllocs,
      );
      const payRev = await tx.journal.findFirst({
        where: { tenantId, reverseOfId: pay.journal_id },
        select: { id: true },
      });
      if (payRev) throw new ApplicationError(409);
      if (input.bookDate < formatIsoDate(pay.book_date)) throw new ApplicationError(400);

      const usedPay = await activeAllocatedFor(tx, tenantId, { paymentId: pay.id });
      const available = subMoney(dbToMoney(pay.amount), usedPay);
      if (applySum > available) throw new ApplicationError(409);

      const controls = await resolveControlAccounts(tx, tenantId);
      // Zero-cash reclassification journal (D-033 Topic 8).
      const lines: PostingLineInput[] =
        pay.direction === 'IN'
          ? [
              {
                accountId: controls.customerAdvanceId,
                partyId: pay.party_id,
                side: 'DEBIT',
                amount: applySum,
              },
              {
                accountId: controls.receivableId,
                partyId: pay.party_id,
                side: 'CREDIT',
                amount: applySum,
              },
            ]
          : [
              {
                accountId: controls.payableId,
                partyId: pay.party_id,
                side: 'DEBIT',
                amount: applySum,
              },
              {
                accountId: controls.supplierAdvanceId,
                partyId: pay.party_id,
                side: 'CREDIT',
                amount: applySum,
              },
            ];

      const posted = await postAtomicJournal(tx, {
        tenantId,
        actorId: ctx.membershipId,
        requestId,
        action: 'payments.allocate',
        clientKey,
        fingerprint,
        bookDate: input.bookDate,
        description: pay.direction === 'IN' ? 'Apply Customer Advance' : 'Apply Supplier Advance',
        lines,
        auditAction: 'PAYMENT_ALLOCATED',
        auditResource: 'JOURNAL',
        outboxEventType: 'PaymentAllocated',
        attachSources: async (journalId) => {
          for (const alloc of parsedAllocs) {
            await tx.insertAllocation({
              paymentId: pay.id,
              invoiceId: alloc.invoiceId,
              expenseId: alloc.expenseId,
              journalId,
              undoOfId: null,
              amount: formatMoney(alloc.amount),
            });
          }
          return journalId;
        },
      });
      return {
        journal: await fetchJournalDto(tx, tenantId, posted.journalId),
        payment: await fetchPaymentDto(tx, tenantId, paymentId),
        replayed: false,
      };
    },
  );
}

export async function listPayments(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  query: {
    page: number;
    limit: number;
    partyId?: string | undefined;
    direction?: PaymentDirection | undefined;
    from?: string | undefined;
    to?: string | undefined;
    sortOrder: 'asc' | 'desc';
  },
): Promise<{ items: PaymentDto[]; total: number }> {
  enforceOffsetBudget(query.page, query.limit);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['payments.read'],
    { resource: 'PAYMENT', resourceId: tenantId },
    async (tx) => {
      const where = {
        tenantId,
        ...(query.partyId ? { partyId: query.partyId } : {}),
        ...(query.direction ? { direction: query.direction } : {}),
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
        tx.payment.count({ where }),
        tx.payment.findMany({
          where,
          orderBy: [{ bookDate: query.sortOrder }, { id: query.sortOrder }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
          select: { id: true },
        }),
      ]);
      const items: PaymentDto[] = [];
      for (const r of rows) items.push(await fetchPaymentDto(tx, tenantId, r.id));
      return { total, items };
    },
  );
}

export async function getPayment(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  paymentId: string,
): Promise<PaymentDto> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['payments.read'],
    { resource: 'PAYMENT', resourceId: paymentId },
    (tx) => fetchPaymentDto(tx, tenantId, paymentId),
  );
}

export async function reversePayment(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  paymentId: string,
  clientKey: string,
  input: { bookDate: string; reason: string },
): Promise<{ journal: JournalDto; replayed: boolean }> {
  const reason = input.reason.trim();
  const fingerprint = deepCanonicalFingerprint({
    action: 'payments.reverse',
    paymentId,
    bookDate: input.bookDate,
    reason,
  });
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['payments.reverse'],
    { lock: true, retry: true, resource: 'PAYMENT', resourceId: paymentId },
    async (tx, ctx) => {
      const actorAuth = await lockAndVerifyActor(
        tx,
        tenantId,
        ctx,
        ['payments.reverse'],
        'PAYMENT',
        paymentId,
      );
      const [pay] = await tx.lockPayments([paymentId]);
      if (!pay) throw new ApplicationError(404);
      return reverseJournalInTx(tx, {
        tenantId,
        actorId: ctx.membershipId,
        actorPermissions: actorAuth.permissions,
        requestId,
        action: 'payments.reverse',
        clientKey,
        fingerprint,
        targetJournalId: pay.journal_id,
        bookDate: input.bookDate,
        reason,
        auditAction: 'PAYMENT_REVERSED',
        auditResource: 'PAYMENT',
        outboxEventType: 'PaymentReversed',
        forcedPermission: 'payments.reverse',
      });
    },
  );
}
