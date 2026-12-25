import { syncRoutes } from './modules/sync/routes.ts';
import { platformRoutes } from './modules/platform/routes.ts';
import { authRoutes } from './modules/auth/routes.ts';
import { tenancyRoutes } from './modules/tenants/routes.ts';
import { coreBusinessRoutes } from './modules/core-business/routes.ts';
import type { Transport } from './modules/auth/mail.ts';
import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyBaseLogger } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUI from '@fastify/swagger-ui';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';
import pino, { type DestinationStream } from 'pino';
import type { Config } from './config/env.ts';
import { databasePlugin, redisPlugin, type Resources } from './plugins/infrastructure.ts';
import { registerErrors } from './shared/problems.ts';
import { securityPlugin } from './plugins/security.ts';
import { requestContext } from './hooks/context.ts';
import { limits } from './config/security.ts';
import { routes } from './routes/index.ts';

export function buildApp(
  config: Config,
  resources: Partial<Resources> & { mail?: Transport } = {},
  stream?: DestinationStream,
) {
  const secrets = [
    'binding',
    'registrationId',
    'nextCursor',
    'cursor',
    '["x-kf-binding"]',
    '["x-kf-cursor"]',
    '["x-kf-registration"]',
    'authorization',
    'cookie',
    'cookies',
    'password',
    'currentPassword',
    'newPassword',
    'proof',
    'digest',
    'csrfToken',
    'privateKey',
    'IDENTITY_DATABASE_URL',
    'passwordHash',
    'password_hash',
    'apiKey',
    'api_key',
    'setCookie',
    '["set-cookie"]',
    '["x-api-key"]',
    'accessToken',
    'refreshToken',
    'access_token',
    'refresh_token',
    'databaseUrl',
    'redisUrl',
    'secret',
    'Authorization',
    'Cookie',
    'token',
    'DATABASE_URL',
    'REDIS_URL',
    'body',
    'headers',
    'connectionString',
    'err',
    'error',
    'req',
    'res',
  ];
  const logger: FastifyBaseLogger = pino(
    {
      level: config.LOG_LEVEL,
      base: { service: 'khataflow' },
      redact: {
        paths: secrets.flatMap((key) => [
          key,
          (key.startsWith('[') ? '*' : '*.') + key,
          (key.startsWith('[') ? '*.*' : '*.*.') + key,
        ]),
        remove: true,
      },
    },
    stream,
  );
  const app = Fastify({
    loggerInstance: logger,
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'requestId',
    }),
    trustProxy: config.TRUSTED_PROXY_CIDRS.length ? [...config.TRUSTED_PROXY_CIDRS] : false,
    bodyLimit: config.REQUEST_BODY_LIMIT_BYTES,
    connectionTimeout: config.CONNECTION_TIMEOUT_MS,
    requestTimeout: config.REQUEST_TIMEOUT_MS,
    keepAliveTimeout: config.KEEP_ALIVE_TIMEOUT_MS,
    http: {
      maxHeaderSize: limits.headers,
      headersTimeout: config.REQUEST_TIMEOUT_MS,
      requestTimeout: config.REQUEST_TIMEOUT_MS,
      connectionsCheckingInterval: 1000,
    },
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    exposeHeadRoutes: false,
    forceCloseConnections: 'idle',
  });
  requestContext(app);
  registerErrors(app);
  app.register(databasePlugin, { config, resources });
  app.register(redisPlugin, { config, resources });
  app.register(securityPlugin, { config });
  if (config.SWAGGER_ENABLED && config.NODE_ENV !== 'production') {
    app.register(swagger, {
      openapi: {
        openapi: '3.1.0',
        components: {
          securitySchemes: {
            ...(config.platform
              ? {
                  platformAccess: {
                    type: 'apiKey' as const,
                    in: 'cookie' as const,
                    name: '__Host-kf-plat-access',
                  },
                  platformRefresh: {
                    type: 'apiKey' as const,
                    in: 'cookie' as const,
                    name: '__Secure-kf-plat-refresh',
                  },
                }
              : {}),
            bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
            webAccess: { type: 'apiKey', in: 'cookie', name: '__Host-kf-access' },
            webRefresh: { type: 'apiKey', in: 'cookie', name: '__Secure-kf-refresh' },
          },
        },
        info: {
          title: 'KhataFlow API',
          version: '1.0.0',
          description:
            'Operational GETs accept no query fields or request body. Request target up to 2048 bytes, 20 query pairs, 16 KiB parser header limit. Parser failures can precede Problem Details. Use a trusted browser origin or omit Origin for non-browser clients.',
        },
      },
      transform: jsonSchemaTransform,
      // The Zod content transform drops sibling response headers.
      transformObject(document) {
        if (!('openapiObject' in document)) return document.swaggerObject;
        const spec = document.openapiObject;
        const limited = spec.paths?.['/api/v1']?.get?.responses?.['429'];
        if (limited && !('$ref' in limited)) {
          limited.headers = {
            'Retry-After': {
              description: 'Seconds until the quota window resets',
              schema: { type: 'integer', minimum: 1 },
            },
          };
        }
        for (const [url, path] of Object.entries(spec.paths ?? {})) {
          if (!path || !url.startsWith('/api/v1/')) continue;
          for (const op of [path.get, path.post, path.patch, path.delete]) {
            if (!op) continue;
            const rate = op.responses?.['429'];
            if (rate && !('$ref' in rate))
              rate.headers = {
                'Retry-After': {
                  description: 'Wait seconds',
                  schema: { type: 'integer', minimum: 1 },
                },
              };
            op.parameters ??= [];
            op.parameters.push({
              name: 'X-KF-Client',
              in: 'header',
              description: 'Required for native business clients only',
              schema: { type: 'string', enum: ['mobile'] },
            });
            if (url.endsWith('/csrf') || url.startsWith('/api/v1/platform/')) op.parameters.pop();
            if (op !== path.get)
              op.parameters.push({
                name: 'X-CSRF-Token',
                in: 'header',
                description: 'Required for all web mutations',
                schema: { type: 'string' },
              });
            const idempotentPosts = new Set([
              '/api/v1/platform/tenants/{id}/transitions',
              '/api/v1/platform/announcements',
              '/api/v1/platform/announcements/{id}/publish',
              '/api/v1/tenants',
              '/api/v1/tenants/{tenantId}/invitations',
              '/api/v1/tenants/{tenantId}/roles',
              '/api/v1/tenants/{tenantId}/customers',
              '/api/v1/tenants/{tenantId}/customers/{id}/archive',
              '/api/v1/tenants/{tenantId}/suppliers',
              '/api/v1/tenants/{tenantId}/suppliers/{id}/archive',
              '/api/v1/tenants/{tenantId}/accounts',
              '/api/v1/tenants/{tenantId}/payment-methods',
              '/api/v1/tenants/{tenantId}/expense-categories',
              '/api/v1/tenants/{tenantId}/ledger/entries',
              '/api/v1/tenants/{tenantId}/transactions',
              '/api/v1/tenants/{tenantId}/transactions/{id}/reversals',
              '/api/v1/tenants/{tenantId}/invoices',
              '/api/v1/tenants/{tenantId}/invoices/{id}/issue',
              '/api/v1/tenants/{tenantId}/invoices/{id}/cancellations',
              '/api/v1/tenants/{tenantId}/payments',
              '/api/v1/tenants/{tenantId}/payments/{id}/allocations',
              '/api/v1/tenants/{tenantId}/payments/{id}/reversals',
              '/api/v1/tenants/{tenantId}/expenses',
              '/api/v1/tenants/{tenantId}/expenses/{id}/post',
              '/api/v1/tenants/{tenantId}/expenses/{id}/reversals',
            ]);
            if (op === path.post && idempotentPosts.has(url)) {
              op.parameters.push({
                name: 'Idempotency-Key',
                in: 'header',
                required: true,
                description: 'Caller-generated durable intent key (8-128 printable ASCII chars)',
                schema: { type: 'string', minLength: 8, maxLength: 128 },
              });
              const created = op.responses?.['201'];
              if (created && !('$ref' in created)) {
                created.headers = {
                  Location: { description: 'Authorized resource path', schema: { type: 'string' } },
                };
              }
            }
            if (
              op === path.post &&
              (idempotentPosts.has(url) || url === '/api/v1/me/invitations/accept')
            ) {
              const ok = op.responses?.['200'];
              if (ok && !('$ref' in ok)) {
                ok.headers = {
                  'Idempotency-Replayed': {
                    description: 'Present and true when returning an earlier committed intent',
                    schema: { type: 'string', enum: ['true'] },
                  },
                };
              }
            }
          }
        }
        return spec;
      },
    });
    app.register(swaggerUI, { routePrefix: '/docs' });
  }
  app.register(async (instance) => {
    routes(instance, config.PROBE_TIMEOUT_MS);
    const auth = await authRoutes(instance, config, resources.mail);
    if (auth) {
      if (config.platform && config.auth)
        platformRoutes(instance, config.platform, config.auth, auth);
      tenancyRoutes(instance, config, auth);
      coreBusinessRoutes(instance, config, auth);
      syncRoutes(instance, auth);
    }
  });
  return app;
}
