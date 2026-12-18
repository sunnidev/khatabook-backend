import { z } from 'zod';

export const identifier = z.uuid();
export const correlation = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
export const boundedText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim().length > 0);
export const positiveInteger = z
  .string()
  .regex(/^[1-9]\d{0,9}$/)
  .transform(Number)
  .pipe(z.int().max(2147483647));
export const decimalString = z
  .string()
  .max(64)
  .regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/);
export const dateRange = z
  .strictObject({ from: z.iso.date(), to: z.iso.date() })
  .refine((v) => v.from <= v.to);
export const idParams = z.strictObject({ id: identifier });
export const sortOrder = z.enum(['asc', 'desc']);

export function listing<const Fields extends readonly [string, ...string[]]>(
  fields: Fields,
  max = 100,
) {
  if (!Number.isSafeInteger(max) || max < 1 || max > 100) throw RangeError('Invalid page size cap');
  return z
    .strictObject({
      page: positiveInteger.default(1),
      limit: positiveInteger.pipe(z.int().max(max)).default(Math.min(25, max)),
      search: boundedText(100).optional(),
      sortBy: z.enum(fields).default(fields[0]),
      sortOrder: sortOrder.default('asc'),
      from: z.iso.date().optional(),
      to: z.iso.date().optional(),
    })
    .refine((v) => !v.from || !v.to || v.from <= v.to);
}

// Only use after parsing with a resource-specific field list.
export function ordering<T extends string>(q: { sortBy: T; sortOrder: z.infer<typeof sortOrder> }) {
  const primary = { field: q.sortBy, direction: q.sortOrder };
  return q.sortBy === 'id' ? [primary] : [primary, { field: 'id', direction: 'asc' } as const];
}
