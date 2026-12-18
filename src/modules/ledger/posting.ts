// D-034 shared atomic double-entry posting engine & full linked reversal engine.
import type { TenantTransaction } from '../../infrastructure/database/database.ts';
import { ApplicationError } from '../../shared/problems.ts';
import { lookupOperationIntent } from '../accounting/intent.ts';
import {
  addMoney,
  dbToMoney,
  formatIsoDate,
  formatMoney,
  ZERO_MONEY,
  type Money,
} from '../accounting/money.ts';
import type { TenantPermissionCode } from '../permissions/catalog.ts';
import { auditSuccess, DeniedActionError } from '../tenants/context.ts';

export interface PostingLineInput {
  readonly accountId: string;
  readonly partyId?: string | null | undefined;
  readonly side: 'DEBIT' | 'CREDIT';
  readonly amount: Money;
}

export interface JournalLineDto {
  id: string;
  lineNo: number;
  accountId: string;
  accountCode: string;
  accountName: string;
  partyId: string | null;
  side: 'DEBIT' | 'CREDIT';
  amount: string;
}

export interface JournalDto {
  id: string;
  bookDate: string;
  currency: 'PKR';
  description: string;
  status: 'POSTED';
  reverseOfId: string | null;
  reason: string | null;
  reversedById: string | null;
  createdAt: string;
  sourceType: 'INVOICE' | 'PAYMENT' | 'EXPENSE' | 'ALLOCATION' | 'REVERSAL' | 'LEDGER';
  sourceId: string | null;
  totalDebit: string;
  totalCredit: string;
  lines: JournalLineDto[];
}

export function assertBalancedLines(lines: readonly PostingLineInput[]): Money {
  if (lines.length < 2) throw new ApplicationError(400);
  let dr = ZERO_MONEY;
  let cr = ZERO_MONEY;
  for (const line of lines) {
    if (line.amount <= ZERO_MONEY) throw new ApplicationError(400);
    if (line.side === 'DEBIT') dr = addMoney(dr, line.amount);
    else cr = addMoney(cr, line.amount);
  }
  if (dr !== cr || dr <= ZERO_MONEY) throw new ApplicationError(400);
  return dr;
}

export async function postAtomicJournal(
  tx: TenantTransaction,
  params: {
    tenantId: string;
    actorId: string;
    requestId: string;
    action: string;
    clientKey: string;
    fingerprint: string;
    bookDate: string;
    description: string;
    lines: readonly PostingLineInput[];
    reverseOfId?: string | null | undefined;
    reason?: string | null | undefined;
    auditAction: string;
    auditResource: string;
    outboxEventType: string;
    // Invoked while the journal is still DRAFT so bind_* triggers accept source/allocation links.
    attachSources?:
      ((journalId: string, intentId: string, now: Date) => Promise<string>) | undefined;
  },
): Promise<{ journalId: string; intentId: string; subjectId: string; now: Date }> {
  assertBalancedLines(params.lines);
  const now = await tx.now();
  const intent = await tx.insertOperationIntent({
    actorId: params.actorId,
    action: params.action,
    clientKey: params.clientKey,
    fingerprint: params.fingerprint,
    completedAt: now,
  });
  const journal = await tx.insertJournal({
    intentId: intent.id,
    bookDate: params.bookDate,
    description: params.description.trim(),
    reverseOfId: params.reverseOfId ?? null,
    reason: params.reason ? params.reason.trim() : null,
  });
  for (let i = 0; i < params.lines.length; i++) {
    const line = params.lines[i];
    if (!line) continue;
    await tx.insertJournalLine({
      journalId: journal.id,
      lineNo: i + 1,
      accountId: line.accountId,
      partyId: line.partyId ?? null,
      side: line.side,
      amount: formatMoney(line.amount),
    });
  }
  const subjectId = params.attachSources
    ? await params.attachSources(journal.id, intent.id, now)
    : journal.id;
  await tx.markJournalPosted(journal.id);
  await auditSuccess(
    tx,
    params.tenantId,
    params.actorId,
    params.requestId,
    params.auditAction,
    params.auditResource,
    subjectId,
    intent.id,
  );
  await tx.insertOutboxEvent({
    intentId: intent.id,
    eventType: params.outboxEventType,
    subjectId,
  });
  return { journalId: journal.id, intentId: intent.id, subjectId, now };
}

