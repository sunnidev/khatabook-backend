// Sales invoice service (API-047..053).
import type { Database, TenantTransaction } from '../../infrastructure/database/database.ts';
import { ApplicationError } from '../../shared/problems.ts';
import { lookupOperationIntent } from '../accounting/intent.ts';
import {
  addMoney,
  dbToMoney,
  dbToQuantity,
  dbToUnitPrice,
  deepCanonicalFingerprint,
  formatIsoDate,
  formatMoney,
  formatQuantity,
  formatTaxRate,
  formatUnitPrice,
  parseMoney,
  parseQuantity,
  parseTaxRate,
  parseUnitPrice,
  priceInvoice,
  subMoney,
  todayInTimezone,
  ZERO_MONEY,
  type InvoiceLineInput,
  type Money,
} from '../accounting/money.ts';
import { DEFAULT_INVOICE_SERIES, resolveControlAccounts } from '../accounts/service.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import {
  postAtomicJournal,
  reverseJournalInTx,
  type JournalDto,
  type PostingLineInput,
} from '../ledger/posting.ts';
import {
  auditSuccess,
  enforceOffsetBudget,
  inAuthorizedTenant,
  lockAndVerifyActor,
} from '../tenants/context.ts';

export type InvoiceStatus = 'DRAFT' | 'ISSUED' | 'PARTIAL' | 'PAID' | 'CANCELLED';

export interface InvoiceLineDto {
  id: string;
  lineNo: number;
  description: string;
  quantity: string;
  unitPrice: string;
  discount: string;
  tax: string;
  lineTotal: string;
}

export interface InvoiceAllocationDto {
  id: string;
  paymentId: string;
  journalId: string;
  undoOfId: string | null;
  amount: string;
}

export interface InvoiceDto {
  id: string;
  partyId: string;
  creatorId: string;
  journalId: string | null;
  seriesPrefix: string | null;
  number: string | null;
  formattedNumber: string | null;
  bookDate: string;
  dueDate: string | null;
  currency: 'PKR';
  customerSnapshot: string | null;
  billingAddress: string | null;
  subtotal: string;
  discountTotal: string;
  taxTotal: string;
  total: string;
  allocatedTotal: string;
  outstanding: string;
  status: InvoiceStatus;
  overdue: boolean;
  version: number;
  issuedAt: string | null;
  lines: InvoiceLineDto[];
  allocations: InvoiceAllocationDto[];
}

function deriveInvoiceState(
  journalId: string | null,
  cancelled: boolean,
  total: Money,
  allocated: Money,
  dueDate: string | null,
  today: string,
): { status: InvoiceStatus; outstanding: Money; overdue: boolean } {
  if (!journalId) return { status: 'DRAFT', outstanding: total, overdue: false };
  if (cancelled) return { status: 'CANCELLED', outstanding: ZERO_MONEY, overdue: false };
  const outstanding = subMoney(total, allocated);
  const status: InvoiceStatus =
    outstanding === ZERO_MONEY ? 'PAID' : allocated > ZERO_MONEY ? 'PARTIAL' : 'ISSUED';
  const overdue = outstanding > ZERO_MONEY && dueDate !== null && dueDate < today;
  return { status, outstanding, overdue };
}

function normalizeLineInputs(lines: readonly InvoiceLineInput[]) {
  return lines.map((l) => ({
    description: l.description.trim(),
    quantity: formatQuantity(parseQuantity(l.quantity)),
    unitPrice: formatUnitPrice(parseUnitPrice(l.unitPrice)),
    discount:
      l.discount !== undefined ? formatMoney(parseMoney(l.discount, { allowZero: true })) : '0.00',
    tax: l.tax !== undefined ? formatMoney(parseMoney(l.tax, { allowZero: true })) : null,
    taxRate: l.taxRate !== undefined ? formatTaxRate(parseTaxRate(l.taxRate)) : null,
  }));
}

