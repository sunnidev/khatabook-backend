// Ledger & Digital Khata service (API-040, API-041).
import type { Database } from '../../infrastructure/database/database.ts';
import { ApplicationError } from '../../shared/problems.ts';
import { lookupOperationIntent } from '../accounting/intent.ts';
import {
  dbToMoney,
  deepCanonicalFingerprint,
  formatIsoDate,
  formatMoney,
  parseMoney,
  type Money,
} from '../accounting/money.ts';
import {
  resolveControlAccounts,
  SYSTEM_ACCOUNT_CODES,
  type ControlKind,
} from '../accounts/service.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import {
  DeniedActionError,
  enforceOffsetBudget,
  inAuthorizedTenant,
  lockAndVerifyActor,
} from '../tenants/context.ts';
import {
  fetchJournalDto,
  postAtomicJournal,
  type JournalDto,
  type PostingLineInput,
} from './posting.ts';

export type LedgerEntryInput =
  | {
      kind: 'OPENING';
      bookDate: string;
      description: string;
      partyId?: string | undefined;
      accountId?: string | undefined;
      side: 'DEBIT' | 'CREDIT';
      amount: string;
    }
  | {
      kind: 'KHATA';
      bookDate: string;
      description: string;
      partyId: string;
      counterAccountId: string;
      side: 'DEBIT' | 'CREDIT'; // side applied to the party's AR/AP account
      amount: string;
    }
  | {
      kind: 'MANUAL';
      bookDate: string;
      description: string;
      lines: {
        accountId: string;
        partyId?: string | null | undefined;
        side: 'DEBIT' | 'CREDIT';
        amount: string;
      }[];
    };

export interface LedgerLineItemDto {
  id: string;
  journalId: string;
  bookDate: string;
  lineNo: number;
  description: string;
  accountId: string;
  accountCode: string;
  accountName: string;
  partyId: string | null;
  side: 'DEBIT' | 'CREDIT';
  amount: string;
  createdAt: string;
  isReversal: boolean;
}

const RESTRICTED_MANUAL_CONTROLS = new Set<ControlKind>([
  'RECEIVABLE',
  'PAYABLE',
  'CUSTOMER_ADVANCE',
  'SUPPLIER_ADVANCE',
  'OPENING',
]);

function normalizeLedgerFingerprint(input: LedgerEntryInput): string {
  if (input.kind === 'OPENING') {
    return deepCanonicalFingerprint({
      kind: 'OPENING',
      bookDate: input.bookDate,
      description: input.description.trim(),
      partyId: input.partyId ?? null,
      accountId: input.accountId ?? null,
      side: input.side,
      amount: formatMoney(parseMoney(input.amount)),
    });
  }
  if (input.kind === 'KHATA') {
    return deepCanonicalFingerprint({
      kind: 'KHATA',
      bookDate: input.bookDate,
      description: input.description.trim(),
      partyId: input.partyId,
      counterAccountId: input.counterAccountId,
      side: input.side,
      amount: formatMoney(parseMoney(input.amount)),
    });
  }
  return deepCanonicalFingerprint({
    kind: 'MANUAL',
    bookDate: input.bookDate,
    description: input.description.trim(),
    lines: input.lines.map((l) => ({
      accountId: l.accountId,
      partyId: l.partyId ?? null,
      side: l.side,
      amount: formatMoney(parseMoney(l.amount)),
    })),
  });
}

