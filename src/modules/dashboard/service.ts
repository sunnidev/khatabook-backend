// Business dashboard summary service (API-066; METRIC-001).
import type { Database } from '../../infrastructure/database/database.ts';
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
import type { AuthPrincipal } from '../auth/routes.ts';
import { computeCashFlow } from '../reports/service.ts';
import { inAuthorizedTenant } from '../tenants/context.ts';

export interface DashboardDto {
  currency: 'PKR';
  timezone: string;
  today: string;
  from: string;
  to: string;
  asOf: string;
  totalReceivables: string;
  totalPayables: string;
  customerAdvances: string;
  supplierAdvances: string;
  cashBalance: string;
  bankBalance: string;
  periodIncome: string;
  periodExpenses: string;
  periodOperatingResult: string;
  periodNetCashFlow: string;
  todaySales: string;
  todayCollections: string;
  todayDisbursements: string;
  todayExpenses: string;
  invoiceSummary: {
    draftCount: number;
    openCount: number;
    overdueCount: number;
    paidCount: number;
    cancelledCount: number;
    openOutstanding: string;
  };
  recentTransactions: {
    id: string;
    bookDate: string;
    description: string;
    amount: string;
    isReversal: boolean;
  }[];
}

export async function getDashboard(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  query: { from?: string | undefined; to?: string | undefined },
): Promise<DashboardDto> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['dashboard.read'],
    { resource: 'DASHBOARD', resourceId: tenantId },
    async (tx) => {
      const settings = await tx.tenantSettings.findUnique({
        where: { tenantId },
        select: { timezone: true },
      });
      if (!settings) throw new ApplicationError(404);
      const now = await tx.now();
      const today = todayInTimezone(settings.timezone, now);
      const to = query.to ?? today;
      const from = query.from ?? `${to.slice(0, 7)}-01`;
      if (from > to) throw new ApplicationError(400);

      // Closing position balances through `to`.
      const posLines = await tx.journalLine.findMany({
        where: {
          tenantId,
          account: {
            control: {
              in: ['RECEIVABLE', 'PAYABLE', 'CUSTOMER_ADVANCE', 'SUPPLIER_ADVANCE', 'CASH', 'BANK'],
            },
          },
          journal: { status: 'POSTED', bookDate: { lte: new Date(`${to}T00:00:00.000Z`) } },
        },
        select: { side: true, amount: true, account: { select: { control: true } } },
      });
      let ar = ZERO_MONEY;
      let ap = ZERO_MONEY;
      let custAdv = ZERO_MONEY;
      let suppAdv = ZERO_MONEY;
      let cash = ZERO_MONEY;
      let bank = ZERO_MONEY;
      for (const l of posLines) {
        const a = dbToMoney(l.amount);
        const dr = l.side === 'DEBIT';
        switch (l.account.control) {
          case 'RECEIVABLE':
            ar = dr ? addMoney(ar, a) : subMoney(ar, a);
            break;
          case 'PAYABLE':
            ap = dr ? subMoney(ap, a) : addMoney(ap, a);
            break;
          case 'CUSTOMER_ADVANCE':
            custAdv = dr ? subMoney(custAdv, a) : addMoney(custAdv, a);
            break;
          case 'SUPPLIER_ADVANCE':
            suppAdv = dr ? addMoney(suppAdv, a) : subMoney(suppAdv, a);
            break;
          case 'CASH':
            cash = dr ? addMoney(cash, a) : subMoney(cash, a);
            break;
          case 'BANK':
            bank = dr ? addMoney(bank, a) : subMoney(bank, a);
            break;
          default:
            break;
        }
      }

      // Period income & expense.
      const plLines = await tx.journalLine.findMany({
        where: {
          tenantId,
          account: { kind: { in: ['INCOME', 'EXPENSE'] } },
          journal: {
            status: 'POSTED',
            bookDate: {
              gte: new Date(`${from}T00:00:00.000Z`),
              lte: new Date(`${to}T00:00:00.000Z`),
            },
          },
        },
        select: {
          side: true,
          amount: true,
          account: { select: { kind: true } },
          journal: { select: { bookDate: true } },
        },
      });
      let periodIncome = ZERO_MONEY;
      let periodExpenses = ZERO_MONEY;
      for (const l of plLines) {
        const a = dbToMoney(l.amount);
        const dr = l.side === 'DEBIT';
        if (l.account.kind === 'INCOME')
          periodIncome = addMoney(periodIncome, dr ? negMoney(a) : a);
        else periodExpenses = addMoney(periodExpenses, dr ? a : negMoney(a));
      }

      // Today's sales, expenses, collections, disbursements (in tenant timezone).
      const todayDate = new Date(`${today}T00:00:00.000Z`);
      const [todayPl, todayPays, cf] = await Promise.all([
        tx.journalLine.findMany({
          where: {
            tenantId,
            account: { kind: { in: ['INCOME', 'EXPENSE'] } },
            journal: { status: 'POSTED', bookDate: todayDate },
          },
          select: { side: true, amount: true, account: { select: { kind: true } } },
        }),
        tx.payment.findMany({
          where: { tenantId, bookDate: todayDate },
          select: {
            direction: true,
            amount: true,
            journal: { select: { journalAsReverseOf: { select: { bookDate: true } } } },
          },
        }),
        computeCashFlow(tx, tenantId, from, to),
      ]);
      let todaySales = ZERO_MONEY;
      let todayExpenses = ZERO_MONEY;
      for (const l of todayPl) {
        const a = dbToMoney(l.amount);
        const dr = l.side === 'DEBIT';
        if (l.account.kind === 'INCOME') todaySales = addMoney(todaySales, dr ? negMoney(a) : a);
        else todayExpenses = addMoney(todayExpenses, dr ? a : negMoney(a));
      }
      let todayCollections = ZERO_MONEY;
      let todayDisbursements = ZERO_MONEY;
      for (const p of todayPays) {
        const revDate = p.journal.journalAsReverseOf?.bookDate
          ? formatIsoDate(p.journal.journalAsReverseOf.bookDate)
          : null;
        if (revDate !== null && revDate <= today) continue;
        const a = dbToMoney(p.amount);
        if (p.direction === 'IN') todayCollections = addMoney(todayCollections, a);
        else todayDisbursements = addMoney(todayDisbursements, a);
      }

      // Invoice summary.
      const invs = await tx.invoice.findMany({
        where: { tenantId },
        select: {
          journalId: true,
          dueDate: true,
          total: true,
          journal: { select: { journalAsReverseOf: { select: { id: true } } } },
          allocationAsInvoice: { select: { undoOfId: true, amount: true } },
        },
      });
      let draftCount = 0;
      let openCount = 0;
      let overdueCount = 0;
      let paidCount = 0;
      let cancelledCount = 0;
      let openOutstanding: Money = ZERO_MONEY;
      for (const inv of invs) {
        if (!inv.journalId) {
          draftCount++;
          continue;
        }
        if (inv.journal?.journalAsReverseOf) {
          cancelledCount++;
          continue;
        }
        let alloc = ZERO_MONEY;
        for (const a of inv.allocationAsInvoice) {
          const aa = dbToMoney(a.amount);
          alloc = a.undoOfId === null ? addMoney(alloc, aa) : subMoney(alloc, aa);
        }
        const out = subMoney(dbToMoney(inv.total), alloc);
        if (out === ZERO_MONEY) {
          paidCount++;
        } else {
          openCount++;
          openOutstanding = addMoney(openOutstanding, out);
          if (inv.dueDate && formatIsoDate(inv.dueDate) < today) overdueCount++;
        }
      }

      // Recent transactions (latest 10 committed journals).
      const recent = await tx.journal.findMany({
        where: { tenantId, status: 'POSTED' },
        orderBy: [{ bookDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        take: 10,
        select: {
          id: true,
          bookDate: true,
          description: true,
          reverseOfId: true,
          journalLineAsJournal: { where: { side: 'DEBIT' }, select: { amount: true } },
        },
      });

      return {
        currency: 'PKR',
        timezone: settings.timezone,
        today,
        from,
        to,
        asOf: now.toISOString(),
        totalReceivables: formatMoney(ar),
        totalPayables: formatMoney(ap),
        customerAdvances: formatMoney(custAdv),
        supplierAdvances: formatMoney(suppAdv),
        cashBalance: formatMoney(cash),
        bankBalance: formatMoney(bank),
        periodIncome: formatMoney(periodIncome),
        periodExpenses: formatMoney(periodExpenses),
        periodOperatingResult: formatMoney(subMoney(periodIncome, periodExpenses)),
        periodNetCashFlow: formatMoney(cf.netCashFlow),
        todaySales: formatMoney(todaySales),
        todayCollections: formatMoney(todayCollections),
        todayDisbursements: formatMoney(todayDisbursements),
        todayExpenses: formatMoney(todayExpenses),
        invoiceSummary: {
          draftCount,
          openCount,
          overdueCount,
          paidCount,
          cancelledCount,
          openOutstanding: formatMoney(openOutstanding),
        },
        recentTransactions: recent.map((r) => {
          let sum = ZERO_MONEY;
          for (const l of r.journalLineAsJournal) sum = addMoney(sum, dbToMoney(l.amount));
          return {
            id: r.id,
            bookDate: formatIsoDate(r.bookDate),
            description: r.description,
            amount: formatMoney(sum),
            isReversal: r.reverseOfId !== null,
          };
        }),
      };
    },
  );
}