async function fetchInvoiceDto(
  tx: TenantTransaction,
  tenantId: string,
  invoiceId: string,
  today: string,
): Promise<InvoiceDto> {
  const row = await tx.invoice.findUnique({
    where: { tenantId_id: { tenantId, id: invoiceId } },
    select: {
      id: true,
      partyId: true,
      creatorId: true,
      journalId: true,
      number: true,
      bookDate: true,
      dueDate: true,
      customerSnapshot: true,
      billingAddress: true,
      total: true,
      version: true,
      issuedAt: true,
      series: { select: { prefix: true } },
      journal: { select: { journalAsReverseOf: { select: { id: true } } } },
      invoiceLineAsInvoice: {
        orderBy: [{ lineNo: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          lineNo: true,
          description: true,
          quantity: true,
          unitPrice: true,
          discount: true,
          tax: true,
          lineTotal: true,
        },
      },
      allocationAsInvoice: {
        orderBy: [{ id: 'asc' }],
        select: { id: true, paymentId: true, journalId: true, undoOfId: true, amount: true },
      },
    },
  });
  if (!row) throw new ApplicationError(404);
  let subtotal = ZERO_MONEY;
  let discountTotal = ZERO_MONEY;
  let taxTotal = ZERO_MONEY;
  const lines: InvoiceLineDto[] = row.invoiceLineAsInvoice.map((l) => {
    const disc = dbToMoney(l.discount);
    const tax = dbToMoney(l.tax);
    const lt = dbToMoney(l.lineTotal);
    const ext = addMoney(subMoney(lt, tax), disc);
    subtotal = addMoney(subtotal, ext);
    discountTotal = addMoney(discountTotal, disc);
    taxTotal = addMoney(taxTotal, tax);
    return {
      id: l.id,
      lineNo: l.lineNo,
      description: l.description,
      quantity: formatQuantity(dbToQuantity(l.quantity)),
      unitPrice: formatUnitPrice(dbToUnitPrice(l.unitPrice)),
      discount: formatMoney(disc),
      tax: formatMoney(tax),
      lineTotal: formatMoney(lt),
    };
  });
  let allocated = ZERO_MONEY;
  const allocations: InvoiceAllocationDto[] = row.allocationAsInvoice.map((a) => {
    const amt = dbToMoney(a.amount);
    allocated = a.undoOfId === null ? addMoney(allocated, amt) : subMoney(allocated, amt);
    return {
      id: a.id,
      paymentId: a.paymentId,
      journalId: a.journalId,
      undoOfId: a.undoOfId,
      amount: formatMoney(amt),
    };
  });
  const total = dbToMoney(row.total);
  const dueDate = row.dueDate ? formatIsoDate(row.dueDate) : null;
  const cancelled =
    row.journal?.journalAsReverseOf !== null && row.journal?.journalAsReverseOf !== undefined;
  const state = deriveInvoiceState(row.journalId, cancelled, total, allocated, dueDate, today);
  const prefix = row.series?.prefix ?? null;
  const numStr = row.number !== null ? row.number.toString() : null;
  return {
    id: row.id,
    partyId: row.partyId,
    creatorId: row.creatorId,
    journalId: row.journalId,
    seriesPrefix: prefix,
    number: numStr,
    formattedNumber: prefix && numStr ? `${prefix}${numStr}` : null,
    bookDate: formatIsoDate(row.bookDate),
    dueDate,
    currency: 'PKR',
    customerSnapshot: row.customerSnapshot,
    billingAddress: row.billingAddress,
    subtotal: formatMoney(subtotal),
    discountTotal: formatMoney(discountTotal),
    taxTotal: formatMoney(taxTotal),
    total: formatMoney(total),
    allocatedTotal: formatMoney(allocated),
    outstanding: formatMoney(state.outstanding),
    status: state.status,
    overdue: state.overdue,
    version: row.version,
    issuedAt: row.issuedAt ? row.issuedAt.toISOString() : null,
    lines,
    allocations,
  };
}

export async function createInvoice(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  clientKey: string,
  input: {
    partyId: string;
    bookDate: string;
    dueDate?: string | null | undefined;
    billingAddress?: string | null | undefined;
    currency?: 'PKR' | undefined;
    lines: InvoiceLineInput[];
  },
): Promise<{ invoice: InvoiceDto; replayed: boolean }> {
  if (input.dueDate && input.dueDate < input.bookDate) throw new ApplicationError(400);
  const priced = priceInvoice(input.lines);
  const fingerprint = deepCanonicalFingerprint({
    partyId: input.partyId,
    bookDate: input.bookDate,
    dueDate: input.dueDate ?? null,
    billingAddress: input.billingAddress?.trim() ?? null,
    currency: 'PKR',
    lines: normalizeLineInputs(input.lines),
  });

  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['invoices.create'],
    { lock: true, retry: true, resource: 'INVOICE', resourceId: tenantId },
    async (tx, ctx) => {
      const settings = await tx.lockSettings();
      if (!settings) throw new ApplicationError(404);
      await lockAndVerifyActor(tx, tenantId, ctx, ['invoices.create'], 'INVOICE', tenantId);
      const now = await tx.now();
      const today = todayInTimezone(settings.timezone, now);
      const existing = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        'invoices.create',
        clientKey,
        fingerprint,
      );
      if (existing) {
        return {
          invoice: await fetchInvoiceDto(tx, tenantId, existing.resourceId, today),
          replayed: true,
        };
      }
      const [customer] = await tx.lockParties([input.partyId]);
      if (!customer || customer.kind !== 'CUSTOMER') throw new ApplicationError(404);
      if (customer.archived_at !== null) throw new ApplicationError(409);

      const intent = await tx.insertOperationIntent({
        actorId: ctx.membershipId,
        action: 'invoices.create',
        clientKey,
        fingerprint,
        completedAt: now,
      });
      const draft = await tx.insertInvoiceDraft({
        partyId: customer.id,
        creatorId: ctx.membershipId,
        bookDate: input.bookDate,
        dueDate: input.dueDate ?? null,
        billingAddress: input.billingAddress ? input.billingAddress.trim() || null : null,
        total: formatMoney(priced.total),
      });
      for (const line of priced.lines) {
        await tx.insertInvoiceLine({
          invoiceId: draft.id,
          lineNo: line.lineNo,
          description: line.description,
          quantity: formatQuantity(line.quantity),
          unitPrice: formatUnitPrice(line.unitPrice),
          discount: formatMoney(line.discount),
          tax: formatMoney(line.tax),
          lineTotal: formatMoney(line.lineTotal),
        });
      }
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        'INVOICE_CREATED',
        'INVOICE',
        draft.id,
        intent.id,
      );
      return { invoice: await fetchInvoiceDto(tx, tenantId, draft.id, today), replayed: false };
    },
  );
}

