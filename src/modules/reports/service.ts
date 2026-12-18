// Party statements (API-032, API-038) & basic financial reports (API-068).
import type { Database, TenantTransaction } from '../../infrastructure/database/database.ts';
import { ApplicationError } from '../../shared/problems.ts';
import {
  addMoney,
  dbToMoney,
  formatIsoDate,
  formatMoney,
  negMoney,
  subMoney,
  todayInTimezone,
  ZERO_MONEY,
  type Money,
} from '../accounting/money.ts';
import type { AccountKind, ControlKind } from '../accounts/service.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import type { PartyKind } from '../parties/service.ts';
import { inAuthorizedTenant } from '../tenants/context.ts';

export const REPORT_KINDS = [
  'trial-balance',
  'income-expense',
  'cash-flow',
  'receivables',
  'payables',
  'invoices',
  'payments',
  'general-ledger',
] as const;

export type ReportKind = (typeof REPORT_KINDS)[number];

export interface StatementLineDto {
  journalId: string;
  bookDate: string;
  description: string;
  accountCode: string;
  control: ControlKind;
  side: 'DEBIT' | 'CREDIT';
  debit: string;
  credit: string;
  runningBalance: string;
  runningAdvance: string;
  isReversal: boolean;
}

export interface PartyStatementDto {
  party: {
    id: string;
    kind: PartyKind;
    code: string;
    name: string;
    archivedAt: string | null;
  };
  currency: 'PKR';
  from: string;
  to: string;
  openingBalance: string;
  openingAdvance: string;
  closingBalance: string;
  closingAdvance: string;
  closingNetPosition: string;
  lines: StatementLineDto[];
}

export async function getPartyStatement(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  kind: PartyKind,
  partyId: string,
  query: { from?: string | undefined; to?: string | undefined },
): Promise<PartyStatementDto> {
  const perm = kind === 'CUSTOMER' ? 'customers.read' : 'suppliers.read';
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    [perm, 'ledger.read'],
    { resource: kind, resourceId: partyId },
    async (tx) => {
      const settings = await tx.tenantSettings.findUnique({
        where: { tenantId },
        select: { timezone: true },
      });
      if (!settings) throw new ApplicationError(404);
      const today = todayInTimezone(settings.timezone, await tx.now());
      const from = query.from ?? '1970-01-01';
      const to = query.to ?? today;
      if (from > to) throw new ApplicationError(400);

      const party = await tx.party.findUnique({
        where: { tenantId_id: { tenantId, id: partyId } },
        select: { id: true, kind: true, code: true, name: true, archivedAt: true },
      });
      if (!party || party.kind !== kind) throw new ApplicationError(404);

      const mainControl: ControlKind = kind === 'CUSTOMER' ? 'RECEIVABLE' : 'PAYABLE';
      const advControl: ControlKind = kind === 'CUSTOMER' ? 'CUSTOMER_ADVANCE' : 'SUPPLIER_ADVANCE';

      const rows = await tx.journalLine.findMany({
        where: {
          tenantId,
          partyId,
          account: { control: { in: [mainControl, advControl] } },
          journal: { status: 'POSTED', bookDate: { lte: new Date(`${to}T00:00:00.000Z`) } },
        },
        orderBy: [
          { journal: { bookDate: 'asc' } },
          { journal: { createdAt: 'asc' } },
          { journalId: 'asc' },
          { lineNo: 'asc' },
        ],
        select: {
          journalId: true,
          side: true,
          amount: true,
          account: { select: { code: true, control: true } },
          journal: { select: { bookDate: true, description: true, reverseOfId: true } },
        },
      });

      let openingBal = ZERO_MONEY;
      let openingAdv = ZERO_MONEY;
      let runBal = ZERO_MONEY;
      let runAdv = ZERO_MONEY;
      const lines: StatementLineDto[] = [];

      const applyDelta = (
        control: ControlKind,
        side: 'DEBIT' | 'CREDIT',
        amt: Money,
        bal: Money,
        adv: Money,
      ): [Money, Money] => {
        const dr = side === 'DEBIT';
        if (control === mainControl) {
          // AR is debit-normal; AP is credit-normal.
          const delta = kind === 'CUSTOMER' ? (dr ? amt : negMoney(amt)) : dr ? negMoney(amt) : amt;
          return [addMoney(bal, delta), adv];
        }
        // Customer advance is credit-normal; Supplier advance is debit-normal.
        const delta = kind === 'CUSTOMER' ? (dr ? negMoney(amt) : amt) : dr ? amt : negMoney(amt);
        return [bal, addMoney(adv, delta)];
      };

      for (const r of rows) {
        const d = formatIsoDate(r.journal.bookDate);
        const amt = dbToMoney(r.amount);
        if (d < from) {
          [openingBal, openingAdv] = applyDelta(
            r.account.control,
            r.side,
            amt,
            openingBal,
            openingAdv,
          );
          runBal = openingBal;
          runAdv = openingAdv;
        } else {
          [runBal, runAdv] = applyDelta(r.account.control, r.side, amt, runBal, runAdv);
          lines.push({
            journalId: r.journalId,
            bookDate: d,
            description: r.journal.description,
            accountCode: r.account.code,
            control: r.account.control,
            side: r.side,
            debit: r.side === 'DEBIT' ? formatMoney(amt) : '0.00',
            credit: r.side === 'CREDIT' ? formatMoney(amt) : '0.00',
            runningBalance: formatMoney(runBal),
            runningAdvance: formatMoney(runAdv),
            isReversal: r.journal.reverseOfId !== null,
          });
        }
      }

      return {
        party: {
          id: party.id,
          kind: party.kind,
          code: party.code,
          name: party.name,
          archivedAt: party.archivedAt ? party.archivedAt.toISOString() : null,
        },
        currency: 'PKR',
        from,
        to,
        openingBalance: formatMoney(openingBal),
        openingAdvance: formatMoney(openingAdv),
        closingBalance: formatMoney(runBal),
        closingAdvance: formatMoney(runAdv),
        closingNetPosition: formatMoney(subMoney(runBal, runAdv)),
        lines,
      };
    },
  );
}

