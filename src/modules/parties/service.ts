// Shared Customer & Supplier service (API-027..031, API-033..037).
import type { Database, TenantTransaction } from '../../infrastructure/database/database.ts';
import { isUniqueViolation } from '../../infrastructure/database/errors.ts';
import { ApplicationError } from '../../shared/problems.ts';
import { lookupOperationIntent } from '../accounting/intent.ts';
import {
  addMoney,
  dbToMoney,
  deepCanonicalFingerprint,
  formatMoney,
  subMoney,
  ZERO_MONEY,
  type Money,
} from '../accounting/money.ts';
import type { AuthPrincipal } from '../auth/routes.ts';
import {
  auditSuccess,
  enforceOffsetBudget,
  inAuthorizedTenant,
  lockAndVerifyActor,
} from '../tenants/context.ts';

export type PartyKind = 'CUSTOMER' | 'SUPPLIER';

export interface AddressInput {
  purpose: string;
  addressText: string;
  isDefault: boolean;
}

export interface AddressDto {
  id: string;
  purpose: string;
  addressText: string;
  isDefault: boolean;
  archivedAt: string | null;
}

export interface PartyBalanceSummary {
  receivable: string;
  payable: string;
  advance: string;
  netPosition: string;
}

export interface PartyDto {
  id: string;
  kind: PartyKind;
  code: string;
  name: string;
  phone: string | null;
  email: string | null;
  assignedToId: string | null;
  archivedAt: string | null;
  version: number;
  addresses: AddressDto[];
  balance: PartyBalanceSummary;
}

export interface PartyListItemDto {
  id: string;
  kind: PartyKind;
  code: string;
  name: string;
  phone: string | null;
  email: string | null;
  assignedToId: string | null;
  archivedAt: string | null;
  version: number;
}

function permsFor(kind: PartyKind) {
  return kind === 'CUSTOMER'
    ? ({
        read: 'customers.read',
        create: 'customers.create',
        update: 'customers.update',
        archive: 'customers.archive',
        prefix: 'customers',
        resource: 'CUSTOMER',
      } as const)
    : ({
        read: 'suppliers.read',
        create: 'suppliers.create',
        update: 'suppliers.update',
        archive: 'suppliers.archive',
        prefix: 'suppliers',
        resource: 'SUPPLIER',
      } as const);
}

export async function computePartyBalances(
  tx: TenantTransaction,
  tenantId: string,
  partyId: string,
  kind: PartyKind,
): Promise<{ receivable: Money; payable: Money; advance: Money; netPosition: Money }> {
  const lines = await tx.journalLine.findMany({
    where: { tenantId, partyId, journal: { status: 'POSTED' } },
    select: { side: true, amount: true, account: { select: { control: true } } },
  });
  let ar = ZERO_MONEY;
  let ap = ZERO_MONEY;
  let custAdv = ZERO_MONEY;
  let suppAdv = ZERO_MONEY;
  for (const l of lines) {
    const amt = dbToMoney(l.amount);
    const dr = l.side === 'DEBIT';
    switch (l.account.control) {
      case 'RECEIVABLE':
        ar = dr ? addMoney(ar, amt) : subMoney(ar, amt);
        break;
      case 'PAYABLE':
        ap = dr ? subMoney(ap, amt) : addMoney(ap, amt);
        break;
      case 'CUSTOMER_ADVANCE':
        custAdv = dr ? subMoney(custAdv, amt) : addMoney(custAdv, amt);
        break;
      case 'SUPPLIER_ADVANCE':
        suppAdv = dr ? addMoney(suppAdv, amt) : subMoney(suppAdv, amt);
        break;
      default:
        break;
    }
  }
  const advance = kind === 'CUSTOMER' ? custAdv : suppAdv;
  const netPosition = kind === 'CUSTOMER' ? subMoney(ar, custAdv) : subMoney(ap, suppAdv);
  return { receivable: ar, payable: ap, advance, netPosition };
}

function validateAddresses(addresses: readonly AddressInput[]): void {
  const defaultPurposes = new Set<string>();
  for (const a of addresses) {
    if (a.isDefault) {
      const key = a.purpose.trim().toLowerCase();
      if (defaultPurposes.has(key)) throw new ApplicationError(400);
      defaultPurposes.add(key);
    }
  }
}