export async function postLedgerEntry(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  clientKey: string,
  input: LedgerEntryInput,
): Promise<{ journal: JournalDto; replayed: boolean }> {
  const fingerprint = normalizeLedgerFingerprint(input);

  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['ledger.post'],
    { lock: true, retry: true, resource: 'JOURNAL', resourceId: tenantId },
    async (tx, ctx) => {
      const actorAuth = await lockAndVerifyActor(
        tx,
        tenantId,
        ctx,
        ['ledger.post'],
        'JOURNAL',
        tenantId,
      );
      const existing = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        'ledger.post',
        clientKey,
        fingerprint,
      );
      if (existing) {
        return {
          journal: await fetchJournalDto(tx, tenantId, existing.resourceId),
          replayed: true,
        };
      }

      const controls = await resolveControlAccounts(tx, tenantId);
      const lines: PostingLineInput[] = [];
      let auditAction = 'JOURNAL_POSTED';

      if (input.kind === 'OPENING') {
        auditAction = 'OPENING_BALANCE_POSTED';
        const amount: Money = parseMoney(input.amount);
        if (input.partyId && input.accountId) throw new ApplicationError(400);
        if (!input.partyId && !input.accountId) throw new ApplicationError(400);
        const oppSide = input.side === 'DEBIT' ? 'CREDIT' : 'DEBIT';
        if (input.partyId) {
          const [party] = await tx.lockParties([input.partyId]);
          if (!party) throw new ApplicationError(404);
          if (party.archived_at !== null) throw new ApplicationError(409);
          // Customer DEBIT -> AR, CREDIT -> Customer Advance; Supplier CREDIT -> AP, DEBIT -> Supplier Advance
          const targetAccountId =
            party.kind === 'CUSTOMER'
              ? input.side === 'DEBIT'
                ? controls.receivableId
                : controls.customerAdvanceId
              : input.side === 'CREDIT'
                ? controls.payableId
                : controls.supplierAdvanceId;
          lines.push({
            accountId: targetAccountId,
            partyId: party.id,
            side: input.side,
            amount,
          });
        } else if (input.accountId) {
          const [acct] = await tx.lockAccounts([input.accountId]);
          if (!acct) throw new ApplicationError(404);
          if (acct.archived_at !== null) throw new ApplicationError(409);
          if (RESTRICTED_MANUAL_CONTROLS.has(acct.control)) throw new ApplicationError(400);
          lines.push({ accountId: acct.id, partyId: null, side: input.side, amount });
        }
        lines.push({
          accountId: controls.openingEquityId,
          partyId: null,
          side: oppSide,
          amount,
        });
      } else if (input.kind === 'KHATA') {
        auditAction = 'KHATA_ENTRY_POSTED';
        const amount: Money = parseMoney(input.amount);
        const [party] = await tx.lockParties([input.partyId]);
        if (!party) throw new ApplicationError(404);
        if (party.archived_at !== null) throw new ApplicationError(409);
        const [counter] = await tx.lockAccounts([input.counterAccountId]);
        if (!counter) throw new ApplicationError(404);
        if (counter.archived_at !== null) throw new ApplicationError(409);
        // Protect control accounts & prevent bypassing payments.record on cash/bank.
        if (
          RESTRICTED_MANUAL_CONTROLS.has(counter.control) ||
          counter.code === SYSTEM_ACCOUNT_CODES.TAX_PAYABLE
        ) {
          throw new ApplicationError(400);
        }
        if (
          (counter.control === 'CASH' || counter.control === 'BANK') &&
          !actorAuth.permissions.has('payments.record')
        ) {
          throw new DeniedActionError(403, {
            membershipId: ctx.membershipId,
            action: 'AUTHORIZATION_DENIED',
            resource: 'JOURNAL',
            resourceId: tenantId,
          });
        }
        const partyAccountId =
          party.kind === 'CUSTOMER' ? controls.receivableId : controls.payableId;
        const oppSide = input.side === 'DEBIT' ? 'CREDIT' : 'DEBIT';
        lines.push({ accountId: partyAccountId, partyId: party.id, side: input.side, amount });
        lines.push({ accountId: counter.id, partyId: null, side: oppSide, amount });
      } else {
        // MANUAL journal: cannot touch control accounts or Sales Tax Payable (prevents subledger bypass).
        // Lock parties (#5) before accounts (#6) to preserve deterministic lock order.
        const partyIds = input.lines.map((l) => l.partyId).filter((id): id is string => !!id);
        const lockedParties = partyIds.length ? await tx.lockParties(partyIds) : [];
        const partyMap = new Map(lockedParties.map((p) => [p.id, p]));
        for (const pid of partyIds) {
          const party = partyMap.get(pid);
          if (!party) throw new ApplicationError(404);
          if (party.archived_at !== null) throw new ApplicationError(409);
        }
        const accountIds = input.lines.map((l) => l.accountId);
        const locked = await tx.lockAccounts(accountIds);
        const acctMap = new Map(locked.map((a) => [a.id, a]));
        for (const l of input.lines) {
          const acct = acctMap.get(l.accountId);
          if (!acct) throw new ApplicationError(404);
          if (acct.archived_at !== null) throw new ApplicationError(409);
          if (
            RESTRICTED_MANUAL_CONTROLS.has(acct.control) ||
            acct.code === SYSTEM_ACCOUNT_CODES.TAX_PAYABLE
          ) {
            throw new ApplicationError(403);
          }
          if (
            (acct.control === 'CASH' || acct.control === 'BANK') &&
            !actorAuth.permissions.has('payments.record')
          ) {
            throw new DeniedActionError(403, {
              membershipId: ctx.membershipId,
              action: 'AUTHORIZATION_DENIED',
              resource: 'JOURNAL',
              resourceId: tenantId,
            });
          }
          lines.push({
            accountId: acct.id,
            partyId: l.partyId ?? null,
            side: l.side,
            amount: parseMoney(l.amount),
          });
        }
      }

      const posted = await postAtomicJournal(tx, {
        tenantId,
        actorId: ctx.membershipId,
        requestId,
        action: 'ledger.post',
        clientKey,
        fingerprint,
        bookDate: input.bookDate,
        description: input.description,
        lines,
        auditAction,
        auditResource: 'JOURNAL',
        outboxEventType: 'JournalPosted',
      });
      return { journal: await fetchJournalDto(tx, tenantId, posted.journalId), replayed: false };
    },
  );
}