export async function updateInvoice(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  invoiceId: string,
  input: {
    version: number;
    partyId?: string | undefined;
    bookDate?: string | undefined;
    dueDate?: string | null | undefined;
    billingAddress?: string | null | undefined;
    lines?: InvoiceLineInput[] | undefined;
  },
): Promise<InvoiceDto> {
  if (
    input.partyId === undefined &&
    input.bookDate === undefined &&
    input.dueDate === undefined &&
    input.billingAddress === undefined &&
    input.lines === undefined
  ) {
    throw new ApplicationError(400);
  }
  const priced = input.lines !== undefined ? priceInvoice(input.lines) : undefined;
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['invoices.update'],
    { lock: true, retry: true, resource: 'INVOICE', resourceId: invoiceId },
    async (tx, ctx) => {
      const settings = await tx.lockSettings();
      if (!settings) throw new ApplicationError(404);
      await lockAndVerifyActor(tx, tenantId, ctx, ['invoices.update'], 'INVOICE', invoiceId);
      if (input.partyId !== undefined) {
        const [customer] = await tx.lockParties([input.partyId]);
        if (!customer || customer.kind !== 'CUSTOMER') throw new ApplicationError(404);
        if (customer.archived_at !== null) throw new ApplicationError(409);
      }
      const [inv] = await tx.lockInvoices([invoiceId]);
      if (!inv) throw new ApplicationError(404);
      if (inv.journal_id !== null) throw new ApplicationError(409);
      if (inv.version !== input.version) throw new ApplicationError(409);
      const nextBook = input.bookDate ?? formatIsoDate(inv.book_date);
      if (input.dueDate && input.dueDate < nextBook) throw new ApplicationError(400);

      await tx.invoice.update({
        where: { tenantId_id: { tenantId, id: invoiceId } },
        data: {
          version: inv.version + 1,
          ...(input.partyId !== undefined ? { partyId: input.partyId } : {}),
          ...(input.bookDate !== undefined
            ? { bookDate: new Date(`${input.bookDate}T00:00:00.000Z`) }
            : {}),
          ...(input.dueDate !== undefined
            ? { dueDate: input.dueDate ? new Date(`${input.dueDate}T00:00:00.000Z`) : null }
            : {}),
          ...(input.billingAddress !== undefined
            ? { billingAddress: input.billingAddress ? input.billingAddress.trim() || null : null }
            : {}),
          ...(priced !== undefined ? { total: formatMoney(priced.total) } : {}),
        },
        select: { id: true },
      });
      if (priced !== undefined) {
        await tx.invoiceLine.deleteMany({ where: { tenantId, invoiceId } });
        for (const line of priced.lines) {
          await tx.insertInvoiceLine({
            invoiceId,
            lineNo: line.lineNo,
            description: line.description,
            quantity: formatQuantity(line.quantity),
            unitPrice: formatUnitPrice(line.unitPrice),
            discount: formatMoney(line.discount),
            tax: formatMoney(line.tax),
            lineTotal: formatMoney(line.lineTotal),
          });
        }
      }
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        'INVOICE_UPDATED',
        'INVOICE',
        invoiceId,
      );
      const now = await tx.now();
      return fetchInvoiceDto(tx, tenantId, invoiceId, todayInTimezone(settings.timezone, now));
    },
  );
}

