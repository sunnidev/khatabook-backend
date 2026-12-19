import fp from 'fastify-plugin';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import { isIP } from 'node:net';
import type { Config } from '../config/env.ts';
import { origin, limits } from '../config/security.ts';
import { problem } from '../shared/problems.ts';
import { registerQuota } from './quota.ts';

const headers = ['content-type', 'x-correlation-id'];
// Explicit narrow allowlist of non-auth same-origin browser mutation METHOD + path operations
// (10 inherited Phase 07-08 + 26 Phase 09 = 36 exact entries; zero wildcards).
const webMutationRoutes = new Set([
  'POST /api/v1/platform/sessions',
  'POST /api/v1/platform/sessions/refresh',
  'POST /api/v1/platform/sessions/step-up',
  'POST /api/v1/platform/logout',
  'DELETE /api/v1/platform/sessions/:id',
  'POST /api/v1/platform/tenants/:id/transitions',
  'PATCH /api/v1/platform/users/:id',
  'PATCH /api/v1/platform/roles/:id',
  'POST /api/v1/platform/announcements',
  'POST /api/v1/platform/announcements/:id/publish',
  'PATCH /api/v1/platform/settings',
  // Inherited Phase 07-08 (10)
  'DELETE /api/v1/me/sessions/:id',
  'POST /api/v1/me/invitations/accept',
  'POST /api/v1/tenants',
  'PATCH /api/v1/tenants/:tenantId/business',
  'POST /api/v1/tenants/:tenantId/invitations',
  'DELETE /api/v1/tenants/:tenantId/invitations/:id',
  'POST /api/v1/tenants/:tenantId/invitations/:id/resend',
  'PATCH /api/v1/tenants/:tenantId/members/:id',
  'POST /api/v1/tenants/:tenantId/roles',
  'PATCH /api/v1/tenants/:tenantId/roles/:id',
  // Phase 09 Core Business (26)
  'POST /api/v1/tenants/:tenantId/customers',
  'PATCH /api/v1/tenants/:tenantId/customers/:id',
  'POST /api/v1/tenants/:tenantId/customers/:id/archive',
  'POST /api/v1/tenants/:tenantId/suppliers',
  'PATCH /api/v1/tenants/:tenantId/suppliers/:id',
  'POST /api/v1/tenants/:tenantId/suppliers/:id/archive',
  'POST /api/v1/tenants/:tenantId/accounts',
  'PATCH /api/v1/tenants/:tenantId/accounts/:id',
  'POST /api/v1/tenants/:tenantId/accounting/initialize',
  'POST /api/v1/tenants/:tenantId/payment-methods',
  'POST /api/v1/tenants/:tenantId/expense-categories',
  'POST /api/v1/tenants/:tenantId/ledger/entries',
  'POST /api/v1/tenants/:tenantId/transactions',
  'POST /api/v1/tenants/:tenantId/transactions/:id/reversals',
  'POST /api/v1/tenants/:tenantId/invoices',
  'PATCH /api/v1/tenants/:tenantId/invoices/:id',
  'DELETE /api/v1/tenants/:tenantId/invoices/:id',
  'POST /api/v1/tenants/:tenantId/invoices/:id/issue',
  'POST /api/v1/tenants/:tenantId/invoices/:id/cancellations',
  'POST /api/v1/tenants/:tenantId/payments',
  'POST /api/v1/tenants/:tenantId/payments/:id/allocations',
  'POST /api/v1/tenants/:tenantId/payments/:id/reversals',
  'POST /api/v1/tenants/:tenantId/expenses',
  'PATCH /api/v1/tenants/:tenantId/expenses/:id',
  'POST /api/v1/tenants/:tenantId/expenses/:id/post',
  'POST /api/v1/tenants/:tenantId/expenses/:id/reversals',
]);
export const securityPlugin = fp<{ config: Config }>(
  async function security(app, { config: c }) {
    await app.register(helmet, {
      strictTransportSecurity: false,
      frameguard: { action: 'deny' },
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'none'"],
        },
      },
    });
    app.addHook('onRequest', async (req, reply) => {
      reply
        .header('vary', 'Origin')
        .header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
      if (c.SECURITY_HSTS_ENABLED && req.protocol === 'https')
        reply.header('strict-transport-security', 'max-age=31536000');
      if (!isIP(req.ip) || req.ip.includes('%')) return problem(req, reply, 400);
      if (Buffer.byteLength(req.url) > limits.url) return problem(req, reply, 414);
      const query = req.url.indexOf('?');
      if (query >= 0 && req.url.slice(query + 1).split('&').length > limits.queryPairs)
        return problem(req, reply, 400);
      const supplied = req.headers.origin;
      if (supplied !== undefined && !c.CORS_ALLOWED_ORIGINS.includes(origin(supplied) ?? ''))
        return problem(req, reply, 403);
      if (req.method === 'OPTIONS') {
        const requested = req.headers['access-control-request-headers'];
        const method = req.headers['access-control-request-method'];
        if (!supplied || !method) return problem(req, reply, 400);
        if (
          method !== 'GET' ||
          (requested !== undefined &&
            (typeof requested !== 'string' ||
              requested.split(',').some((h) => !headers.includes(h.trim().toLowerCase()))))
        )
          return problem(req, reply, 403);
      } else if (
        supplied &&
        req.method !== 'GET' &&
        !(
          c.auth &&
          supplied === c.auth.AUTH_WEB_ORIGIN &&
          (req.routeOptions.url?.startsWith('/api/v1/auth/') ||
            (req.routeOptions.url !== undefined &&
              webMutationRoutes.has(`${req.method} ${req.routeOptions.url}`)))
        )
      )
        return problem(req, reply, 403);
    });
    await app.register(cors, {
      origin(value, cb) {
        cb(null, !!value && c.CORS_ALLOWED_ORIGINS.includes(origin(value) ?? ''));
      },
      methods: ['GET'],
      allowedHeaders: headers,
      exposedHeaders: ['x-request-id', 'x-correlation-id', 'retry-after'],
      credentials: false,
      strictPreflight: true,
      preflightContinue: true,
    });
    await registerQuota(app, c);
    app.addHook('onSend', async (req, reply, payload) => {
      if (
        c.SWAGGER_ENABLED &&
        (req.routeOptions.url === '/docs/' || req.routeOptions.url === '/docs') &&
        reply.statusCode === 200
      ) {
        reply.header(
          'content-security-policy',
          "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        );
      }
      return payload;
    });
  },
  { name: 'security', fastify: '5.x', dependencies: ['redis'] },
);