export async function listLedger(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  query: {
    page: number;
    limit: number;
    accountId?: string | undefined;
    partyId?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    sortOrder: 'asc' | 'desc';
  },
): Promise<{ items: LedgerLineItemDto[]; total: number }> {
  enforceOffsetBudget(query.page, query.limit);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['ledger.read'],
    { resource: 'LEDGER', resourceId: tenantId },
    async (tx) => {
      const dateFilter =
        query.from || query.to
          ? {
              ...(query.from ? { gte: new Date(`${query.from}T00:00:00.000Z`) } : {}),
              ...(query.to ? { lte: new Date(`${query.to}T00:00:00.000Z`) } : {}),
            }
          : undefined;
      const where = {
        tenantId,
        ...(query.accountId ? { accountId: query.accountId } : {}),
        ...(query.partyId ? { partyId: query.partyId } : {}),
        journal: {
          status: 'POSTED' as const,
          ...(dateFilter ? { bookDate: dateFilter } : {}),
        },
      };
      const [total, rows] = await Promise.all([
        tx.journalLine.count({ where }),
        tx.journalLine.findMany({
          where,
          orderBy: [
            { journal: { bookDate: query.sortOrder } },
            { journal: { createdAt: query.sortOrder } },
            { journalId: query.sortOrder },
            { lineNo: 'asc' },
          ],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
          select: {
            id: true,
            journalId: true,
            lineNo: true,
            accountId: true,
            partyId: true,
            side: true,
            amount: true,
            account: { select: { code: true, name: true } },
            journal: {
              select: { bookDate: true, description: true, createdAt: true, reverseOfId: true },
            },
          },
        }),
      ]);
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          journalId: r.journalId,
          bookDate: formatIsoDate(r.journal.bookDate),
          lineNo: r.lineNo,
          description: r.journal.description,
          accountId: r.accountId,
          accountCode: r.account.code,
          accountName: r.account.name,
          partyId: r.partyId,
          side: r.side,
          amount: formatMoney(dbToMoney(r.amount)),
          createdAt: r.journal.createdAt.toISOString(),
          isReversal: r.journal.reverseOfId !== null,
        })),
      };
    },
  );
}
