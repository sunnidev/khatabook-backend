// Phase 09 routes: Invoices (7), Payments (5), Expenses (6), Dashboard (1), Reports (1) = 20 ops.
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { pageResult, paginated, resource } from '../../shared/responses.ts';
import { boundedText, identifier, positiveInteger } from '../../shared/validation.ts';
import { bookDateSchema, moneyPositiveSchema } from '../accounting/money.ts';
import type { AuthGateway } from '../auth/routes.ts';
import { getDashboard } from '../dashboard/service.ts';
import {
  createExpense,
  getExpense,
  listExpenses,
  postExpense,
  reverseExpense,
  updateExpense,
} from '../expenses/service.ts';
import {
  cancelInvoice,
  createInvoice,
  deleteInvoiceDraft,
  getInvoice,
  issueInvoice,
  listInvoices,
  updateInvoice,
} from '../invoices/service.ts';
import {
  allocatePayment,
  getPayment,
  listPayments,
  recordPayment,
  reversePayment,
} from '../payments/service.ts';
import { getReport } from '../reports/service.ts';
import { parseIdempotencyKey, versionSchema } from '../tenants/context.ts';
import {
  allocationTargetInput,
  boolQuery,
  coreErrors,
  coreMeta,
  dashboardDto,
  directionEnum,
  empty,
  expenseDto,
  expenseSettlementEnum,
  invoiceDto,
  invoiceLineInput,
  invoiceStatusEnum,
  journalDto,
  limitQuery,
  pageQuery,
  paymentDto,
  reportKindEnum,
  reportResultDto,
  reversalBody,
  sortOrderQuery,
  tenantItemParams,
  tenantParams,
  wrap,
} from './schemas.ts';