export async function deleteInvoiceDraft(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  invoiceId: string,
  version: number,
): Promise<{ id: string; deleted: true }> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['invoices.deleteDraft'],
    { lock: true, retry: true, resource: 'INVOICE', resourceId: invoiceId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, ['invoices.deleteDraft'], 'INVOICE', invoiceId);
      const [inv] = await tx.lockInvoices([invoiceId]);
      if (!inv) throw new ApplicationError(404);
      if (inv.journal_id !== null) throw new ApplicationError(409);
      if (inv.version !== version) throw new ApplicationError(409);
      await tx.invoiceLine.deleteMany({ where: { tenantId, invoiceId } });
      await tx.invoice.delete({ where: { tenantId_id: { tenantId, id: invoiceId } } });
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        'INVOICE_DRAFT_DELETED',
        'INVOICE',
        invoiceId,
      );
      return { id: invoiceId, deleted: true };
    },
  );
}

export async function issueInvoice(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  invoiceId: string,
  clientKey: string,
  input: { version: number },
): Promise<{ invoice: InvoiceDto; replayed: boolean }> {
  const fingerprint = deepCanonicalFingerprint({
    action: 'invoices.issue',
    invoiceId,
    version: input.version,
  });
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['invoices.issue'],
    { lock: true, retry: true, resource: 'INVOICE', resourceId: invoiceId },
    async (tx, ctx) => {
      const settings = await tx.lockSettings();
      if (!settings) throw new ApplicationError(404);
      await lockAndVerifyActor(tx, tenantId, ctx, ['invoices.issue'], 'INVOICE', invoiceId);
      const existing = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        'invoices.issue',
        clientKey,
        fingerprint,
      );
      const now = await tx.now();
      const today = todayInTimezone(settings.timezone, now);
      if (existing) {
        return {
          invoice: await fetchInvoiceDto(tx, tenantId, existing.resourceId, today),
          replayed: true,
        };
      }
      // Lock series (#4) before parties (#5) before invoices (#7) per deterministic lock order.
      const series = await tx.lockDocumentSeries(
        DEFAULT_INVOICE_SERIES.kind,
        DEFAULT_INVOICE_SERIES.prefix,
      );
      if (!series) throw new ApplicationError(409);
      const preview = await tx.invoice.findUnique({
        where: { tenantId_id: { tenantId, id: invoiceId } },
        select: { partyId: true },
      });
      if (!preview) throw new ApplicationError(404);
      const [customer] = await tx.lockParties([preview.partyId]);
      if (!customer || customer.kind !== 'CUSTOMER') throw new ApplicationError(404);
      if (customer.archived_at !== null) throw new ApplicationError(409);
      const [inv] = await tx.lockInvoices([invoiceId]);
      if (!inv) throw new ApplicationError(404);
      if (inv.journal_id !== null) throw new ApplicationError(409);
      if (inv.version !== input.version) throw new ApplicationError(409);
      if (inv.party_id !== customer.id) throw new ApplicationError(409);

      const storedLines = await tx.invoiceLine.findMany({
        where: { tenantId, invoiceId },
        orderBy: [{ lineNo: 'asc' }],
        select: { tax: true, lineTotal: true },
      });
      if (storedLines.length === 0) throw new ApplicationError(400);
      let netSales = ZERO_MONEY;
      let taxTotal = ZERO_MONEY;
      let total = ZERO_MONEY;
      for (const l of storedLines) {
        const lt = dbToMoney(l.lineTotal);
        const tax = dbToMoney(l.tax);
        netSales = addMoney(netSales, subMoney(lt, tax));
        taxTotal = addMoney(taxTotal, tax);
        total = addMoney(total, lt);
      }
      if (total <= ZERO_MONEY) throw new ApplicationError(400);
      if (total !== dbToMoney(inv.total)) throw new ApplicationError(409);

      const controls = await resolveControlAccounts(tx, tenantId);
      const nextNum = await tx.incrementDocumentSeries(series.id);
      const formattedNumber = `${series.prefix}${nextNum.toString()}`;

      let frozenAddress = inv.billing_address;
      if (!frozenAddress) {
        const defAddr = await tx.address.findFirst({
          where: { tenantId, partyId: customer.id, archivedAt: null, isDefault: true },
          orderBy: [{ purpose: 'asc' }, { id: 'asc' }],
          select: { addressText: true },
        });
        frozenAddress = defAddr?.addressText ?? null;
      }
      const customerSnapshot = JSON.stringify({
        id: customer.id,
        code: customer.code,
        name: customer.name,
        phone: customer.phone,
        email: customer.email,
      });

      const journalLines: PostingLineInput[] = [
        { accountId: controls.receivableId, partyId: customer.id, side: 'DEBIT', amount: total },
      ];
      if (netSales > ZERO_MONEY) {
        journalLines.push({
          accountId: controls.salesRevenueId,
          partyId: null,
          side: 'CREDIT',
          amount: netSales,
        });
      }
      if (taxTotal > ZERO_MONEY) {
        journalLines.push({
          accountId: controls.taxPayableId,
          partyId: null,
          side: 'CREDIT',
          amount: taxTotal,
        });
      }

      await postAtomicJournal(tx, {
        tenantId,
        actorId: ctx.membershipId,
        requestId,
        action: 'invoices.issue',
        clientKey,
        fingerprint,
        bookDate: formatIsoDate(inv.book_date),
        description: `Sales Invoice ${formattedNumber}`,
        lines: journalLines,
        auditAction: 'INVOICE_ISSUED',
        auditResource: 'INVOICE',
        outboxEventType: 'InvoiceIssued',
        attachSources: async (journalId, _intentId, postedAt) => {
          await tx.invoice.update({
            where: { tenantId_id: { tenantId, id: invoiceId } },
            data: {
              journalId,
              seriesId: series.id,
              number: nextNum,
              customerSnapshot,
              billingAddress: frozenAddress,
              issuedAt: postedAt,
              version: inv.version + 1,
            },
            select: { id: true },
          });
          return invoiceId;
        },
      });
      return { invoice: await fetchInvoiceDto(tx, tenantId, invoiceId, today), replayed: false };
    },
  );
}