async function fetchPartyDto(
  tx: TenantTransaction,
  tenantId: string,
  partyId: string,
  kind: PartyKind,
): Promise<PartyDto> {
  const row = await tx.party.findUnique({
    where: { tenantId_id: { tenantId, id: partyId } },
    select: {
      id: true,
      kind: true,
      code: true,
      name: true,
      phone: true,
      email: true,
      assignedToId: true,
      archivedAt: true,
      version: true,
      addressAsParty: {
        where: { tenantId },
        orderBy: [{ isDefault: 'desc' }, { purpose: 'asc' }, { id: 'asc' }],
        select: { id: true, purpose: true, addressText: true, isDefault: true, archivedAt: true },
      },
    },
  });
  if (!row || row.kind !== kind) throw new ApplicationError(404);
  const bal = await computePartyBalances(tx, tenantId, partyId, kind);
  return {
    id: row.id,
    kind: row.kind,
    code: row.code,
    name: row.name,
    phone: row.phone,
    email: row.email,
    assignedToId: row.assignedToId,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    version: row.version,
    addresses: row.addressAsParty.map((a) => ({
      id: a.id,
      purpose: a.purpose,
      addressText: a.addressText,
      isDefault: a.isDefault,
      archivedAt: a.archivedAt ? a.archivedAt.toISOString() : null,
    })),
    balance: {
      receivable: formatMoney(bal.receivable),
      payable: formatMoney(bal.payable),
      advance: formatMoney(bal.advance),
      netPosition: formatMoney(bal.netPosition),
    },
  };
}

export async function listParties(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  kind: PartyKind,
  query: {
    page: number;
    limit: number;
    search?: string | undefined;
    sortBy: 'name' | 'code' | 'id';
    sortOrder: 'asc' | 'desc';
    includeArchived: boolean;
  },
): Promise<{ items: PartyListItemDto[]; total: number }> {
  enforceOffsetBudget(query.page, query.limit);
  const p = permsFor(kind);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    [p.read],
    { resource: p.resource, resourceId: tenantId },
    async (tx) => {
      const term = query.search?.trim();
      const where = {
        tenantId,
        kind,
        ...(query.includeArchived ? {} : { archivedAt: null }),
        ...(term
          ? {
              OR: [
                { name: { contains: term, mode: 'insensitive' as const } },
                { code: { contains: term, mode: 'insensitive' as const } },
                { phone: { contains: term, mode: 'insensitive' as const } },
              ],
            }
          : {}),
      };
      const orderBy =
        query.sortBy === 'id'
          ? [{ id: query.sortOrder }]
          : [{ [query.sortBy]: query.sortOrder }, { id: 'asc' as const }];
      const [total, rows] = await Promise.all([
        tx.party.count({ where }),
        tx.party.findMany({
          where,
          orderBy,
          skip: (query.page - 1) * query.limit,
          take: query.limit,
          select: {
            id: true,
            kind: true,
            code: true,
            name: true,
            phone: true,
            email: true,
            assignedToId: true,
            archivedAt: true,
            version: true,
          },
        }),
      ]);
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          code: r.code,
          name: r.name,
          phone: r.phone,
          email: r.email,
          assignedToId: r.assignedToId,
          archivedAt: r.archivedAt ? r.archivedAt.toISOString() : null,
          version: r.version,
        })),
      };
    },
  );
}

export async function createParty(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  kind: PartyKind,
  clientKey: string,
  input: {
    code: string;
    name: string;
    phone?: string | null | undefined;
    email?: string | null | undefined;
    assignedToId?: string | null | undefined;
    addresses?: AddressInput[] | undefined;
  },
): Promise<{ party: PartyDto; replayed: boolean }> {
  const p = permsFor(kind);
  const code = input.code.trim();
  const name = input.name.trim();
  const phone =
    input.phone !== undefined && input.phone !== null ? input.phone.trim() || null : null;
  const email =
    input.email !== undefined && input.email !== null
      ? input.email.trim().toLowerCase() || null
      : null;
  const assignedToId = input.assignedToId ?? null;
  const addresses = (input.addresses ?? []).map((a) => ({
    purpose: a.purpose.trim(),
    addressText: a.addressText.trim(),
    isDefault: a.isDefault,
  }));
  validateAddresses(addresses);
  const fingerprint = deepCanonicalFingerprint({
    kind,
    code,
    name,
    phone,
    email,
    assignedToId,
    addresses,
  });

  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    [p.create],
    { lock: true, retry: true, resource: p.resource, resourceId: tenantId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, [p.create], p.resource, tenantId);
      const existing = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        `${p.prefix}.create`,
        clientKey,
        fingerprint,
      );
      if (existing) {
        return {
          party: await fetchPartyDto(tx, tenantId, existing.resourceId, kind),
          replayed: true,
        };
      }
      if (assignedToId) {
        const [m] = await tx.lockMemberships([assignedToId]);
        if (!m || m.status === 'REVOKED') throw new ApplicationError(400);
      }
      const dup = await tx.party.findUnique({
        where: { tenantId_kind_code: { tenantId, kind, code } },
        select: { id: true },
      });
      if (dup) throw new ApplicationError(409);
      const now = await tx.now();
      const intent = await tx.insertOperationIntent({
        actorId: ctx.membershipId,
        action: `${p.prefix}.create`,
        clientKey,
        fingerprint,
        completedAt: now,
      });
      let inserted: { id: string; version: number };
      try {
        inserted = await tx.insertParty({ kind, code, name, phone, email, assignedToId });
        for (const addr of addresses) {
          await tx.insertAddress({ partyId: inserted.id, ...addr });
        }
      } catch (e) {
        if (isUniqueViolation(e)) throw new ApplicationError(409);
        throw e;
      }
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        `${p.resource}_CREATED`,
        p.resource,
        inserted.id,
        intent.id,
      );
      return { party: await fetchPartyDto(tx, tenantId, inserted.id, kind), replayed: false };
    },
  );
}