export interface TrialBalanceRow {
  accountId: string;
  code: string;
  name: string;
  kind: AccountKind;
  control: ControlKind;
  debit: string;
  credit: string;
}

export interface PartyPositionRow {
  partyId: string;
  code: string;
  name: string;
  balance: string;
  advance: string;
  netPosition: string;
}

export interface ReportResultDto {
  kind: ReportKind;
  currency: 'PKR';
  from: string | null;
  to: string;
  asOf: string;
  summary: Record<string, string | number | boolean | null>;
  rows: Record<string, string | number | boolean | null>[];
}

export async function computePartyPositions(
  tx: TenantTransaction,
  tenantId: string,
  partyKind: PartyKind,
  asOfDate: string,
): Promise<{
  rows: PartyPositionRow[];
  totalBalance: Money;
  totalAdvance: Money;
  totalNet: Money;
}> {
  const mainControl: ControlKind = partyKind === 'CUSTOMER' ? 'RECEIVABLE' : 'PAYABLE';
  const advControl: ControlKind =
    partyKind === 'CUSTOMER' ? 'CUSTOMER_ADVANCE' : 'SUPPLIER_ADVANCE';
  const lines = await tx.journalLine.findMany({
    where: {
      tenantId,
      partyId: { not: null },
      account: { control: { in: [mainControl, advControl] } },
      journal: { status: 'POSTED', bookDate: { lte: new Date(`${asOfDate}T00:00:00.000Z`) } },
    },
    select: {
      partyId: true,
      side: true,
      amount: true,
      account: { select: { control: true } },
      party: { select: { code: true, name: true, kind: true } },
    },
  });
  const map = new Map<string, { code: string; name: string; bal: Money; adv: Money }>();
  for (const l of lines) {
    if (!l.partyId || !l.party || l.party.kind !== partyKind) continue;
    const entry = map.get(l.partyId) ?? {
      code: l.party.code,
      name: l.party.name,
      bal: ZERO_MONEY,
      adv: ZERO_MONEY,
    };
    const amt = dbToMoney(l.amount);
    const dr = l.side === 'DEBIT';
    if (l.account.control === mainControl) {
      entry.bal = addMoney(
        entry.bal,
        partyKind === 'CUSTOMER' ? (dr ? amt : negMoney(amt)) : dr ? negMoney(amt) : amt,
      );
    } else {
      entry.adv = addMoney(
        entry.adv,
        partyKind === 'CUSTOMER' ? (dr ? negMoney(amt) : amt) : dr ? amt : negMoney(amt),
      );
    }
    map.set(l.partyId, entry);
  }
  let totalBalance = ZERO_MONEY;
  let totalAdvance = ZERO_MONEY;
  const rows: PartyPositionRow[] = [];
  for (const [partyId, e] of map.entries()) {
    if (e.bal === ZERO_MONEY && e.adv === ZERO_MONEY) continue;
    totalBalance = addMoney(totalBalance, e.bal);
    totalAdvance = addMoney(totalAdvance, e.adv);
    rows.push({
      partyId,
      code: e.code,
      name: e.name,
      balance: formatMoney(e.bal),
      advance: formatMoney(e.adv),
      netPosition: formatMoney(subMoney(e.bal, e.adv)),
    });
  }
  rows.sort((a, b) => a.code.localeCompare(b.code) || a.partyId.localeCompare(b.partyId));
  return { rows, totalBalance, totalAdvance, totalNet: subMoney(totalBalance, totalAdvance) };
}

