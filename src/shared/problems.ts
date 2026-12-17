import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
export const problemSchema = z.strictObject({
  type: z.string(),
  title: z.string(),
  status: z.int(),
  detail: z.string(),
  instance: z.string(),
  requestId: z.string(),
});
export const problemContent = {
  content: { 'application/problem+json': { schema: problemSchema } },
};
const faults = {
  400: ['invalid-input', 'Invalid request', 'Check the request parameters.'],
  404: ['not-found', 'Route not found', 'No matching operation exists.'],
  500: ['internal', 'Internal server error', 'The request could not be completed.'],
  503: ['unavailable', 'Service unavailable', 'A required dependency is unavailable.'],
} as const;
export function problem(req: FastifyRequest, reply: FastifyReply, status: keyof typeof faults) {
  const [code, title, detail] = faults[status];
  return reply
    .code(status)
    .type('application/problem+json')
    .send({
      type: 'urn:khataflow:' + code,
      title,
      status,
      detail,
      instance: 'urn:uuid:' + req.id,
      requestId: req.id,
    });
}
export function registerErrors(app: FastifyInstance) {
  app.setNotFoundHandler((req, reply) => problem(req, reply, 404));
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof Error && 'validation' in error) return problem(req, reply, 400);
    req.log.error({ route: req.routeOptions.url ?? 'unmatched' }, 'Request failed');
    return problem(req, reply, 500);
  });
}