export function registerDocumentAndReportRoutes(app: FastifyInstance, auth: AuthGateway) {
  const api = app.withTypeProvider<ZodTypeProvider>();

  // Invoices (7: API-047..053)
  api.post(
    '/api/v1/tenants/:tenantId/invoices',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Invoices', 'Create sales invoice draft (API-047)', 'invoices.create'),
        params: tenantParams,
        querystring: empty,
        body: z.strictObject({
          partyId: identifier,
          bookDate: bookDateSchema,
          dueDate: bookDateSchema.nullable().optional(),
          billingAddress: boundedText(500).nullable().optional(),
          currency: z.literal('PKR').optional(),
          lines: z.array(invoiceLineInput).min(1).max(200),
        }),
        response: { 200: resource(invoiceDto), 201: resource(invoiceDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { invoice, replayed } = await createInvoice(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        key,
        req.body,
      );
      if (replayed) {
        return reply.code(200).header('idempotency-replayed', 'true').send(wrap(invoice, req.id));
      }
      return reply
        .code(201)
        .header('location', `/api/v1/tenants/${req.params.tenantId}/invoices/${invoice.id}`)
        .send(wrap(invoice, req.id));
    },
  );

  api.patch(
    '/api/v1/tenants/:tenantId/invoices/:id',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Invoices', 'Update sales invoice draft (API-048)', 'invoices.update'),
        params: tenantItemParams,
        querystring: empty,
        body: z.strictObject({
          version: versionSchema,
          partyId: identifier.optional(),
          bookDate: bookDateSchema.optional(),
          dueDate: bookDateSchema.nullable().optional(),
          billingAddress: boundedText(500).nullable().optional(),
          lines: z.array(invoiceLineInput).min(1).max(200).optional(),
        }),
        response: { 200: resource(invoiceDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await updateInvoice(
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

  api.delete(
    '/api/v1/tenants/:tenantId/invoices/:id',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Invoices', 'Delete unposted invoice draft (API-049)', 'invoices.deleteDraft'),
        params: tenantItemParams,
        querystring: z.strictObject({ version: positiveInteger }),
        response: {
          200: resource(z.strictObject({ id: identifier, deleted: z.literal(true) })),
          ...coreErrors,
        },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await deleteInvoiceDraft(
          app.database,
          req.params.tenantId,
          principal,
          req.id,
          req.params.id,
          req.query.version,
        ),
        req.id,
      );
    },
  );

  api.post(
    '/api/v1/tenants/:tenantId/invoices/:id/issue',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Invoices', 'Issue sales invoice (API-050)', 'invoices.issue'),
        params: tenantItemParams,
        querystring: empty,
        body: z.strictObject({ version: versionSchema }),
        response: { 200: resource(invoiceDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { invoice, replayed } = await issueInvoice(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.params.id,
        key,
        req.body,
      );
      if (replayed) {
        return reply.code(200).header('idempotency-replayed', 'true').send(wrap(invoice, req.id));
      }
      return reply
        .code(200)
        .header('location', `/api/v1/tenants/${req.params.tenantId}/invoices/${invoice.id}`)
        .send(wrap(invoice, req.id));
    },
  );

  api.get(
    '/api/v1/tenants/:tenantId/invoices',
    {
      schema: {
        ...coreMeta('Invoices', 'List sales invoices (API-051)', 'invoices.read'),
        params: tenantParams,
        querystring: z.strictObject({
          page: pageQuery,
          limit: limitQuery,
          partyId: identifier.optional(),
          status: invoiceStatusEnum.optional(),
          overdueOnly: boolQuery,
          from: bookDateSchema.optional(),
          to: bookDateSchema.optional(),
          sortOrder: sortOrderQuery,
        }),
        response: { 200: paginated(invoiceDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const { items, total } = await listInvoices(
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
    '/api/v1/tenants/:tenantId/invoices/:id',
    {
      schema: {
        ...coreMeta('Invoices', 'Get sales invoice detail (API-052)', 'invoices.read'),
        params: tenantItemParams,
        querystring: empty,
        response: { 200: resource(invoiceDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await getInvoice(app.database, req.params.tenantId, principal, req.id, req.params.id),
        req.id,
      );
    },
  );

  api.post(
    '/api/v1/tenants/:tenantId/invoices/:id/cancellations',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Invoices', 'Cancel issued sales invoice (API-053)', 'invoices.reverse'),
        params: tenantItemParams,
        querystring: empty,
        body: reversalBody,
        response: { 200: resource(journalDto), 201: resource(journalDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { journal, replayed } = await cancelInvoice(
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

  // Payments (5: API-056..060)
  api.get(
    '/api/v1/tenants/:tenantId/payments',
    {
      schema: {
        ...coreMeta('Payments', 'List payments (API-056)', 'payments.read'),
        params: tenantParams,
        querystring: z.strictObject({
          page: pageQuery,
          limit: limitQuery,
          partyId: identifier.optional(),
          direction: directionEnum.optional(),
          from: bookDateSchema.optional(),
          to: bookDateSchema.optional(),
          sortOrder: sortOrderQuery,
        }),
        response: { 200: paginated(paymentDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const { items, total } = await listPayments(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.query,
      );
      return pageResult(items, req.id, req.query, total);
    },
  );

  api.post(
    '/api/v1/tenants/:tenantId/payments',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta(
          'Payments',
          'Record customer collection or supplier disbursement (API-057)',
          'payments.record (+ payments.allocate when allocations provided)',
        ),
        params: tenantParams,
        querystring: empty,
        body: z.strictObject({
          partyId: identifier,
          methodId: identifier,
          direction: directionEnum,
          bookDate: bookDateSchema,
          amount: moneyPositiveSchema,
          reference: boundedText(120).nullable().optional(),
          currency: z.literal('PKR').optional(),
          allocations: z.array(allocationTargetInput).max(100).optional(),
        }),
        response: { 200: resource(paymentDto), 201: resource(paymentDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { payment, replayed } = await recordPayment(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        key,
        req.body,
      );
      if (replayed) {
        return reply.code(200).header('idempotency-replayed', 'true').send(wrap(payment, req.id));
      }
      return reply
        .code(201)
        .header('location', `/api/v1/tenants/${req.params.tenantId}/payments/${payment.id}`)
        .send(wrap(payment, req.id));
    },
  );

  api.post(
    '/api/v1/tenants/:tenantId/payments/:id/allocations',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta(
          'Payments',
          'Apply unapplied advance via zero-cash reclassification (API-058)',
          'payments.allocate',
        ),
        params: tenantItemParams,
        querystring: empty,
        body: z.strictObject({
          bookDate: bookDateSchema,
          allocations: z.array(allocationTargetInput).min(1).max(100),
        }),
        response: {
          200: resource(z.strictObject({ journal: journalDto, payment: paymentDto })),
          201: resource(z.strictObject({ journal: journalDto, payment: paymentDto })),
          ...coreErrors,
        },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { journal, payment, replayed } = await allocatePayment(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.params.id,
        key,
        req.body,
      );
      if (replayed) {
        return reply
          .code(200)
          .header('idempotency-replayed', 'true')
          .send(wrap({ journal, payment }, req.id));
      }
      return reply
        .code(201)
        .header('location', `/api/v1/tenants/${req.params.tenantId}/transactions/${journal.id}`)
        .send(wrap({ journal, payment }, req.id));
    },
  );

  api.get(
    '/api/v1/tenants/:tenantId/payments/:id',
    {
      schema: {
        ...coreMeta('Payments', 'Get payment detail (API-059)', 'payments.read'),
        params: tenantItemParams,
        querystring: empty,
        response: { 200: resource(paymentDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await getPayment(app.database, req.params.tenantId, principal, req.id, req.params.id),
        req.id,
      );
    },
  );

  api.post(
    '/api/v1/tenants/:tenantId/payments/:id/reversals',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Payments', 'Reverse posted payment (API-060)', 'payments.reverse'),
        params: tenantItemParams,
        querystring: empty,
        body: reversalBody,
        response: { 200: resource(journalDto), 201: resource(journalDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { journal, replayed } = await reversePayment(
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

  // Expenses & supplier credit bills (6: API-061..064, P09-08, P09-09)
  api.get(
    '/api/v1/tenants/:tenantId/expenses',
    {
      schema: {
        ...coreMeta('Expenses', 'List expenses & credit supplier bills (API-061)', 'expenses.read'),
        params: tenantParams,
        querystring: z.strictObject({
          page: pageQuery,
          limit: limitQuery,
          categoryId: identifier.optional(),
          supplierId: identifier.optional(),
          settlementType: expenseSettlementEnum.optional(),
          from: bookDateSchema.optional(),
          to: bookDateSchema.optional(),
          sortOrder: sortOrderQuery,
        }),
        response: { 200: paginated(expenseDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const { items, total } = await listExpenses(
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
    '/api/v1/tenants/:tenantId/expenses/:id',
    {
      schema: {
        ...coreMeta('Expenses', 'Get expense / supplier bill detail (P09-08)', 'expenses.read'),
        params: tenantItemParams,
        querystring: empty,
        response: { 200: resource(expenseDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await getExpense(app.database, req.params.tenantId, principal, req.id, req.params.id),
        req.id,
      );
    },
  );

  api.post(
    '/api/v1/tenants/:tenantId/expenses',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta(
          'Expenses',
          'Create expense or credit supplier bill draft (API-062)',
          'expenses.create',
        ),
        params: tenantParams,
        querystring: empty,
        body: z.strictObject({
          categoryId: identifier,
          supplierId: identifier.nullable().optional(),
          methodId: identifier.nullable().optional(),
          bookDate: bookDateSchema,
          amount: moneyPositiveSchema,
          description: boundedText(300),
          currency: z.literal('PKR').optional(),
        }),
        response: { 200: resource(expenseDto), 201: resource(expenseDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { expense, replayed } = await createExpense(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        key,
        req.body,
      );
      if (replayed) {
        return reply.code(200).header('idempotency-replayed', 'true').send(wrap(expense, req.id));
      }
      return reply
        .code(201)
        .header('location', `/api/v1/tenants/${req.params.tenantId}/expenses/${expense.id}`)
        .send(wrap(expense, req.id));
    },
  );

  api.patch(
    '/api/v1/tenants/:tenantId/expenses/:id',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Expenses', 'Update expense draft (API-063)', 'expenses.update'),
        params: tenantItemParams,
        querystring: empty,
        body: z.strictObject({
          version: versionSchema,
          categoryId: identifier.optional(),
          supplierId: identifier.nullable().optional(),
          methodId: identifier.nullable().optional(),
          bookDate: bookDateSchema.optional(),
          amount: moneyPositiveSchema.optional(),
          description: boundedText(300).optional(),
        }),
        response: { 200: resource(expenseDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await updateExpense(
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
    '/api/v1/tenants/:tenantId/expenses/:id/post',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta('Expenses', 'Post expense or credit supplier bill (API-064)', 'expenses.post'),
        params: tenantItemParams,
        querystring: empty,
        body: z.strictObject({ version: versionSchema }),
        response: { 200: resource(expenseDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { expense, replayed } = await postExpense(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.params.id,
        key,
        req.body,
      );
      if (replayed) reply.header('idempotency-replayed', 'true');
      return wrap(expense, req.id);
    },
  );

  api.post(
    '/api/v1/tenants/:tenantId/expenses/:id/reversals',
    {
      onRequest: auth.enforce,
      schema: {
        ...coreMeta(
          'Expenses',
          'Reverse posted expense or credit supplier bill (P09-09)',
          'ledger.reverse',
        ),
        params: tenantItemParams,
        querystring: empty,
        body: reversalBody,
        response: { 200: resource(journalDto), 201: resource(journalDto), ...coreErrors },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { journal, replayed } = await reverseExpense(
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

  // Dashboard (1: API-066) & Reports (1: API-068)
  api.get(
    '/api/v1/tenants/:tenantId/dashboard',
    {
      schema: {
        ...coreMeta('Reports', 'Get business dashboard summary (API-066)', 'dashboard.read'),
        params: tenantParams,
        querystring: z.strictObject({
          from: bookDateSchema.optional(),
          to: bookDateSchema.optional(),
        }),
        response: { 200: resource(dashboardDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await getDashboard(app.database, req.params.tenantId, principal, req.id, req.query),
        req.id,
      );
    },
  );

  api.get(
    '/api/v1/tenants/:tenantId/reports/:kind',
    {
      schema: {
        ...coreMeta('Reports', 'Run basic posted financial report (API-068)', 'reports.read'),
        params: z.strictObject({ tenantId: identifier, kind: reportKindEnum }),
        querystring: z.strictObject({
          from: bookDateSchema.optional(),
          to: bookDateSchema.optional(),
          asOf: bookDateSchema.optional(),
          accountId: identifier.optional(),
          partyId: identifier.optional(),
        }),
        response: { 200: resource(reportResultDto), ...coreErrors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await getReport(
          app.database,
          req.params.tenantId,
          principal,
          req.id,
          req.params.kind,
          req.query,
        ),
        req.id,
      );
    },
  );
}
