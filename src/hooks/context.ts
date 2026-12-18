import type { FastifyInstance } from 'fastify';
import { correlation } from '../shared/validation.ts';

declare module 'fastify' {
  interface FastifyRequest {
    contextInfo: Readonly<{
      requestId: string;
      correlationId: string;
      startedAt: number;
      clientIp: string;
    }>;
  }
}
export function requestContext(app: FastifyInstance) {
  app.decorateRequest('contextInfo');
  app.addHook('onRequest', async (req, reply) => {
    const supplied = req.headers['x-correlation-id'];
    const parsed = correlation.safeParse(supplied);
    const correlationId = parsed.success ? parsed.data : req.id;
    req.contextInfo = Object.freeze({
      requestId: req.id,
      correlationId,
      startedAt: Date.now(),
      clientIp: req.ip,
    });
    req.log = req.log.child({ correlationId });
    if (supplied !== undefined && !parsed.success)
      req.log.warn({ code: 'INVALID_CORRELATION' }, 'Replaced correlation identifier');
    reply
      .header('x-request-id', req.id)
      .header('x-correlation-id', correlationId)
      .header('cache-control', 'no-store');
  });
  app.addHook('onTimeout', (req, _reply, done) => {
    req.log.warn(
      { method: req.method, route: req.routeOptions.url ?? 'unmatched', code: 'SOCKET_TIMEOUT' },
      'Request timeout',
    );
    done();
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
}
