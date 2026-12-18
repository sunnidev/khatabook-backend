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
  resources: Partial<Resources> = {},
  stream?: DestinationStream,
) {
  const secrets = [
    'authorization',
    'cookie',
    'cookies',
    'password',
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
        info: {
          title: 'KhataFlow API',
          version: '1.0.0',
          description:
            'Operational GET only. No query fields or request body. Request target up to 2048 bytes, 20 query pairs, 16 KiB parser header limit. Parser failures can precede Problem Details. Use a trusted browser origin or omit Origin for non-browser clients.',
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
        return spec;
      },
    });
    app.register(swaggerUI, { routePrefix: '/docs' });
  }
  app.register((instance, _opts, done) => {
    routes(instance, config.PROBE_TIMEOUT_MS);
    done();
  });
  return app;
}