export async function listInvoices(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  query: {
    page: number;
    limit: number;
    partyId?: string | undefined;
    status?: InvoiceStatus | undefined;
    overdueOnly?: boolean | undefined;
    from?: string | undefined;
    to?: string | undefined;
    sortOrder: 'asc' | 'desc';
  },
): Promise<{ items: InvoiceDto[]; total: number }> {
  enforceOffsetBudget(query.page, query.limit);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['invoices.read'],
    { resource: 'INVOICE', resourceId: tenantId },
    async (tx) => {
      const settings = await tx.tenantSettings.findUnique({
        where: { tenantId },
        select: { timezone: true },
      });
      if (!settings) throw new ApplicationError(404);
      const today = todayInTimezone(settings.timezone, await tx.now());
      const where = {
        tenantId,
        ...(query.partyId ? { partyId: query.partyId } : {}),
        ...(query.from || query.to
          ? {
              bookDate: {
                ...(query.from ? { gte: new Date(`${query.from}T00:00:00.000Z`) } : {}),
                ...(query.to ? { lte: new Date(`${query.to}T00:00:00.000Z`) } : {}),
              },
            }
          : {}),
      };
      const ids = await tx.invoice.findMany({
        where,
        orderBy: [{ bookDate: query.sortOrder }, { id: query.sortOrder }],
        select: { id: true },
      });
      const all: InvoiceDto[] = [];
      for (const r of ids) {
        const dto = await fetchInvoiceDto(tx, tenantId, r.id, today);
        if (query.status && dto.status !== query.status) continue;
        if (query.overdueOnly && !dto.overdue) continue;
        all.push(dto);
      }
      const start = (query.page - 1) * query.limit;
      return { total: all.length, items: all.slice(start, start + query.limit) };
    },
  );
}