export async function fetchJournalDto(
  tx: TenantTransaction,
  tenantId: string,
  journalId: string,
): Promise<JournalDto> {
  const row = await tx.journal.findUnique({
    where: { tenantId_id: { tenantId, id: journalId } },
    select: {
      id: true,
      bookDate: true,
      description: true,
      status: true,
      reverseOfId: true,
      reason: true,
      createdAt: true,
      journalAsReverseOf: { select: { id: true } },
      invoiceAsJournal: { select: { id: true } },
      paymentAsJournal: { select: { id: true } },
      expenseAsJournal: { select: { id: true } },
      allocationAsJournal: { select: { id: true }, take: 1 },
      journalLineAsJournal: {
        orderBy: [{ lineNo: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          lineNo: true,
          accountId: true,
          partyId: true,
          side: true,
          amount: true,
          account: { select: { code: true, name: true } },
        },
      },
    },
  });
  if (!row || row.status !== 'POSTED') throw new ApplicationError(404);
  let dr = ZERO_MONEY;
  let cr = ZERO_MONEY;
  const lines: JournalLineDto[] = row.journalLineAsJournal.map((l) => {
    const amt = dbToMoney(l.amount);
    if (l.side === 'DEBIT') dr = addMoney(dr, amt);
    else cr = addMoney(cr, amt);
    return {
      id: l.id,
      lineNo: l.lineNo,
      accountId: l.accountId,
      accountCode: l.account.code,
      accountName: l.account.name,
      partyId: l.partyId,
      side: l.side,
      amount: formatMoney(amt),
    };
  });
  let sourceType: JournalDto['sourceType'] = 'LEDGER';
  let sourceId: string | null = null;
  if (row.reverseOfId) {
    sourceType = 'REVERSAL';
    sourceId = row.reverseOfId;
  } else if (row.invoiceAsJournal) {
    sourceType = 'INVOICE';
    sourceId = row.invoiceAsJournal.id;
  } else if (row.paymentAsJournal) {
    sourceType = 'PAYMENT';
    sourceId = row.paymentAsJournal.id;
  } else if (row.expenseAsJournal) {
    sourceType = 'EXPENSE';
    sourceId = row.expenseAsJournal.id;
  } else if (row.allocationAsJournal.length > 0) {
    sourceType = 'ALLOCATION';
    sourceId = row.allocationAsJournal[0]?.id ?? null;
  }
  return {
    id: row.id,
    bookDate: formatIsoDate(row.bookDate),
    currency: 'PKR',
    description: row.description,
    status: 'POSTED',
    reverseOfId: row.reverseOfId,
    reason: row.reason,
    reversedById: row.journalAsReverseOf?.id ?? null,
    createdAt: row.createdAt.toISOString(),
    sourceType,
    sourceId,
    totalDebit: formatMoney(dr),
    totalCredit: formatMoney(cr),
    lines,
  };
}

export async function reverseJournalInTx(
  tx: TenantTransaction,
  params: {
    tenantId: string;
    actorId: string;
    actorPermissions: ReadonlySet<string>;
    requestId: string;
    action: string;
    clientKey: string;
    fingerprint: string;
    targetJournalId: string;
    bookDate: string;
    reason: string;
    auditAction: string;
    auditResource: string;
    outboxEventType: string;
    forcedPermission?: TenantPermissionCode | undefined;
  },
): Promise<{ journal: JournalDto; replayed: boolean }> {
  const existingIntent = await lookupOperationIntent(
    tx,
    params.tenantId,
    params.actorId,
    params.action,
    params.clientKey,
    params.fingerprint,
  );
  if (existingIntent) {
    return {
      journal: await fetchJournalDto(tx, params.tenantId, existingIntent.resourceId),
      replayed: true,
    };
  }

  const [original] = await tx.lockJournals([params.targetJournalId]);
  if (!original || original.status !== 'POSTED') throw new ApplicationError(404);
  if (original.reverse_of_id !== null) throw new ApplicationError(409);

  // Determine source linkage and dynamic source.reverse permission.
  const [inv, pay, exp, inlineAllocs] = await Promise.all([
    tx.invoice.findFirst({
      where: { tenantId: params.tenantId, journalId: original.id },
      select: { id: true },
    }),
    tx.payment.findFirst({
      where: { tenantId: params.tenantId, journalId: original.id },
      select: { id: true },
    }),
    tx.expense.findFirst({
      where: { tenantId: params.tenantId, journalId: original.id },
      select: { id: true },
    }),
    tx.allocation.findMany({
      where: { tenantId: params.tenantId, journalId: original.id, undoOfId: null },
      select: { id: true, paymentId: true, invoiceId: true, expenseId: true, amount: true },
      orderBy: [{ id: 'asc' }],
    }),
  ]);

  const requiredPerm: TenantPermissionCode =
    params.forcedPermission ??
    (inv
      ? 'invoices.reverse'
      : pay || inlineAllocs.length > 0
        ? 'payments.reverse'
        : 'ledger.reverse');
  if (!params.actorPermissions.has(requiredPerm)) {
    throw new DeniedActionError(403, {
      membershipId: params.actorId,
      action: 'AUTHORIZATION_DENIED',
      resource: params.auditResource,
      resourceId: original.id,
    });
  }

  const alreadyReversed = await tx.journal.findFirst({
    where: { tenantId: params.tenantId, reverseOfId: original.id },
    select: { id: true },
  });
  if (alreadyReversed) throw new ApplicationError(409);

  const origDate = formatIsoDate(original.book_date);
  if (params.bookDate < origDate) throw new ApplicationError(400);

  // Reversal cannot precede any external allocation or allocation-undo journal touching this
  // source (prevents an historical as-of window where an allocation appears against an already-
  // reversed invoice, expense, or payment).
  if (inv || exp || pay) {
    const latestExt = await tx.allocation.findFirst({
      where: {
        tenantId: params.tenantId,
        journalId: { not: original.id },
        OR: [
          ...(inv ? [{ invoiceId: inv.id }] : []),
          ...(exp ? [{ expenseId: exp.id }] : []),
          ...(pay ? [{ paymentId: pay.id }] : []),
        ],
      },
      orderBy: [{ journal: { bookDate: 'desc' } }],
      select: { journal: { select: { bookDate: true } } },
    });
    if (latestExt && params.bookDate < formatIsoDate(latestExt.journal.bookDate)) {
      throw new ApplicationError(400);
    }
  }

  // Find all un-released allocations touching this journal or its linked source.
  const allRelated = await tx.allocation.findMany({
    where: {
      tenantId: params.tenantId,
      undoOfId: null,
      allocationAsUndoOf: null,
      OR: [
        { journalId: original.id },
        ...(inv ? [{ invoiceId: inv.id }] : []),
        ...(exp ? [{ expenseId: exp.id }] : []),
        ...(pay ? [{ paymentId: pay.id }] : []),
      ],
    },
    select: {
      id: true,
      journalId: true,
      paymentId: true,
      invoiceId: true,
      expenseId: true,
      amount: true,
    },
    orderBy: [{ id: 'asc' }],
  });

  // Per kf_check_allocation:154, only allocations created ON original.id can be released by
  // this reversal journal. Any active allocation on another journal (e.g. a payment against an
  // invoice/expense, or a later API-058 allocation using a payment's advance) must be reversed first.
  const externalActive = allRelated.filter((a) => a.journalId !== original.id);
  if (externalActive.length > 0) throw new ApplicationError(409);
  const toRelease = allRelated.filter((a) => a.journalId === original.id);

  // Load original lines and build exact opposite sides.
  const origLines = await tx.journalLine.findMany({
    where: { tenantId: params.tenantId, journalId: original.id },
    orderBy: [{ lineNo: 'asc' }, { id: 'asc' }],
    select: { accountId: true, partyId: true, side: true, amount: true },
  });
  if (origLines.length < 2) throw new ApplicationError(409);

  const oppositeLines: PostingLineInput[] = origLines.map((l) => ({
    accountId: l.accountId,
    partyId: l.partyId,
    side: l.side === 'DEBIT' ? 'CREDIT' : 'DEBIT',
    amount: dbToMoney(l.amount),
  }));

  const posted = await postAtomicJournal(tx, {
    tenantId: params.tenantId,
    actorId: params.actorId,
    requestId: params.requestId,
    action: params.action,
    clientKey: params.clientKey,
    fingerprint: params.fingerprint,
    bookDate: params.bookDate,
    description: `Reversal: ${original.description}`,
    lines: oppositeLines,
    reverseOfId: original.id,
    reason: params.reason,
    auditAction: params.auditAction,
    auditResource: params.auditResource,
    outboxEventType: params.outboxEventType,
    attachSources: async (reversalJournalId) => {
      for (const alloc of toRelease) {
        await tx.insertAllocation({
          paymentId: alloc.paymentId,
          invoiceId: alloc.invoiceId,
          expenseId: alloc.expenseId,
          journalId: reversalJournalId,
          undoOfId: alloc.id,
          amount: formatMoney(dbToMoney(alloc.amount)),
        });
      }
      return reversalJournalId;
    },
  });

  return {
    journal: await fetchJournalDto(tx, params.tenantId, posted.journalId),
    replayed: false,
  };
}
