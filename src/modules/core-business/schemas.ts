// Shared Zod request/response schemas for Phase 09 Core Business routes.
import { z } from 'zod';
import { problemContent } from '../../shared/problems.ts';
import { boundedText, identifier, positiveInteger } from '../../shared/validation.ts';
import {
  bookDateSchema,
  moneyNonNegSchema,
  moneyPositiveSchema,
  quantitySchema,
  taxRateSchema,
  unitPriceSchema,
} from '../accounting/money.ts';
import { REPORT_KINDS } from '../reports/service.ts';

export const empty = z.strictObject({});
export const tenantParams = z.strictObject({ tenantId: identifier });
export const tenantItemParams = z.strictObject({ tenantId: identifier, id: identifier });
export const boolQuery = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .default(false);
export const pageQuery = positiveInteger.default(1);
export const limitQuery = positiveInteger.pipe(z.int().max(100)).default(25);
export const sortOrderQuery = z.enum(['asc', 'desc']).default('desc');

export const accountKind = z.enum(['ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE']);
export const controlKind = z.enum([
  'GENERAL',
  'CASH',
  'BANK',
  'RECEIVABLE',
  'PAYABLE',
  'CUSTOMER_ADVANCE',
  'SUPPLIER_ADVANCE',
  'OPENING',
]);
export const sideEnum = z.enum(['DEBIT', 'CREDIT']);
export const partyKind = z.enum(['CUSTOMER', 'SUPPLIER']);
export const directionEnum = z.enum(['IN', 'OUT']);
export const sourceTypeEnum = z.enum([
  'INVOICE',
  'PAYMENT',
  'EXPENSE',
  'ALLOCATION',
  'REVERSAL',
  'LEDGER',
]);
export const invoiceStatusEnum = z.enum(['DRAFT', 'ISSUED', 'PARTIAL', 'PAID', 'CANCELLED']);
export const expenseStatusEnum = z.enum(['DRAFT', 'POSTED', 'REVERSED']);
export const expenseSettlementEnum = z.enum(['PAID', 'CREDIT']);
export const reportKindEnum = z.enum(REPORT_KINDS);

export const coreErrors = {
  400: problemContent(400, true),
  401: problemContent(401),
  403: problemContent(403),
  404: problemContent(404),
  409: problemContent(409),
  413: problemContent(413),
  414: problemContent(414),
  415: problemContent(415),
  429: problemContent(429),
  500: problemContent(500),
  503: problemContent(503),
};

export const coreSecurity = [{ bearerAuth: [] }, { webAccess: [] }];

export function coreMeta(tag: string, summary: string, permission: string, description = '') {
  return {
    tags: [tag],
    summary,
    description:
      `Required authority: ${permission}. ` +
      'Web mutations require exact Origin, __Host-kf-state cookie and X-CSRF-Token. ' +
      'Native clients require X-KF-Client: mobile with Authorization Bearer and no cookies or Origin. ' +
      description,
    security: coreSecurity,
  };
}

export const wrap = <T>(data: T, requestId: string) => ({ data, meta: { requestId } });

export const addressInput = z.strictObject({
  purpose: boundedText(40),
  addressText: boundedText(500),
  isDefault: z.boolean().default(false),
});

export const addressDto = z.strictObject({
  id: identifier,
  purpose: z.string(),
  addressText: z.string(),
  isDefault: z.boolean(),
  archivedAt: z.iso.datetime().nullable(),
});

