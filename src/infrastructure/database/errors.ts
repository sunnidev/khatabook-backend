import { Prisma } from '../../../generated/prisma/client.ts';
import { ApplicationError } from '../../shared/problems.ts';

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
  return fail(500);
}