export async function computeCashFlow(
  tx: TenantTransaction,
  tenantId: string,
  from: string,
  to: string,
): Promise<{
  grossInflow: Money;
  grossOutflow: Money;
  netCashFlow: Money;
  internalTransfersExcluded: number;
  rows: Record<string, string | number | boolean | null>[];
}> {
  // METRIC-001: Exclude internal transfers (journals whose lines are ALL CASH/BANK) from gross inflow/outflow.
  const journals = await tx.journal.findMany({
    where: {
      tenantId,
      status: 'POSTED',
      bookDate: {
        gte: new Date(`${from}T00:00:00.000Z`),
        lte: new Date(`${to}T00:00:00.000Z`),
      },
      journalLineAsJournal: { some: { account: { control: { in: ['CASH', 'BANK'] } } } },
    },
    orderBy: [{ bookDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      bookDate: true,
      description: true,
      journalLineAsJournal: {
        select: { side: true, amount: true, account: { select: { code: true, control: true } } },
      },
    },
  });
  let grossInflow = ZERO_MONEY;
  let grossOutflow = ZERO_MONEY;
  let internalTransfersExcluded = 0;
  const rows: Record<string, string | number | boolean | null>[] = [];
  for (const j of journals) {
    const allCashBank = j.journalLineAsJournal.every(
      (l) => l.account.control === 'CASH' || l.account.control === 'BANK',
    );
    if (allCashBank) {
      internalTransfersExcluded++;
      continue;
    }
    for (const l of j.journalLineAsJournal) {
      if (l.account.control !== 'CASH' && l.account.control !== 'BANK') continue;
      const amt = dbToMoney(l.amount);
      if (l.side === 'DEBIT') {
        grossInflow = addMoney(grossInflow, amt);
      } else {
        grossOutflow = addMoney(grossOutflow, amt);
      }
      rows.push({
        journalId: j.id,
        bookDate: formatIsoDate(j.bookDate),
        description: j.description,
        accountCode: l.account.code,
        inflow: l.side === 'DEBIT' ? formatMoney(amt) : '0.00',
        outflow: l.side === 'CREDIT' ? formatMoney(amt) : '0.00',
      });
    }
  }
  return {
    grossInflow,
    grossOutflow,
    netCashFlow: subMoney(grossInflow, grossOutflow),
    internalTransfersExcluded,
    rows,
  };
}

export async function getReport(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  kind: ReportKind,
  query: {
    from?: string | undefined;
    to?: string | undefined;
    asOf?: string | undefined;
    accountId?: string | undefined;
    partyId?: string | undefined;
  },
): Promise<ReportResultDto> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['reports.read'],
    { resource: 'REPORT', resourceId: tenantId },
    async (tx) => {
      const settings = await tx.tenantSettings.findUnique({
        where: { tenantId },
        select: { timezone: true },
      });
      if (!settings) throw new ApplicationError(404);
      const now = await tx.now();
      const today = todayInTimezone(settings.timezone, now);
      const to = query.asOf ?? query.to ?? today;
      const from = query.from ?? null;
      if (from && from > to) throw new ApplicationError(400);
      const asOfIso = now.toISOString();

      if (kind === 'trial-balance') {
        const lines = await tx.journalLine.findMany({
          where: {
            tenantId,
            journal: { status: 'POSTED', bookDate: { lte: new Date(`${to}T00:00:00.000Z`) } },
          },
          select: {
            accountId: true,
            side: true,
            amount: true,
            account: { select: { code: true, name: true, kind: true, control: true } },
          },
        });
        const map = new Map<
          string,
          { code: string; name: string; kind: AccountKind; control: ControlKind; netDr: Money }
        >();
        for (const l of lines) {
          const e = map.get(l.accountId) ?? { ...l.account, netDr: ZERO_MONEY };
          const amt = dbToMoney(l.amount);
          e.netDr = l.side === 'DEBIT' ? addMoney(e.netDr, amt) : subMoney(e.netDr, amt);
          map.set(l.accountId, e);
        }
        let totalDebit = ZERO_MONEY;
        let totalCredit = ZERO_MONEY;
        const rows: Record<string, string | number | boolean | null>[] = [];
        for (const [accountId, e] of map.entries()) {
          const dr = e.netDr > ZERO_MONEY ? e.netDr : ZERO_MONEY;
          const cr = e.netDr < ZERO_MONEY ? negMoney(e.netDr) : ZERO_MONEY;
          totalDebit = addMoney(totalDebit, dr);
          totalCredit = addMoney(totalCredit, cr);
          rows.push({
            accountId,
            code: e.code,
            name: e.name,
            kind: e.kind,
            control: e.control,
            debit: formatMoney(dr),
            credit: formatMoney(cr),
          });
        }
        rows.sort((a, b) => String(a.code).localeCompare(String(b.code)));
        return {
          kind,
          currency: 'PKR',
          from: null,
          to,
          asOf: asOfIso,
          summary: {
            totalDebit: formatMoney(totalDebit),
            totalCredit: formatMoney(totalCredit),
            balanced: totalDebit === totalCredit,
          },
          rows,
        };
      }

      if (kind === 'income-expense') {
        const start = from ?? '1970-01-01';
        const lines = await tx.journalLine.findMany({
          where: {
            tenantId,
            account: { kind: { in: ['INCOME', 'EXPENSE'] } },
            journal: {
              status: 'POSTED',
              bookDate: {
                gte: new Date(`${start}T00:00:00.000Z`),
                lte: new Date(`${to}T00:00:00.000Z`),
              },
            },
          },
          select: {
            accountId: true,
            side: true,
            amount: true,
            account: { select: { code: true, name: true, kind: true } },
          },
        });
        const map = new Map<
          string,
          { code: string; name: string; kind: AccountKind; amt: Money }
        >();
        for (const l of lines) {
          const e = map.get(l.accountId) ?? { ...l.account, amt: ZERO_MONEY };
          const a = dbToMoney(l.amount);
          const dr = l.side === 'DEBIT';
          const delta = l.account.kind === 'INCOME' ? (dr ? negMoney(a) : a) : dr ? a : negMoney(a);
          e.amt = addMoney(e.amt, delta);
          map.set(l.accountId, e);
        }
        let totalIncome = ZERO_MONEY;
        let totalExpenses = ZERO_MONEY;
        const rows: Record<string, string | number | boolean | null>[] = [];
        for (const [accountId, e] of map.entries()) {
          if (e.kind === 'INCOME') totalIncome = addMoney(totalIncome, e.amt);
          else totalExpenses = addMoney(totalExpenses, e.amt);
          rows.push({
            accountId,
            code: e.code,
            name: e.name,
            kind: e.kind,
            amount: formatMoney(e.amt),
          });
        }
        rows.sort((a, b) => String(a.code).localeCompare(String(b.code)));
        return {
          kind,
          currency: 'PKR',
          from: start,
          to,
          asOf: asOfIso,
          summary: {
            totalIncome: formatMoney(totalIncome),
            totalExpenses: formatMoney(totalExpenses),
            operatingResult: formatMoney(subMoney(totalIncome, totalExpenses)),
          },
          rows,
        };
      }

      if (kind === 'cash-flow') {
        const start = from ?? '1970-01-01';
        const cf = await computeCashFlow(tx, tenantId, start, to);
        return {
          kind,
          currency: 'PKR',
          from: start,
          to,
          asOf: asOfIso,
          summary: {
            grossInflow: formatMoney(cf.grossInflow),
            grossOutflow: formatMoney(cf.grossOutflow),
            netCashFlow: formatMoney(cf.netCashFlow),
            internalTransfersExcluded: cf.internalTransfersExcluded,
          },
          rows: cf.rows,
        };
      }

      if (kind === 'receivables' || kind === 'payables') {
        const pk: PartyKind = kind === 'receivables' ? 'CUSTOMER' : 'SUPPLIER';
        const pos = await computePartyPositions(tx, tenantId, pk, to);
        return {
          kind,
          currency: 'PKR',
          from: null,
          to,
          asOf: asOfIso,
          summary: {
            totalBalance: formatMoney(pos.totalBalance),
            totalAdvance: formatMoney(pos.totalAdvance),
            totalNet: formatMoney(pos.totalNet),
            partyCount: pos.rows.length,
          },
          rows: pos.rows.map((r) => ({ ...r })),
        };
      }

      if (kind === 'invoices') {
        const start = from ?? '1970-01-01';
        const invs = await tx.invoice.findMany({
          where: {
            tenantId,
            journalId: { not: null },
            bookDate: {
              gte: new Date(`${start}T00:00:00.000Z`),
              lte: new Date(`${to}T00:00:00.000Z`),
            },
            ...(query.partyId ? { partyId: query.partyId } : {}),
          },
          orderBy: [{ bookDate: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            partyId: true,
            number: true,
            bookDate: true,
            dueDate: true,
            total: true,
            series: { select: { prefix: true } },
            journal: {
              select: { journalAsReverseOf: { select: { bookDate: true } } },
            },
            allocationAsInvoice: {
              where: {
                journal: { status: 'POSTED', bookDate: { lte: new Date(`${to}T00:00:00.000Z`) } },
              },
              select: { undoOfId: true, amount: true },
            },
          },
        });
        let totalIssued = ZERO_MONEY;
        let totalOutstanding = ZERO_MONEY;
        let overdueOutstanding = ZERO_MONEY;
        const rows: Record<string, string | number | boolean | null>[] = [];
        for (const inv of invs) {
          const total = dbToMoney(inv.total);
          const revDate = inv.journal?.journalAsReverseOf?.bookDate
            ? formatIsoDate(inv.journal.journalAsReverseOf.bookDate)
            : null;
          const cancelled = revDate !== null && revDate <= to;
          let allocated = ZERO_MONEY;
          for (const a of inv.allocationAsInvoice) {
            const amt = dbToMoney(a.amount);
            allocated = a.undoOfId === null ? addMoney(allocated, amt) : subMoney(allocated, amt);
          }
          const outstanding = cancelled ? ZERO_MONEY : subMoney(total, allocated);
          const due = inv.dueDate ? formatIsoDate(inv.dueDate) : null;
          const overdue = !cancelled && outstanding > ZERO_MONEY && due !== null && due < to;
          if (!cancelled) {
            totalIssued = addMoney(totalIssued, total);
            totalOutstanding = addMoney(totalOutstanding, outstanding);
            if (overdue) overdueOutstanding = addMoney(overdueOutstanding, outstanding);
          }
          rows.push({
            invoiceId: inv.id,
            partyId: inv.partyId,
            formattedNumber:
              inv.series && inv.number !== null
                ? `${inv.series.prefix}${inv.number.toString()}`
                : null,
            bookDate: formatIsoDate(inv.bookDate),
            dueDate: due,
            total: formatMoney(total),
            allocated: formatMoney(allocated),
            outstanding: formatMoney(outstanding),
            cancelled,
            overdue,
          });
        }
        return {
          kind,
          currency: 'PKR',
          from: start,
          to,
          asOf: asOfIso,
          summary: {
            count: rows.length,
            totalIssued: formatMoney(totalIssued),
            totalOutstanding: formatMoney(totalOutstanding),
            overdueOutstanding: formatMoney(overdueOutstanding),
          },
          rows,
        };
      }

      if (kind === 'payments') {
        const start = from ?? '1970-01-01';
        const pays = await tx.payment.findMany({
          where: {
            tenantId,
            bookDate: {
              gte: new Date(`${start}T00:00:00.000Z`),
              lte: new Date(`${to}T00:00:00.000Z`),
            },
            ...(query.partyId ? { partyId: query.partyId } : {}),
          },
          orderBy: [{ bookDate: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            partyId: true,
            direction: true,
            bookDate: true,
            amount: true,
            reference: true,
            method: { select: { name: true } },
            journal: { select: { journalAsReverseOf: { select: { bookDate: true } } } },
            allocationAsPayment: {
              where: {
                journal: { status: 'POSTED', bookDate: { lte: new Date(`${to}T00:00:00.000Z`) } },
              },
              select: { undoOfId: true, amount: true },
            },
          },
        });
        let totalReceipts = ZERO_MONEY;
        let totalDisbursements = ZERO_MONEY;
        const rows: Record<string, string | number | boolean | null>[] = [];
        for (const p of pays) {
          const amt = dbToMoney(p.amount);
          const revDate = p.journal.journalAsReverseOf?.bookDate
            ? formatIsoDate(p.journal.journalAsReverseOf.bookDate)
            : null;
          const reversed = revDate !== null && revDate <= to;
          let allocated = ZERO_MONEY;
          for (const a of p.allocationAsPayment) {
            const aa = dbToMoney(a.amount);
            allocated = a.undoOfId === null ? addMoney(allocated, aa) : subMoney(allocated, aa);
          }
          if (!reversed) {
            if (p.direction === 'IN') totalReceipts = addMoney(totalReceipts, amt);
            else totalDisbursements = addMoney(totalDisbursements, amt);
          }
          rows.push({
            paymentId: p.id,
            partyId: p.partyId,
            direction: p.direction,
            methodName: p.method.name,
            bookDate: formatIsoDate(p.bookDate),
            amount: formatMoney(amt),
            allocated: formatMoney(allocated),
            unapplied: formatMoney(reversed ? ZERO_MONEY : subMoney(amt, allocated)),
            reference: p.reference,
            reversed,
          });
        }
        return {
          kind,
          currency: 'PKR',
          from: start,
          to,
          asOf: asOfIso,
          summary: {
            count: rows.length,
            totalReceipts: formatMoney(totalReceipts),
            totalDisbursements: formatMoney(totalDisbursements),
          },
          rows,
        };
      }

      // general-ledger
      const start = from ?? '1970-01-01';
      const lines = await tx.journalLine.findMany({
        where: {
          tenantId,
          ...(query.accountId ? { accountId: query.accountId } : {}),
          ...(query.partyId ? { partyId: query.partyId } : {}),
          journal: {
            status: 'POSTED',
            bookDate: {
              gte: new Date(`${start}T00:00:00.000Z`),
              lte: new Date(`${to}T00:00:00.000Z`),
            },
          },
        },
        orderBy: [
          { account: { code: 'asc' } },
          { journal: { bookDate: 'asc' } },
          { journal: { createdAt: 'asc' } },
          { journalId: 'asc' },
          { lineNo: 'asc' },
        ],
        take: 1000,
        select: {
          journalId: true,
          side: true,
          amount: true,
          partyId: true,
          account: { select: { code: true, name: true } },
          journal: { select: { bookDate: true, description: true, reverseOfId: true } },
        },
      });
      let sumDr = ZERO_MONEY;
      let sumCr = ZERO_MONEY;
      const rows = lines.map((l) => {
        const a = dbToMoney(l.amount);
        if (l.side === 'DEBIT') sumDr = addMoney(sumDr, a);
        else sumCr = addMoney(sumCr, a);
        return {
          journalId: l.journalId,
          bookDate: formatIsoDate(l.journal.bookDate),
          accountCode: l.account.code,
          accountName: l.account.name,
          partyId: l.partyId,
          description: l.journal.description,
          debit: l.side === 'DEBIT' ? formatMoney(a) : '0.00',
          credit: l.side === 'CREDIT' ? formatMoney(a) : '0.00',
          isReversal: l.journal.reverseOfId !== null,
        };
      });
      return {
        kind,
        currency: 'PKR',
        from: start,
        to,
        asOf: asOfIso,
        summary: {
          lineCount: rows.length,
          totalDebit: formatMoney(sumDr),
          totalCredit: formatMoney(sumCr),
        },
        rows,
      };
    },
  );
}