export const partyListItemDto = z.strictObject({
  id: identifier,
  kind: partyKind,
  code: z.string(),
  name: z.string(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  assignedToId: identifier.nullable(),
  archivedAt: z.iso.datetime().nullable(),
  version: z.int(),
});

export const partyDto = partyListItemDto.extend({
  addresses: z.array(addressDto),
  balance: z.strictObject({
    receivable: z.string(),
    payable: z.string(),
    advance: z.string(),
    netPosition: z.string(),
  }),
});

export const accountDto = z.strictObject({
  id: identifier,
  code: z.string(),
  name: z.string(),
  kind: accountKind,
  control: controlKind,
  system: z.boolean(),
  archivedAt: z.iso.datetime().nullable(),
});

export const paymentMethodDto = z.strictObject({
  id: identifier,
  name: z.string(),
  accountId: identifier,
  accountCode: z.string(),
  accountName: z.string(),
  archivedAt: z.iso.datetime().nullable(),
});

export const expenseCategoryDto = paymentMethodDto;

export const initializeDto = z.strictObject({
  accountsCreated: z.int(),
  paymentMethodsCreated: z.int(),
  expenseCategoriesCreated: z.int(),
  documentSeriesCreated: z.int(),
});

export const journalLineDto = z.strictObject({
  id: identifier,
  lineNo: z.int(),
  accountId: identifier,
  accountCode: z.string(),
  accountName: z.string(),
  partyId: identifier.nullable(),
  side: sideEnum,
  amount: z.string(),
});

export const journalDto = z.strictObject({
  id: identifier,
  bookDate: z.iso.date(),
  currency: z.literal('PKR'),
  description: z.string(),
  status: z.literal('POSTED'),
  reverseOfId: identifier.nullable(),
  reason: z.string().nullable(),
  reversedById: identifier.nullable(),
  createdAt: z.iso.datetime(),
  sourceType: sourceTypeEnum,
  sourceId: identifier.nullable(),
  totalDebit: z.string(),
  totalCredit: z.string(),
  lines: z.array(journalLineDto),
});

export const ledgerLineItemDto = z.strictObject({
  id: identifier,
  journalId: identifier,
  bookDate: z.iso.date(),
  lineNo: z.int(),
  description: z.string(),
  accountId: identifier,
  accountCode: z.string(),
  accountName: z.string(),
  partyId: identifier.nullable(),
  side: sideEnum,
  amount: z.string(),
  createdAt: z.iso.datetime(),
  isReversal: z.boolean(),
});

export const transactionSummaryDto = z.strictObject({
  id: identifier,
  bookDate: z.iso.date(),
  currency: z.literal('PKR'),
  description: z.string(),
  sourceType: sourceTypeEnum,
  sourceId: identifier.nullable(),
  reverseOfId: identifier.nullable(),
  reversedById: identifier.nullable(),
  amount: z.string(),
  createdAt: z.iso.datetime(),
});

export const operationOutcomeDto = z.strictObject({
  operation: z.string(),
  key: z.string(),
  status: z.literal('COMPLETED'),
  intentId: identifier,
  resource: z.string(),
  resourceId: identifier,
  completedAt: z.iso.datetime(),
});

export const reversalBody = z.strictObject({
  bookDate: bookDateSchema,
  reason: boundedText(500),
});

export const invoiceLineInput = z.strictObject({
  description: boundedText(300),
  quantity: quantitySchema,
  unitPrice: unitPriceSchema,
  discount: moneyNonNegSchema.optional(),
  tax: moneyNonNegSchema.optional(),
  taxRate: taxRateSchema.optional(),
});

export const invoiceDto = z.strictObject({
  id: identifier,
  partyId: identifier,
  creatorId: identifier,
  journalId: identifier.nullable(),
  seriesPrefix: z.string().nullable(),
  number: z.string().nullable(),
  formattedNumber: z.string().nullable(),
  bookDate: z.iso.date(),
  dueDate: z.iso.date().nullable(),
  currency: z.literal('PKR'),
  customerSnapshot: z.string().nullable(),
  billingAddress: z.string().nullable(),
  subtotal: z.string(),
  discountTotal: z.string(),
  taxTotal: z.string(),
  total: z.string(),
  allocatedTotal: z.string(),
  outstanding: z.string(),
  status: invoiceStatusEnum,
  overdue: z.boolean(),
  version: z.int(),
  issuedAt: z.iso.datetime().nullable(),
  lines: z.array(
    z.strictObject({
      id: identifier,
      lineNo: z.int(),
      description: z.string(),
      quantity: z.string(),
      unitPrice: z.string(),
      discount: z.string(),
      tax: z.string(),
      lineTotal: z.string(),
    }),
  ),
  allocations: z.array(
    z.strictObject({
      id: identifier,
      paymentId: identifier,
      journalId: identifier,
      undoOfId: identifier.nullable(),
      amount: z.string(),
    }),
  ),
});

export const allocationTargetInput = z.strictObject({
  invoiceId: identifier.optional(),
  expenseId: identifier.optional(),
  amount: moneyPositiveSchema,
});

export const paymentDto = z.strictObject({
  id: identifier,
  partyId: identifier,
  methodId: identifier,
  methodName: z.string(),
  journalId: identifier,
  direction: directionEnum,
  bookDate: z.iso.date(),
  currency: z.literal('PKR'),
  amount: z.string(),
  allocatedTotal: z.string(),
  unappliedAmount: z.string(),
  reference: z.string().nullable(),
  reversed: z.boolean(),
  reversedById: identifier.nullable(),
  allocations: z.array(
    z.strictObject({
      id: identifier,
      invoiceId: identifier.nullable(),
      expenseId: identifier.nullable(),
      journalId: identifier,
      undoOfId: identifier.nullable(),
      amount: z.string(),
    }),
  ),
});

export const expenseDto = z.strictObject({
  id: identifier,
  categoryId: identifier,
  categoryName: z.string(),
  creatorId: identifier,
  supplierId: identifier.nullable(),
  methodId: identifier.nullable(),
  journalId: identifier.nullable(),
  bookDate: z.iso.date(),
  currency: z.literal('PKR'),
  amount: z.string(),
  description: z.string(),
  settlementType: expenseSettlementEnum,
  status: expenseStatusEnum,
  allocatedTotal: z.string(),
  outstanding: z.string(),
  version: z.int(),
});

export const partyStatementDto = z.strictObject({
  party: z.strictObject({
    id: identifier,
    kind: partyKind,
    code: z.string(),
    name: z.string(),
    archivedAt: z.iso.datetime().nullable(),
  }),
  currency: z.literal('PKR'),
  from: z.iso.date(),
  to: z.iso.date(),
  openingBalance: z.string(),
  openingAdvance: z.string(),
  closingBalance: z.string(),
  closingAdvance: z.string(),
  closingNetPosition: z.string(),
  lines: z.array(
    z.strictObject({
      journalId: identifier,
      bookDate: z.iso.date(),
      description: z.string(),
      accountCode: z.string(),
      control: controlKind,
      side: sideEnum,
      debit: z.string(),
      credit: z.string(),
      runningBalance: z.string(),
      runningAdvance: z.string(),
      isReversal: z.boolean(),
    }),
  ),
});

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const reportResultDto = z.strictObject({
  kind: reportKindEnum,
  currency: z.literal('PKR'),
  from: z.iso.date().nullable(),
  to: z.iso.date(),
  asOf: z.iso.datetime(),
  summary: z.record(z.string(), scalar),
  rows: z.array(z.record(z.string(), scalar)),
});

export const dashboardDto = z.strictObject({
  currency: z.literal('PKR'),
  timezone: z.string(),
  today: z.iso.date(),
  from: z.iso.date(),
  to: z.iso.date(),
  asOf: z.iso.datetime(),
  totalReceivables: z.string(),
  totalPayables: z.string(),
  customerAdvances: z.string(),
  supplierAdvances: z.string(),
  cashBalance: z.string(),
  bankBalance: z.string(),
  periodIncome: z.string(),
  periodExpenses: z.string(),
  periodOperatingResult: z.string(),
  periodNetCashFlow: z.string(),
  todaySales: z.string(),
  todayCollections: z.string(),
  todayDisbursements: z.string(),
  todayExpenses: z.string(),
  invoiceSummary: z.strictObject({
    draftCount: z.int(),
    openCount: z.int(),
    overdueCount: z.int(),
    paidCount: z.int(),
    cancelledCount: z.int(),
    openOutstanding: z.string(),
  }),
  recentTransactions: z.array(
    z.strictObject({
      id: identifier,
      bookDate: z.iso.date(),
      description: z.string(),
      amount: z.string(),
      isReversal: z.boolean(),
    }),
  ),
});

export const partyCreateBody = z.strictObject({
  code: boundedText(40),
  name: boundedText(160),
  phone: boundedText(40).nullable().optional(),
  email: boundedText(254).nullable().optional(),
  assignedToId: identifier.nullable().optional(),
  addresses: z.array(addressInput).max(20).optional(),
});

export const partyUpdateBody = z.strictObject({
  version: z.int().positive().max(2147483647),
  name: boundedText(160).optional(),
  phone: boundedText(40).nullable().optional(),
  email: boundedText(254).nullable().optional(),
  assignedToId: identifier.nullable().optional(),
  addresses: z.array(addressInput).max(20).optional(),
});
