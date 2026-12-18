import type { Database } from '../../infrastructure/database/database.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import { enforceOffsetBudget, inAuthorizedTenant } from '../tenants/context.ts';

export interface AuditEventDto {
  id: string;
  actorId: string | null;
  action: string;
  resource: string;
  resourceId: string;
  requestId: string;
  outcome: string;
  occurredAt: string;
}

export async function listAuditEvents(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  query: {
    page: number;
    limit: number;
    sortBy: 'occurredAt' | 'action' | 'id';
    sortOrder: 'asc' | 'desc';
    action?: string | undefined;
    resource?: string | undefined;
    outcome?: 'SUCCESS' | 'DENIED' | undefined;
    from?: string | undefined;
    to?: string | undefined;
  },
): Promise<{ items: AuditEventDto[]; total: number }> {
  enforceOffsetBudget(query.page, query.limit);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    ['audit.read'],
    { resource: 'AUDIT', resourceId: tenantId },
    async (tx) => {
      const occurredAt: { gte?: Date; lt?: Date } = {};
      if (query.from) occurredAt.gte = new Date(query.from + 'T00:00:00.000Z');
      if (query.to) {
        const end = new Date(query.to + 'T00:00:00.000Z');
        end.setUTCDate(end.getUTCDate() + 1);
        occurredAt.lt = end;
      }
      const where = {
        tenantId,
        ...(query.action ? { action: query.action } : {}),
        ...(query.resource ? { resource: query.resource } : {}),
        ...(query.outcome ? { outcome: query.outcome } : {}),
        ...(occurredAt.gte || occurredAt.lt ? { occurredAt } : {}),
      };
      const orderBy =
        query.sortBy === 'id'
          ? [{ id: query.sortOrder }]
          : [{ [query.sortBy]: query.sortOrder }, { id: 'asc' as const }];
      const [total, rows] = await Promise.all([
        tx.auditEvent.count({ where }),
        tx.auditEvent.findMany({
          where,
          orderBy,
          skip: (query.page - 1) * query.limit,
          take: query.limit,
          select: {
            id: true,
            actorId: true,
            action: true,
            resource: true,
            resourceId: true,
            requestId: true,
            outcome: true,
            occurredAt: true,
          },
        }),
      ]);
      return {
        total,
        items: rows.map((row) => ({
          id: row.id,
          actorId: row.actorId,
          action: row.action,
          resource: row.resource,
          resourceId: row.resourceId,
          requestId: row.requestId,
          outcome: row.outcome,
          occurredAt: row.occurredAt.toISOString(),
        })),
      };
    },
  );
}
