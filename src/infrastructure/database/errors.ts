import { Prisma } from '../../../generated/prisma/client.ts';
import { ApplicationError } from '../../shared/problems.ts';

export function pgCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as {
    code?: unknown;
    cause?: unknown;
    meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } };
  };
  const driver = record.meta?.driverAdapterError?.cause?.originalCode;
  if (typeof driver === 'string') return driver;
  if (typeof record.meta?.code === 'string') return record.meta.code;
  if (typeof record.code === 'string') return record.code;
  if (record.cause && record.cause !== error) return pgCode(record.cause);
  return undefined;
}
export function isSerializationConflict(error: unknown): boolean {
  const code = pgCode(error);
  return code === 'P2034' || code === '40001' || code === '40P01';
}
export function isUniqueViolation(error: unknown): boolean {
  const code = pgCode(error);
  return code === 'P2002' || code === '23505';
}
export function isForeignKeyOrCheckViolation(error: unknown): boolean {
  const code = pgCode(error);
  return code === 'P2003' || code === '23503' || code === '23514';
}
// Translate at a reviewed service boundary. Do not infer disclosure rights from a driver code.
export function databaseError(
  error: unknown,
  context: 'private' | 'authorized-write' | 'scoped-lookup' = 'private',
) {
  const fail = (status: 404 | 409 | 500 | 503) => new ApplicationError(status, error);
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    switch (error.code) {
      case 'P2002':
      case 'P2003':
        return fail(context === 'authorized-write' ? 409 : 500);
      case 'P2025':
        return fail(context === 'scoped-lookup' ? 404 : 500);
      case 'P2034':
        return fail(409);
      case 'P1001':
      case 'P1002':
      case 'P1008':
      case 'P1017':
      case 'P2024':
        return fail(503);
    }
  }
  if (
    error instanceof Prisma.PrismaClientInitializationError &&
    ['P1001', 'P1002', 'P1017'].includes(error.errorCode ?? '')
  )
    return fail(503);
  const raw = pgCode(error);
  if (raw === '40001' || raw === '40P01') return fail(409);
  if (raw === '23505' && context === 'authorized-write') return fail(409);
  if (raw === 'ECONNREFUSED' || raw === 'ETIMEDOUT' || raw === '57P01' || raw === '57P03')
    return fail(503);
  return fail(500);
}
