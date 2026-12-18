import { z } from 'zod';
import { identifier } from './validation.ts';

const meta = z.strictObject({ requestId: identifier });
export const resource = <T extends z.ZodType>(schema: T) => z.strictObject({ data: schema, meta });
export const collection = <T extends z.ZodType>(schema: T) => resource(z.array(schema));
export const accepted = resource(z.strictObject({ jobId: identifier }));
export const paginated = <T extends z.ZodType>(schema: T) =>
  z.strictObject({
    data: z.array(schema),
    meta: meta.extend({
      page: z.int().positive(),
      limit: z.int().positive(),
      total: z.int().nonnegative(),
      totalPages: z.int().nonnegative(),
    }),
  });
export function pageResult<T>(
  data: T[],
  requestId: string,
  { page, limit }: { page: number; limit: number },
  total: number,
) {
  return { data, meta: { requestId, page, limit, total, totalPages: Math.ceil(total / limit) } };
}
