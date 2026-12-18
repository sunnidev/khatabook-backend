// Phase 09 routes: Customers, Suppliers, Accounts, Methods/Categories, Ledger, Transactions (27 ops).
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Config } from '../../config/env.ts';
import { collection, pageResult, paginated, resource } from '../../shared/responses.ts';
import { boundedText, identifier } from '../../shared/validation.ts';
import { bookDateSchema, moneyPositiveSchema } from '../accounting/money.ts';
import {
  createAccount,
  createExpenseCategory,
  createPaymentMethod,
  initializeAccounting,
  listAccounts,
  listExpenseCategories,
  listPaymentMethods,
  updateAccount,
} from '../accounts/service.ts';
import type { AuthGateway } from '../auth/routes.ts';
import { listLedger, postLedgerEntry } from '../ledger/service.ts';
import {
  archiveParty,
  createParty,
  getParty,
  listParties,
  updateParty,
  type PartyKind,
} from '../parties/service.ts';
import { getPartyStatement } from '../reports/service.ts';
import { idempotencyKeySchema, parseIdempotencyKey } from '../tenants/context.ts';
import {
  getOperationOutcome,
  getTransaction,
  listTransactions,
  postTransaction,
  reverseTransaction,
} from '../transactions/service.ts';
import { registerDocumentAndReportRoutes } from './documents-routes.ts';
import {
  accountDto,
  accountKind,
  boolQuery,
  controlKind,
  coreErrors,
  coreMeta,
  empty,
  expenseCategoryDto,
  initializeDto,
  journalDto,
  ledgerLineItemDto,
  limitQuery,
  operationOutcomeDto,
  pageQuery,
  partyCreateBody,
  partyDto,
  partyListItemDto,
  partyStatementDto,
  partyUpdateBody,
  paymentMethodDto,
  reversalBody,
  sideEnum,
  sortOrderQuery,
  sourceTypeEnum,
  tenantItemParams,
  tenantParams,
  transactionSummaryDto,
  wrap,
} from './schemas.ts';

