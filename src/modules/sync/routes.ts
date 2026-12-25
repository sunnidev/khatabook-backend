import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ApplicationError, problemContent } from '../../shared/problems.ts';
import { resource } from '../../shared/responses.ts';
import type { AuthGateway, AuthPrincipal } from '../auth/routes.ts';
import { coreErrors, tenantParams, wrap } from '../core-business/schemas.ts';
import { auditSuccess, inAuthorizedTenant, type TenantContext } from '../tenants/context.ts';

const uuid = z.uuid();
const proof = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const errors = { ...coreErrors, 410: problemContent(410) };
const stamp = z.iso.datetime();
const registered = resource(
  z.strictObject({
    registrationId: uuid,
    protocol: z.int(),
    serverTime: stamp,
    scopeRevision: z.string(),
    expiresAt: stamp,
  }),
);
const common = { id: uuid, kind: z.enum(['CUSTOMER', 'SUPPLIER']), version: z.int().positive() };
const change = z.discriminatedUnion('action', [
  z.strictObject({ ...common, action: z.literal('REMOVE') }),
  z.strictObject({ ...common, action: z.literal('UPSERT'), code: z.string(), name: z.string() }),
]);
const page = resource(
  z.strictObject({
    mode: z.enum(['snapshot', 'delta']),
    scopeRevision: z.string(),
    changes: z.array(change),
    nextCursor: z.string(),
    hasMore: z.boolean(),
    serverTime: stamp,
  }),
);
const cursor = z.strictObject({
  after: uuid.nullable(),
  pos: z.string().regex(/^\d+$/),
  fence: z.string().nullable(),
  expiry: z.number(),
  snapshot: z.boolean(),
});
type Position = z.infer<typeof cursor>;
function scope(p: AuthPrincipal, c: TenantContext, tenantId: string) {
  const kinds: ('CUSTOMER' | 'SUPPLIER')[] = [];
  if (c.permissions.has('customers.read')) kinds.push('CUSTOMER');
  if (c.permissions.has('suppliers.read')) kinds.push('SUPPLIER');
  if (!kinds.length) throw new ApplicationError(403);
  const revision = digest(
    JSON.stringify([tenantId, p.userId, p.sessionId, c.membershipId, [...c.permissions].sort()]),
  );
  return { revision, kinds };
}
// Independent process key. Restart or key rotation requires a fresh snapshot.
function cursors() {
  const key = randomBytes(32);
  return {
    issue(state: Position, scope: string) {
      const nonce = randomBytes(12);
      const enc = createCipheriv('aes-256-gcm', key, nonce);
      enc.setAAD(Buffer.from(scope));
      return Buffer.concat([
        nonce,
        enc.update(JSON.stringify(state)),
        enc.final(),
        enc.getAuthTag(),
      ]).toString('base64url');
    },
    read(value: string, scope: string, now: number) {
      try {
        const data = Buffer.from(value, 'base64url');
        if (data.toString('base64url') !== value || data.length < 29) throw new Error();
        const dec = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
        dec.setAAD(Buffer.from(scope));
        dec.setAuthTag(data.subarray(-16));
        const parsed = cursor.parse(
          JSON.parse(Buffer.concat([dec.update(data.subarray(12, -16)), dec.final()]).toString()),
        );
        if (parsed.expiry <= now) throw new Error();
        return parsed;
      } catch {
        throw new ApplicationError(410);
      }
    },
  };
}
export function syncRoutes(app: FastifyInstance, auth: AuthGateway) {
  const api = app.withTypeProvider<ZodTypeProvider>(),
    codec = cursors();
  const base = '/api/v1/tenants/:tenantId/sync/';
  const meta = {
    tags: ['Mobile synchronization'],
    security: [{ bearerAuth: [] }],
    params: tenantParams,
    description:
      'Mobile only. Requires business.switch and customers.read or suppliers.read. Each collection is filtered by its own grant.',
  };
  api.post(
    base + 'devices',
    {
      bodyLimit: 1024,
      schema: {
        ...meta,
        summary: 'Register installation (API-093)',
        headers: z.object({ 'idempotency-key': uuid }),
        querystring: z.strictObject({}),
        body: z.strictObject({
          installationId: uuid,
          binding: proof,
          protocol: z.int().min(1).max(1),
        }),
        response: { 200: registered, 201: registered, ...errors },
      },
    },
    async (req, reply) => {
      const p = await auth.authenticate(req);
      if (p.client !== 'mobile') throw new ApplicationError(403);
      const { tenantId } = req.params,
        { installationId, binding } = req.body,
        key = req.headers['idempotency-key'];
      const hash = digest(binding),
        requestHash = digest(JSON.stringify([1, installationId, hash]));
      const result = await inAuthorizedTenant(
        app.database,
        tenantId,
        p,
        req.id,
        ['business.switch'],
        { lock: true, retry: true, resource: 'sync_installation' },
        async (tx, c) => {
          const { revision } = scope(p, c, tenantId),
            actorId = c.membershipId;
          await tx.syncActor(actorId);
          const old = await tx.syncInstallation.findFirst({
            where: { tenantId, actorId, OR: [{ installationId }, { clientKey: key }] },
          });
          const now = await tx.now();
          if (old && (old.requestHash !== requestHash || old.clientKey !== key))
            throw new ApplicationError(409);
          if (old && (old.revokedAt || old.expiresAt <= now)) throw new ApplicationError(410);
          const row = old
            ? { id: old.id, expires_at: old.expiresAt }
            : await tx.registerSync(actorId, installationId, key, hash, requestHash);
          if (!row) throw new ApplicationError(409);
          if (!old)
            await auditSuccess(
              tx,
              tenantId,
              actorId,
              req.id,
              'SYNC_REGISTERED',
              'sync_installation',
              row.id,
            );
          return {
            created: !old,
            data: {
              registrationId: row.id,
              protocol: 1,
              serverTime: now.toISOString(),
              scopeRevision: revision,
              expiresAt: row.expires_at.toISOString(),
            },
          };
        },
      );
      return reply.code(result.created ? 201 : 200).send(wrap(result.data, req.id));
    },
  );
  api.get(
    base + 'changes',
    {
      schema: {
        ...meta,
        summary: 'Read authorized directory changes (API-094)',
        headers: z.object({
          'x-kf-registration': uuid,
          'x-kf-binding': proof,
          'x-kf-cursor': z.string().min(1).max(2048).optional(),
        }),
        querystring: z.strictObject({ limit: z.coerce.number().int().min(1).max(100).default(50) }),
        response: { 200: page, ...errors },
      },
    },
    async (req) => {
      const p = await auth.authenticate(req);
      if (p.client !== 'mobile') throw new ApplicationError(403);
      const { tenantId } = req.params,
        id = req.headers['x-kf-registration'],
        limit = req.query.limit;
      return inAuthorizedTenant(
        app.database,
        tenantId,
        p,
        req.id,
        ['business.switch'],
        { retry: true, resource: 'sync_installation' },
        async (tx, c) => {
          const { revision, kinds } = scope(p, c, tenantId);
          await tx.syncActor(c.membershipId);
          const registered = await tx.syncInstallation.findFirst({
            where: { tenantId, actorId: c.membershipId, id },
          });
          if (
            !registered ||
            !timingSafeEqual(
              Buffer.from(registered.bindingHash),
              Buffer.from(digest(req.headers['x-kf-binding'])),
            )
          )
            throw new ApplicationError(403);
          const now = await tx.now();
          if (registered.revokedAt || registered.expiresAt <= now) throw new ApplicationError(410);
          const head = await tx.syncHead.findUnique({ where: { tenantId } });
          const high = head?.revision ?? 0n;
          const token = req.headers['x-kf-cursor'],
            aad = 'v1:' + revision + ':' + id;
          const at: Position = token
            ? codec.read(token, aad, now.getTime())
            : {
                snapshot: true,
                pos: String(high),
                fence: null,
                after: null,
                expiry: now.getTime() + 86400000,
              };
          if (BigInt(at.pos) < (head?.retainedFloor ?? 0n) || BigInt(at.pos) > high)
            throw new ApplicationError(410);
          const mode = at.snapshot ? ('snapshot' as const) : ('delta' as const);
          const changes: z.infer<typeof change>[] = [];
          let hasMore = false;
          const select = { id: true, kind: true, version: true, name: true, code: true };
          if (at.snapshot) {
            const parties = await tx.party.findMany({
              where: {
                tenantId,
                kind: { in: kinds },
                archivedAt: null,
                ...(at.after ? { id: { gt: at.after } } : {}),
              },
              select,
              orderBy: { id: 'asc' },
              take: limit + 1,
            });
            for (const party of parties.slice(0, limit)) {
              changes.push({ ...party, action: 'UPSERT' });
              at.after = party.id;
            }
            at.snapshot = parties.length > limit;
            if (!at.snapshot) at.fence = String(high);
            hasMore = at.snapshot || BigInt(at.pos) < high;
            if (!hasMore) at.fence = null;
          } else {
            const fence = at.fence === null ? high : BigInt(at.fence);
            if (fence > high) throw new ApplicationError(410);
            const events = await tx.syncPartyChange.findMany({
              where: {
                tenantId,
                kind: { in: kinds },
                revision: { gt: BigInt(at.pos), lte: fence },
              },
              select: { partyId: true, kind: true, revision: true, version: true, removed: true },
              orderBy: { revision: 'asc' },
              take: limit + 1,
            });
            const rows = await tx.party.findMany({
              where: {
                tenantId,
                id: { in: events.map((e) => e.partyId) },
                kind: { in: kinds },
                archivedAt: null,
              },
              select,
            });
            for (const e of events.slice(0, limit)) {
              const party = rows.find((r) => r.id === e.partyId && r.kind === e.kind);
              changes.push(
                party
                  ? { ...party, action: 'UPSERT' }
                  : { id: e.partyId, kind: e.kind, version: e.version, action: 'REMOVE' },
              );
              at.pos = String(e.revision);
            }
            hasMore = events.length > limit;
            if (!hasMore) at.pos = String(fence);
            at.fence = hasMore ? String(fence) : null;
          }
          if (Buffer.byteLength(JSON.stringify(changes)) > 254 * 1024)
            throw new ApplicationError(413);
          return wrap(
            {
              mode,
              scopeRevision: revision,
              changes,
              nextCursor: codec.issue(at, aad),
              hasMore,
              serverTime: now.toISOString(),
            },
            req.id,
          );
        },
      );
    },
  );
}