export async function getInvoice(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  invoiceId: string,
): Promise<InvoiceDto> {
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['invoices.read'],
    { resource: 'INVOICE', resourceId: invoiceId },
    async (tx) => {
      const settings = await tx.tenantSettings.findUnique({
        where: { tenantId },
        select: { timezone: true },
      });
      if (!settings) throw new ApplicationError(404);
      return fetchInvoiceDto(
        tx,
        tenantId,
        invoiceId,
        todayInTimezone(settings.timezone, await tx.now()),
      );
    },
  );
}

export async function cancelInvoice(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  invoiceId: string,
  clientKey: string,
  input: { bookDate: string; reason: string },
): Promise<{ journal: JournalDto; replayed: boolean }> {
  const reason = input.reason.trim();
  const fingerprint = deepCanonicalFingerprint({
    action: 'invoices.cancel',
    invoiceId,
    bookDate: input.bookDate,
    reason,
  });
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['invoices.reverse'],
    { lock: true, retry: true, resource: 'INVOICE', resourceId: invoiceId },
    async (tx, ctx) => {
      const actorAuth = await lockAndVerifyActor(
        tx,
        tenantId,
        ctx,
        ['invoices.reverse'],
        'INVOICE',
        invoiceId,
      );
      const [inv] = await tx.lockInvoices([invoiceId]);
      if (!inv) throw new ApplicationError(404);
      if (!inv.journal_id) throw new ApplicationError(409);
      return reverseJournalInTx(tx, {
        tenantId,
        actorId: ctx.membershipId,
        actorPermissions: actorAuth.permissions,
        requestId,
        action: 'invoices.cancel',
        clientKey,
        fingerprint,
        targetJournalId: inv.journal_id,
        bookDate: input.bookDate,
        reason,
        auditAction: 'INVOICE_CANCELLED',
        auditResource: 'INVOICE',
        outboxEventType: 'InvoiceCancelled',
        forcedPermission: 'invoices.reverse',
      });
    },
  );
}