function registerPartyRoutes(
  app: FastifyInstance,
  auth: AuthGateway,
  kind: PartyKind,
  segment: 'customers' | 'suppliers',
  tag: string,
  ids: { list: string; create: string; get: string; update: string; archive: string; stmt: string },
) {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const base = `/api/v1/tenants/:tenantId/${segment}`;
  const perm = segment;

  api.get(
    base,
    {
      schema: {
        ...coreMeta(tag, `List ${segment} (${ids.list})`, `${perm}.read`),
        params: tenantParams,
        querystring: z.strictObject({
          page: pageQuery,
          limit: limitQuery,
          search: boundedText(100).optional(),
          sortBy: z.enum(['name', 'code', 'id']).default('name'),
          sortOrder: z.enum(['asc', 'desc']).default('asc'),
          includeArchived: boolQuery,
        }),
        response: { 200: paginated(partyListItemDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const { items, total } = await listParties(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        kind,
        req.query,
      );
      return pageResult(items, req.id, req.query, total);
    },
  );

  api.post(
    base,
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta(tag, `Create ${kind.toLowerCase()} (${ids.create})`, `${perm}.create`),
        params: tenantParams,
        querystring: empty,
        body: partyCreateBody,
        response: { 200: resource(partyDto), 201: resource(partyDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { party, replayed } = await createParty(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        kind,
        key,
        req.body,
      );
      if (replayed) {
        return reply.code(200).header('idempotency-replayed', 'true').send(wrap(party, req.id));
      }
      return reply
        .code(201)
        .header('location', `/api/v1/tenants/${req.params.tenantId}/${segment}/${party.id}`)
        .send(wrap(party, req.id));
    },
  );

  api.get(
    `${base}/:id`,
    {
      schema: {
        ...coreMeta(tag, `Get ${kind.toLowerCase()} detail (${ids.get})`, `${perm}.read`),
        params: tenantItemParams,
        querystring: empty,
        response: { 200: resource(partyDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const party = await getParty(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        kind,
        req.params.id,
      );
      return wrap(party, req.id);
    },
  );

  api.patch(
    `${base}/:id`,
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta(tag, `Update ${kind.toLowerCase()} (${ids.update})`, `${perm}.update`),
        params: tenantItemParams,
        querystring: empty,
        body: partyUpdateBody,
        response: { 200: resource(partyDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const party = await updateParty(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        kind,
        req.params.id,
        req.body,
      );
      return wrap(party, req.id);
    },
  );

  api.post(
    `${base}/:id/archive`,
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta(tag, `Archive ${kind.toLowerCase()} (${ids.archive})`, `${perm}.archive`),
        params: tenantItemParams,
        querystring: empty,
        response: { 200: resource(partyDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { party, replayed } = await archiveParty(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        kind,
        req.params.id,
        key,
      );
      if (replayed) reply.header('idempotency-replayed', 'true');
      return wrap(party, req.id);
    },
  );

  api.get(
    `${base}/:id/statement`,
    {
      schema: {
        ...coreMeta(
          tag,
          `Get ${kind.toLowerCase()} statement (${ids.stmt})`,
          `${perm}.read + ledger.read`,
        ),
        params: tenantItemParams,
        querystring: z.strictObject({
          from: bookDateSchema.optional(),
          to: bookDateSchema.optional(),
        }),
        response: { 200: resource(partyStatementDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const stmt = await getPartyStatement(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        kind,
        req.params.id,
        req.query,
      );
      return wrap(stmt, req.id);
    },
  );
}

export function coreBusinessRoutes(app: FastifyInstance, config: Config, auth: AuthGateway) {
  if (!config.auth) return;
  const api = app.withTypeProvider<ZodTypeProvider>();

  // Customers (6: API-027..032) & Suppliers (6: API-033..038)
  registerPartyRoutes(app, auth, 'CUSTOMER', 'customers', 'Customers', {
    list: 'API-027',
    create: 'API-028',
    get: 'API-029',
    update: 'API-030',
    archive: 'API-031',
    stmt: 'API-032',
  });
  registerPartyRoutes(app, auth, 'SUPPLIER', 'suppliers', 'Suppliers', {
    list: 'API-033',
    create: 'API-034',
    get: 'API-035',
    update: 'API-036',
    archive: 'API-037',
    stmt: 'API-038',
  });

  // Accounts, init, payment methods, expense categories (8: API-039, P09-01..07)
  api.get(
    '/api/v1/tenants/:tenantId/accounts',
    {
      schema: {
        ...coreMeta('Accounts', 'List chart of accounts (API-039)', 'ledger.read'),
        params: tenantParams,
        querystring: z.strictObject({
          kind: accountKind.optional(),
          control: controlKind.optional(),
          includeArchived: boolQuery,
        }),
        response: { 200: collection(accountDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await listAccounts(app.database, req.params.tenantId, principal, req.id, req.query),
        req.id,
      );
    },
  );

  api.post(
    '/api/v1/tenants/:tenantId/accounts',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Accounts', 'Create custom tenant account (P09-01)', 'ledger.post'),
        params: tenantParams,
        querystring: empty,
        body: z.strictObject({
          code: z
            .string()
            .trim()
            .regex(/^[A-Za-z0-9._-]{1,32}$/),
          name: boundedText(120),
          kind: accountKind,
          control: controlKind.default('GENERAL'),
        }),
        response: { 200: resource(accountDto), 201: resource(accountDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { account, replayed } = await createAccount(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        key,
        req.body,
      );
      if (replayed) {
        return reply.code(200).header('idempotency-replayed', 'true').send(wrap(account, req.id));
      }
      return reply
        .code(201)
        .header('location', `/api/v1/tenants/${req.params.tenantId}/accounts`)
        .send(wrap(account, req.id));
    },
  );

  api.patch(
    '/api/v1/tenants/:tenantId/accounts/:id',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Accounts', 'Rename or archive custom account (P09-02)', 'ledger.post'),
        params: tenantItemParams,
        querystring: empty,
        body: z.strictObject({
          name: boundedText(120).optional(),
          archived: z.boolean().optional(),
        }),
        response: { 200: resource(accountDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await updateAccount(
          app.database,
          req.params.tenantId,
          principal,
          req.id,
          req.params.id,
          req.body,
        ),
        req.id,
      );
    },
  );

  api.post(
    '/api/v1/tenants/:tenantId/accounting/initialize',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta(
          'Accounts',
          'Idempotently initialize default CoA, methods, categories & series (P09-03)',
          'business.update',
        ),
        params: tenantParams,
        querystring: empty,
        response: { 200: resource(initializeDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await initializeAccounting(app.database, req.params.tenantId, principal, req.id),
        req.id,
      );
    },
  );

  api.get(
    '/api/v1/tenants/:tenantId/payment-methods',
    {
      schema: {
        ...coreMeta(
          'Accounts',
          'List payment methods (P09-04)',
          'any of payments.read, expenses.read, ledger.read',
        ),
        params: tenantParams,
        querystring: z.strictObject({ includeArchived: boolQuery }),
        response: { 200: collection(paymentMethodDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await listPaymentMethods(
          app.database,
          req.params.tenantId,
          principal,
          req.id,
          req.query.includeArchived,
        ),
        req.id,
      );
    },
  );

  api.post(
    '/api/v1/tenants/:tenantId/payment-methods',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Accounts', 'Create payment method (P09-05)', 'business.update'),
        params: tenantParams,
        querystring: empty,
        body: z.strictObject({ name: boundedText(80), accountId: identifier }),
        response: {
          200: resource(paymentMethodDto),
          201: resource(paymentMethodDto),
          ...coreErrors,
        },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { paymentMethod, replayed } = await createPaymentMethod(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        key,
        req.body,
      );
      if (replayed) {
        return reply
          .code(200)
          .header('idempotency-replayed', 'true')
          .send(wrap(paymentMethod, req.id));
      }
      return reply
        .code(201)
        .header('location', `/api/v1/tenants/${req.params.tenantId}/payment-methods`)
        .send(wrap(paymentMethod, req.id));
    },
  );

  api.get(
    '/api/v1/tenants/:tenantId/expense-categories',
    {
      schema: {
        ...coreMeta('Accounts', 'List expense categories (P09-06)', 'expenses.read'),
        params: tenantParams,
        querystring: z.strictObject({ includeArchived: boolQuery }),
        response: { 200: collection(expenseCategoryDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await listExpenseCategories(
          app.database,
          req.params.tenantId,
          principal,
          req.id,
          req.query.includeArchived,
        ),
        req.id,
      );
    },
  );

  api.post(
    '/api/v1/tenants/:tenantId/expense-categories',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Accounts', 'Create expense category (P09-07)', 'business.update'),
        params: tenantParams,
        querystring: empty,
        body: z.strictObject({ name: boundedText(80), accountId: identifier }),
        response: {
          200: resource(expenseCategoryDto),
          201: resource(expenseCategoryDto),
          ...coreErrors,
        },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { expenseCategory, replayed } = await createExpenseCategory(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        key,
        req.body,
      );
      if (replayed) {
        return reply
          .code(200)
          .header('idempotency-replayed', 'true')
          .send(wrap(expenseCategory, req.id));
      }
      return reply
        .code(201)
        .header('location', `/api/v1/tenants/${req.params.tenantId}/expense-categories`)
        .send(wrap(expenseCategory, req.id));
    },
  );

  // Ledger (2: API-040, API-041)
  api.post(
    '/api/v1/tenants/:tenantId/ledger/entries',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta(
          'Ledger',
          'Post opening balance, Khata or manual journal (API-040)',
          'ledger.post',
        ),
        params: tenantParams,
        querystring: empty,
        body: z.discriminatedUnion('kind', [
          z.strictObject({
            kind: z.literal('OPENING'),
            bookDate: bookDateSchema,
            description: boundedText(300),
            partyId: identifier.optional(),
            accountId: identifier.optional(),
            side: sideEnum,
            amount: moneyPositiveSchema,
          }),
          z.strictObject({
            kind: z.literal('KHATA'),
            bookDate: bookDateSchema,
            description: boundedText(300),
            partyId: identifier,
            counterAccountId: identifier,
            side: sideEnum,
            amount: moneyPositiveSchema,
          }),
          z.strictObject({
            kind: z.literal('MANUAL'),
            bookDate: bookDateSchema,
            description: boundedText(300),
            lines: z
              .array(
                z.strictObject({
                  accountId: identifier,
                  partyId: identifier.nullable().optional(),
                  side: sideEnum,
                  amount: moneyPositiveSchema,
                }),
              )
              .min(2)
              .max(100),
          }),
        ]),
        response: { 200: resource(journalDto), 201: resource(journalDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { journal, replayed } = await postLedgerEntry(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        key,
        req.body,
      );
      if (replayed) {
        return reply.code(200).header('idempotency-replayed', 'true').send(wrap(journal, req.id));
      }
      return reply
        .code(201)
        .header('location', `/api/v1/tenants/${req.params.tenantId}/transactions/${journal.id}`)
        .send(wrap(journal, req.id));
    },
  );

  api.get(
    '/api/v1/tenants/:tenantId/ledger',
    {
      schema: {
        ...coreMeta('Ledger', 'List posted ledger lines (API-041)', 'ledger.read'),
        params: tenantParams,
        querystring: z.strictObject({
          page: pageQuery,
          limit: limitQuery,
          accountId: identifier.optional(),
          partyId: identifier.optional(),
          from: bookDateSchema.optional(),
          to: bookDateSchema.optional(),
          sortOrder: sortOrderQuery,
        }),
        response: { 200: paginated(ledgerLineItemDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const { items, total } = await listLedger(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.query,
      );
      return pageResult(items, req.id, req.query, total);
    },
  );

  // Transactions (5: API-042..046)
  api.post(
    '/api/v1/tenants/:tenantId/transactions',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta(
          'Transactions',
          'Post direct categorized transaction (API-042)',
          'transactions.post (+ source permission)',
        ),
        params: tenantParams,
        querystring: empty,
        body: z.discriminatedUnion('kind', [
          z.strictObject({
            kind: z.literal('TRANSFER'),
            bookDate: bookDateSchema,
            description: boundedText(300),
            fromAccountId: identifier,
            toAccountId: identifier,
            amount: moneyPositiveSchema,
          }),
          z.strictObject({
            kind: z.literal('INCOME'),
            bookDate: bookDateSchema,
            description: boundedText(300),
            cashAccountId: identifier,
            incomeAccountId: identifier,
            amount: moneyPositiveSchema,
          }),
          z.strictObject({
            kind: z.literal('EXPENSE'),
            bookDate: bookDateSchema,
            description: boundedText(300),
            cashAccountId: identifier,
            expenseAccountId: identifier,
            amount: moneyPositiveSchema,
          }),
          z.strictObject({
            kind: z.literal('ADJUSTMENT'),
            bookDate: bookDateSchema,
            description: boundedText(300),
            debitAccountId: identifier,
            creditAccountId: identifier,
            amount: moneyPositiveSchema,
          }),
        ]),
        response: { 200: resource(journalDto), 201: resource(journalDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { transaction, replayed } = await postTransaction(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        key,
        req.body,
      );
      if (replayed) {
        return reply
          .code(200)
          .header('idempotency-replayed', 'true')
          .send(wrap(transaction, req.id));
      }
      return reply
        .code(201)
        .header('location', `/api/v1/tenants/${req.params.tenantId}/transactions/${transaction.id}`)
        .send(wrap(transaction, req.id));
    },
  );

  api.get(
    '/api/v1/tenants/:tenantId/transactions',
    {
      schema: {
        ...coreMeta(
          'Transactions',
          'List unified posted transactions (API-043)',
          'transactions.read',
        ),
        params: tenantParams,
        querystring: z.strictObject({
          page: pageQuery,
          limit: limitQuery,
          from: bookDateSchema.optional(),
          to: bookDateSchema.optional(),
          partyId: identifier.optional(),
          search: boundedText(100).optional(),
          sourceType: sourceTypeEnum.optional(),
          sortOrder: sortOrderQuery,
        }),
        response: { 200: paginated(transactionSummaryDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const { items, total } = await listTransactions(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.query,
      );
      return pageResult(items, req.id, req.query, total);
    },
  );

  api.get(
    '/api/v1/tenants/:tenantId/transactions/:id',
    {
      schema: {
        ...coreMeta(
          'Transactions',
          'Get transaction detail & links (API-044)',
          'transactions.read',
        ),
        params: tenantItemParams,
        querystring: empty,
        response: { 200: resource(journalDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await getTransaction(app.database, req.params.tenantId, principal, req.id, req.params.id),
        req.id,
      );
    },
  );

  api.post(
    '/api/v1/tenants/:tenantId/transactions/:id/reversals',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Transactions', 'Reverse posted transaction (API-045)', 'source.reverse'),
        params: tenantItemParams,
        querystring: empty,
        body: reversalBody,
        response: { 200: resource(journalDto), 201: resource(journalDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { journal, replayed } = await reverseTransaction(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.params.id,
        key,
        req.body,
      );
      if (replayed) {
        return reply.code(200).header('idempotency-replayed', 'true').send(wrap(journal, req.id));
      }
      return reply
        .code(201)
        .header('location', `/api/v1/tenants/${req.params.tenantId}/transactions/${journal.id}`)
        .send(wrap(journal, req.id));
    },
  );

  api.get(
    '/api/v1/tenants/:tenantId/operations/:operation/:key',
    {
      schema: {
        ...coreMeta(
          'Transactions',
          'Lookup own durable operation intent outcome (API-046)',
          'source.readOwnOutcome',
        ),
        params: z.strictObject({
          tenantId: identifier,
          operation: z.string().regex(/^[a-z-]+\.[a-zA-Z]+$/),
          key: idempotencyKeySchema,
        }),
        querystring: empty,
        response: { 200: resource(operationOutcomeDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await getOperationOutcome(
          app.database,
          req.params.tenantId,
          principal,
          req.id,
          req.params.operation,
          req.params.key,
        ),
        req.id,
      );
    },
  );

  // Invoices, Payments, Expenses, Dashboard & Reports (20 ops)
  registerDocumentAndReportRoutes(app, auth);
}
