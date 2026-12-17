import { randomUUID } from 'node:crypto';
import Fastify, { LogController, type FastifyBaseLogger } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUI from '@fastify/swagger-ui';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';
import pino, { type DestinationStream } from 'pino';
import type { Config } from './config/env.ts';
import { databasePlugin, redisPlugin, type Resources } from './plugins/infrastructure.ts';
import { registerErrors } from './shared/problems.ts';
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
      redact: { paths: secrets.flatMap((key) => [key, '*.' + key, '*.*.' + key]), remove: true },
    },
    stream,
  );
  const app = Fastify({
    loggerInstance: logger,
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'requestId',
    }),
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    exposeHeadRoutes: false,
    forceCloseConnections: 'idle',
  });
  app.addHook('onRequest', async (req, reply) => {
    const supplied = req.headers['x-correlation-id'];
    const correlationId =
      typeof supplied === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(supplied)
        ? supplied
        : req.id;
    req.log = req.log.child({ correlationId });
    reply
      .header('x-request-id', req.id)
      .header('x-correlation-id', correlationId)
      .header('cache-control', 'no-store');
  });
  app.addHook('onResponse', async (req, reply) => {
    req.log.info(
      {
        method: req.method,
        route: req.routeOptions.url ?? 'unmatched',
        status: reply.statusCode,
        durationMs: reply.elapsedTime,
      },
      'Request complete',
    );
  });
  registerErrors(app);
  app.register(databasePlugin, { config, resources });
  app.register(redisPlugin, { config, resources });
  if (config.SWAGGER_ENABLED && config.NODE_ENV !== 'production') {
    app.register(swagger, {
      openapi: { openapi: '3.1.0', info: { title: 'KhataFlow API', version: '1.0.0' } },
      transform: jsonSchemaTransform,
    });
    app.register(swaggerUI, { routePrefix: '/docs' });
  }
  app.register((instance, _opts, done) => {
    routes(instance, config.PROBE_TIMEOUT_MS);
    done();
  });
  return app;
}
