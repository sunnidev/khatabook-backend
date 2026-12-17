import type { FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { readiness } from '../modules/health/probes.ts';
import { problem, problemContent } from '../shared/problems.ts';
export const prefix = '/api/v1';
const querystring = z.strictObject({});
const errors = { 400: problemContent, 500: problemContent };
export function routes(app: FastifyInstance, timeout: number) {
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const api = app.withTypeProvider<ZodTypeProvider>();
  const ready = readiness(app, timeout);
  api.get(
    '/health/live',
    {
      schema: {
        summary: 'Process liveness',
        querystring,
        response: { 200: z.strictObject({ status: z.literal('live') }), ...errors },
      },
    },
    () => ({ status: 'live' as const }),
  );
  api.get(
    '/health/ready',
    {
      schema: {
        summary: 'Dependency readiness',
        querystring,
        response: {
          200: z.strictObject({ status: z.literal('ready') }),
          ...errors,
          503: problemContent,
        },
      },
    },
    async (req, reply) => {
      if (!(await ready())) return problem(req, reply, 503);
      return { status: 'ready' as const };
    },
  );
  api.get(
    prefix,
    {
      schema: {
        summary: 'API identity',
        querystring,
        response: {
          200: z.strictObject({ name: z.literal('KhataFlow'), version: z.literal('v1') }),
          ...errors,
        },
      },
    },
    () => ({ name: 'KhataFlow' as const, version: 'v1' as const }),
  );
}
