import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
export const problemSchema = z.strictObject({
  type: z.string(),
  code: z.string(),
  title: z.string(),
  status: z.int(),
  detail: z.string(),
  instance: z.string(),
  requestId: z.string(),
});
export function problemContent(status: Status) {
  const [name, code, title, detail] = faults[status];
  const schema = problemSchema.extend({
    type: z.literal('urn:khataflow:' + name),
    code: z.literal(code),
    title: z.literal(title),
    detail: z.literal(detail),
    status: z.literal(status),
  });
  return { description: title, content: { 'application/problem+json': { schema } } };
}
export const faults = {
  400: ['invalid-input', 'INVALID_REQUEST', 'Invalid request', 'Check the request parameters.'],
  401: ['authentication', 'AUTHENTICATION_REQUIRED', 'Unauthorized', 'Authentication is required.'],
  403: ['forbidden', 'ACTION_DENIED', 'Forbidden', 'This request is not permitted.'],
  404: ['not-found', 'RESOURCE_UNAVAILABLE', 'Not found', 'The requested resource is unavailable.'],
  409: ['conflict', 'STATE_CONFLICT', 'Conflict', 'Check the current state before continuing.'],
  413: ['size', 'CONTENT_TOO_LARGE', 'Content too large', 'Reduce the request size.'],
  414: ['uri', 'URI_TOO_LONG', 'URI too long', 'Shorten the request target.'],
  415: ['media', 'UNSUPPORTED_MEDIA_TYPE', 'Unsupported media type', 'Check the content type.'],
  422: ['validation', 'FIELD_INVALID', 'Unprocessable content', 'Check the supplied values.'],
  429: ['rate-limit', 'RATE_LIMITED', 'Too many requests', 'Please try again later.'],
  500: [
    'internal',
    'INTERNAL_ERROR',
    'Internal server error',
    'The request could not be completed.',
  ],
  503: [
    'unavailable',
    'DEPENDENCY_UNAVAILABLE',
    'Service unavailable',
    'A required dependency is unavailable.',
  ],
} as const;
type Status = keyof typeof faults;
export class ApplicationError extends Error {
  readonly status: Exclude<Status, 429>;
  constructor(status: Exclude<Status, 429>, cause?: unknown) {
    super(faults[status][1], { cause });
    this.status = status;
  }
}

export function problem(req: FastifyRequest, reply: FastifyReply, status: Status) {
  const [name, code, title, detail] = faults[status];
  if (status === 401) reply.header('www-authenticate', 'Bearer');
  const log = status >= 500 ? 'error' : 'warn';
  req.log[log](
    { route: req.routeOptions.url ?? 'unmatched', method: req.method, status, code },
    'Request failed',
  );
  return reply
    .code(status)
    .type('application/problem+json')
    .send({
      type: 'urn:khataflow:' + name,
      title,
      status,
      detail,
      code,
      instance: 'urn:uuid:' + req.id,
      requestId: req.id,
    });
}

function classify(error: unknown): Status {
  if (error instanceof ApplicationError) return error.status;
  if (!(error instanceof Error)) return 500;
  if ('validation' in error) return 400;
  if ('code' in error) {
    switch (error.code) {
      case 'FST_ERR_CTP_BODY_TOO_LARGE':
        return 413;
      case 'FST_ERR_CTP_INVALID_MEDIA_TYPE':
        return 415;
      case 'FST_ERR_CTP_INVALID_JSON_BODY':
      case 'FST_ERR_CTP_EMPTY_JSON_BODY':
      case 'FST_ERR_CTP_INVALID_CONTENT_LENGTH':
        return 400;
    }
  }
  return 500;
}
export function registerErrors(app: FastifyInstance) {
  app.setNotFoundHandler((req, reply) => problem(req, reply, 404));
  app.setErrorHandler((error, req, reply) => problem(req, reply, classify(error)));
}