export async function getParty(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  kind: PartyKind,
  partyId: string,
): Promise<PartyDto> {
  const p = permsFor(kind);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    [p.read],
    { resource: p.resource, resourceId: partyId },
    (tx) => fetchPartyDto(tx, tenantId, partyId, kind),
  );
}

export async function updateParty(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  kind: PartyKind,
  partyId: string,
  input: {
    version: number;
    name?: string | undefined;
    phone?: string | null | undefined;
    email?: string | null | undefined;
    assignedToId?: string | null | undefined;
    addresses?: AddressInput[] | undefined;
  },
): Promise<PartyDto> {
  if (
    input.name === undefined &&
    input.phone === undefined &&
    input.email === undefined &&
    input.assignedToId === undefined &&
    input.addresses === undefined
  ) {
    throw new ApplicationError(400);
  }
  const addresses = input.addresses?.map((a) => ({
    purpose: a.purpose.trim(),
    addressText: a.addressText.trim(),
    isDefault: a.isDefault,
  }));
  if (addresses) validateAddresses(addresses);
  const p = permsFor(kind);
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    [p.update],
    { lock: true, retry: true, resource: p.resource, resourceId: partyId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, [p.update], p.resource, partyId);
      if (input.assignedToId) {
        const [m] = await tx.lockMemberships([input.assignedToId]);
        if (!m || m.status === 'REVOKED') throw new ApplicationError(400);
      }
      const [row] = await tx.lockParties([partyId]);
      if (!row || row.kind !== kind) throw new ApplicationError(404);
      if (row.version !== input.version) throw new ApplicationError(409);
      await tx.party.update({
        where: { tenantId_id: { tenantId, id: partyId } },
        data: {
          version: row.version + 1,
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.phone !== undefined
            ? { phone: input.phone !== null ? input.phone.trim() || null : null }
            : {}),
          ...(input.email !== undefined
            ? { email: input.email !== null ? input.email.trim().toLowerCase() || null : null }
            : {}),
          ...(input.assignedToId !== undefined ? { assignedToId: input.assignedToId } : {}),
        },
        select: { id: true },
      });
      if (addresses !== undefined) {
        const now = await tx.now();
        // Soft-archive prior active addresses (addresses has no DELETE grant per D-035).
        await tx.address.updateMany({
          where: { tenantId, partyId, archivedAt: null },
          data: { archivedAt: now, isDefault: false },
        });
        for (const addr of addresses) {
          await tx.insertAddress({ partyId, ...addr });
        }
      }
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        `${p.resource}_UPDATED`,
        p.resource,
        partyId,
      );
      return fetchPartyDto(tx, tenantId, partyId, kind);
    },
  );
}

export async function archiveParty(
  db: Database,
  tenantId: string,
  principal: AuthPrincipal,
  requestId: string,
  kind: PartyKind,
  partyId: string,
  clientKey: string,
): Promise<{ party: PartyDto; replayed: boolean }> {
  const p = permsFor(kind);
  const fingerprint = deepCanonicalFingerprint({ kind, partyId, action: 'archive' });
  return inAuthorizedTenant(
    db,
    tenantId,
    principal,
    requestId,
    [p.archive],
    { lock: true, retry: true, resource: p.resource, resourceId: partyId },
    async (tx, ctx) => {
      await lockAndVerifyActor(tx, tenantId, ctx, [p.archive], p.resource, partyId);
      const existing = await lookupOperationIntent(
        tx,
        tenantId,
        ctx.membershipId,
        `${p.prefix}.archive`,
        clientKey,
        fingerprint,
      );
      if (existing) {
        return {
          party: await fetchPartyDto(tx, tenantId, existing.resourceId, kind),
          replayed: true,
        };
      }
      const [row] = await tx.lockParties([partyId]);
      if (!row || row.kind !== kind) throw new ApplicationError(404);
      const now = await tx.now();
      const intent = await tx.insertOperationIntent({
        actorId: ctx.membershipId,
        action: `${p.prefix}.archive`,
        clientKey,
        fingerprint,
        completedAt: now,
      });
      if (row.archived_at === null) {
        await tx.party.update({
          where: { tenantId_id: { tenantId, id: partyId } },
          data: { archivedAt: now, version: row.version + 1 },
          select: { id: true },
        });
      }
      await auditSuccess(
        tx,
        tenantId,
        ctx.membershipId,
        requestId,
        `${p.resource}_ARCHIVED`,
        p.resource,
        partyId,
        intent.id,
      );
      return { party: await fetchPartyDto(tx, tenantId, partyId, kind), replayed: false };
    },
  );
}
