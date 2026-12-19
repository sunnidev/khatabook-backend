import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuthGateway } from '../auth/routes.ts';
import type { AuthConfig } from '../../config/auth.ts';
import type { PlatformConfig } from '../../config/platform.ts';
import { ApplicationError, problemContent } from '../../shared/problems.ts';
import {
  audit,
  lockConsole,
  platformStore,
  type Tx,
} from '../../infrastructure/database/platform.ts';
import { consoleData } from '../../infrastructure/database/console.ts';
import { platformTokens, recent, type Actor } from './auth.ts';
import * as d from './schemas.ts';

const root = '/api/v1/platform/';
const faults = {
  400: problemContent(400, true),
  401: problemContent(401),
  403: problemContent(403),
  404: problemContent(404),
  409: problemContent(409),
  413: problemContent(413),
  414: problemContent(414),
  415: problemContent(415),
  429: problemContent(429),
  500: problemContent(500),
  503: problemContent(503),
};
function schema(summary: string, result: z.ZodType, guard = 'platformAccess') {
  return {
    tags: ['Platform'],
    summary,
    security: guard ? [{ [guard]: [] }] : [],
    querystring: d.empty,
    response: { 200: result, ...faults },
  };
}
const wire = (v: unknown): unknown => JSON.parse(JSON.stringify(v));
export function platformRoutes(
  app: FastifyInstance,
  config: PlatformConfig,
  auth: AuthConfig,
  identity: AuthGateway,
) {
  const store = platformStore(config.PLATFORM_DATABASE_URL),
    tokens = platformTokens(config, auth);
  app.addHook('onClose', () => store.close());
  function boundary(req: FastifyRequest) {
    if (req.headers.authorization || req.headers['x-kf-client']) throw new ApplicationError(401);
    if (req.method !== 'GET' && req.headers.origin !== auth.AUTH_WEB_ORIGIN)
      throw new ApplicationError(403);
  }
  async function denied(
    req: FastifyRequest,
    action: string,
    actor: string | null,
    target: string,
    error: unknown,
  ): Promise<never> {
    if (error instanceof ApplicationError && error.status < 500)
      await store.run((tx) =>
        audit(tx, req.id, actor, action, 'platform', target, undefined, 'DENIED'),
      );
    throw error;
  }
  app.get(
    root + 'csrf',
    { schema: schema('Platform browser CSRF bootstrap', d.bootstrap, '') },
    (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      boundary(req);
      return tokens.bootstrap(req, reply);
    },
  );
  app.post(
    root + 'sessions',
    { schema: { ...schema('API-006 Operator login with MFA', d.issued, ''), body: d.login } },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      let id: string | undefined;
      try {
        boundary(req);
        tokens.csrf(req, 'bootstrap');
        const b = d.login.parse(req.body);
        if (!(await identity.limit(req, reply, 'platform-login', b.email))) return reply;
        id = await identity.checkOperator(b.email, b.password);
        if (!id) throw new ApplicationError(401);
        const operatorId = id;
        const result = await store.run(async (tx) => {
          await lockConsole(tx, false);
          return tokens.login(tx, operatorId, b.code, req.id);
        });
        return result.send(reply);
      } catch (e) {
        return denied(req, 'LOGIN', id ?? null, id ?? req.id, e);
      }
    },
  );
  app.post(
    root + 'sessions/refresh',
    {
      schema: { ...schema('Rotate platform verifier', d.issued, 'platformRefresh'), body: d.empty },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      boundary(req);
      if (!(await identity.limit(req, reply, 'refresh', 'platform:' + req.ip))) return reply;
      const result = await store.run(async (tx) => {
        await lockConsole(tx, false);
        return tokens.rotate(tx, req);
      });
      if (!result) {
        tokens.clear(reply);
        throw new ApplicationError(401);
      }
      return result.send(reply);
    },
  );

  interface Context {
    tx: Tx;
    who: Actor;
    data: ReturnType<typeof consoleData>;
    target: string;
    req: FastifyRequest;
  }
  function route<T extends z.ZodType>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    title: string,
    permission: string | null,
    input: T,
    output: z.ZodType,
    fn: (c: Context, b: z.infer<T>) => Promise<unknown>,
  ) {
    const get = method === 'GET',
      param = path.includes(':id'),
      op = title.split(' ')[0] ?? title;
    const keyed = ['API-078', 'API-086', 'API-087'].includes(op);
    app.route({
      method,
      url: root + path,
      schema: {
        ...schema(title, output),
        ...(get ? { querystring: input } : method === 'DELETE' ? {} : { body: input }),
        ...(param ? { params: d.param } : {}),
      },
      handler: async (req, reply) => {
        reply.header('cache-control', 'private, no-store');
        let actor: string | null = null,
          replay = false;
        const target = param ? d.param.parse(req.params).id : req.id;
        try {
          boundary(req);
          if (!get && method !== 'DELETE' && req.body === undefined)
            throw new ApplicationError(400);
          const b = input.parse(get ? req.query : method === 'DELETE' ? {} : req.body);
          if (!get && !(await identity.limit(req, reply, 'platform-' + op, req.ip))) return reply;
          const result = await store.run(async (tx) => {
            await lockConsole(tx, !get && permission !== null);
            const who = await tokens.guard(tx, req);
            actor = who.id;
            if (permission !== null && !who.permissions.includes('platform.' + permission))
              throw new ApplicationError(403);
            if (
              (['API-078', 'API-080', 'API-082', 'API-087', 'API-090'].includes(op) ||
                (method === 'DELETE' && target !== who.sid)) &&
              !recent(who.at)
            )
              throw new ApplicationError(403);
            const work = async () =>
              output.parse(
                wire(await fn({ tx, who, data: consoleData(tx, who, req.id), target, req }, b)),
              );
            if (!keyed) return work();
            const key = req.headers['idempotency-key'];
            if (typeof key !== 'string' || !/^[\x21-\x7e]{8,128}$/.test(key))
              throw new ApplicationError(400);
            const fingerprint = createHash('sha256')
              .update(JSON.stringify([path, param ? target : null, b]))
              .digest('hex');
            const where = { actorId: who.id, operation: op, key };
            const saved = await tx.platformOperationIntent.findFirst({
              where,
              select: { fingerprint: true, result: true },
            });
            if (saved) {
              if (saved.fingerprint !== fingerprint) throw new ApplicationError(409);
              replay = true;
              return output.parse(saved.result);
            }
            const value = await work();
            await tx.$executeRaw`INSERT INTO platform_operation_intents(actor_id,operation,key,fingerprint,result) VALUES(${who.id}::uuid,${op},${key},${fingerprint},${JSON.stringify(value)}::jsonb)`;
            return value;
          });
          if (replay) reply.header('idempotency-replayed', 'true');
          if (
            path === 'logout' ||
            (method === 'DELETE' && (result as { current?: boolean }).current)
          )
            tokens.clear(reply);
          return result;
        } catch (error) {
          return denied(req, op, actor, target, error);
        }
      },
    });
  }
  route('GET', 'me', 'Operator profile', null, d.empty, d.profile, ({ who, req }) =>
    Promise.resolve({
      id: who.id,
      email: who.email,
      roles: who.roles,
      permissions: who.permissions,
      sessionId: who.sid,
      authenticatedAt: who.at,
      csrfToken: tokens.proof(req, who.sid),
    }),
  );
  route('GET', 'sessions', 'Operator sessions', null, d.empty, d.sessions, async ({ tx, who }) => {
    const rows = await tx.platformSession.findMany({
      where: {
        userId: who.id,
        revokedAt: null,
        expiresAt: { gt: new Date() },
        lastSeenAt: { gt: new Date(Date.now() - 3600000) },
      },
      select: { id: true, createdAt: true, lastSeenAt: true, expiresAt: true },
      orderBy: { lastSeenAt: 'desc' },
      take: 50,
    });
    return rows.map((r) => ({ ...r, current: r.id === who.sid }));
  });
  route(
    'POST',
    'sessions/step-up',
    'Step-up verification',
    null,
    d.step,
    d.ack,
    async ({ tx, who, req }, b) => {
      if ((await identity.checkOperator(who.email, b.password)) !== who.id)
        throw new ApplicationError(401);
      await tokens.verifyFactor(tx, who.id, b.code);
      await tx.platformSession.updateMany({
        where: { id: who.sid },
        data: { authenticatedAt: new Date() },
      });
      await audit(tx, req.id, who.id, 'STEP_UP', 'session', who.sid);
      return { ok: true };
    },
  );
  async function revoke({ tx, who, req, target }: Context) {
    const sid = req.method === 'DELETE' ? target : who.sid;
    if (
      !(
        await tx.platformSession.updateMany({
          where: { id: sid, userId: who.id, revokedAt: null },
          data: { revokedAt: new Date() },
        })
      ).count
    )
      throw new ApplicationError(404);
    await audit(tx, req.id, who.id, req.method === 'DELETE' ? 'REVOKE' : 'LOGOUT', 'session', sid);
    return { ok: true, current: sid === who.sid };
  }
  const revoked = d.ack.extend({ current: z.boolean() });
  route('POST', 'logout', 'Logout operator', null, d.empty, revoked, revoke);
  route('DELETE', 'sessions/:id', 'Revoke session', null, d.empty, revoked, revoke);
  route(
    'GET',
    'dashboard',
    'API-075 Registry totals',
    'analytics.read',
    d.empty,
    d.dashboard,
    (c) => c.data.dashboard(),
  );
  route(
    'GET',
    'tenants',
    'API-076 Business directory',
    'tenants.read',
    d.businesses,
    d.directory,
    (c, b) => c.data.businesses(b),
  );
  route('GET', 'tenants/:id', 'API-077 Business detail', 'tenants.read', d.empty, d.detail, (c) =>
    c.data.detail(c.target),
  );
  route(
    'POST',
    'tenants/:id/transitions',
    'API-078 Change status',
    'tenants.manage',
    d.transition,
    d.status,
    (c, b) => c.data.transition(c.target, b),
  );
  route('GET', 'users', 'API-079 User directory', 'users.read', d.users, d.people, (c, b) =>
    c.data.users(b),
  );
  route(
    'PATCH',
    'users/:id',
    'API-080 Change eligibility',
    'users.manage',
    d.account,
    d.changed,
    (c, b) => c.data.account(c.target, b),
  );
  route('GET', 'roles', 'API-081 Operator roles', 'roles.read', d.paging, d.roles, (c, b) =>
    c.data.roles(b),
  );
  route(
    'PATCH',
    'roles/:id',
    'API-082 Change grants',
    'roles.manage',
    d.grants,
    d.changed,
    (c, b) => c.data.grants(c.target, b),
  );
  route(
    'GET',
    'analytics',
    'API-083 Registrations by UTC month',
    'analytics.read',
    d.range,
    d.series,
    (c, b) => c.data.analytics(b),
  );
  route('GET', 'audit', 'API-084 Audit trail', 'audit.read', d.audits, d.auditPage, (c, b) =>
    c.data.events(b),
  );
  route(
    'GET',
    'announcements',
    'API-085 Announcements',
    'announcements.read',
    d.notices,
    d.announcements,
    (c, b) => c.data.announcements(b),
  );
  route(
    'POST',
    'announcements',
    'API-086 Create draft',
    'announcements.create',
    d.draft,
    d.created,
    (c, b) => c.data.create(b),
  );
  route(
    'POST',
    'announcements/:id/publish',
    'API-087 Independent publication',
    'announcements.approve',
    d.empty,
    d.published,
    (c) => c.data.publish(c.target),
  );
  route(
    'GET',
    'health',
    'API-088 Component observations',
    'health.read',
    d.empty,
    d.health,
    async () => {
      const redis = await app.cache.ready().catch(() => false);
      return {
        checkedAt: new Date(),
        signals: ['api', 'postgres', 'redis', 'bullmq', 'storage', 'backup'].map((service, i) => ({
          service,
          status: i < 2 || (i === 2 && redis) ? 'ready' : 'unavailable',
        })),
      };
    },
  );
  route('GET', 'settings', 'API-089 Display settings', 'settings.read', d.empty, d.settings, (c) =>
    c.data.settings(),
  );
  route(
    'PATCH',
    'settings',
    'API-090 Update display settings',
    'settings.manage',
    d.save,
    d.settings,
    (c, b) => c.data.save(b),
  );
}
