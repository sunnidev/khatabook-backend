import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import fastifyCookie from '@fastify/cookie';
import type { Config } from '../../config/env.ts';
import { identityStore } from '../../infrastructure/database/identity.ts';
import { ApplicationError, problemContent } from '../../shared/problems.ts';
import { accounts } from './accounts.ts';
import { sessions, type Principal } from './sessions.ts';
import { passwordService, email, newPassword, password } from './password.ts';
import { dispatcher, localMail, type Notice, type Transport } from './mail.ts';
import { secret, tokenService } from './tokens.ts';
import { clientContext, bootstrap, accessToken, refreshToken, deliver, clear } from './clients.ts';
import { abuse } from './limits.ts';

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
  }
}
const empty = z.strictObject({});
const ack = z.strictObject({ accepted: z.literal(true) }).meta({ examples: [{ accepted: true }] });
const accepted = { accepted: true } as const;
const proof = z.string().regex(/^[\w-]{43}$/);
const rotate = z.strictObject({ refreshToken: proof.optional() });
const csrf = z.string();
const sessionId = z.uuid().meta({ examples: ['43a9c4b1-059f-4603-b7a9-d58055ff75cd'] });
const pair = z.union([
  z.strictObject({ sessionId, accessToken: z.string(), refreshToken: proof }),
  z.strictObject({ sessionId, csrfToken: csrf }),
]);
const profile = z.strictObject({
  userId: z.uuid(),
  sessionId,
  client: z.enum(['web', 'mobile']),
  emailVerified: z.literal(true),
  authenticatedAt: z.number(),
  email: z.email(),
});
const list = z.array(
  z.strictObject({
    id: z.uuid(),
    device: z.string(),
    current: z.boolean(),
    createdAt: z.iso.datetime(),
    lastActiveAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  }),
);
const common = {
  400: problemContent(400, true),
  401: problemContent(401),
  403: problemContent(403),
  404: problemContent(404),
  413: problemContent(413),
  414: problemContent(414),
  415: problemContent(415),
  429: problemContent(429),
  500: problemContent(500),
  503: problemContent(503),
};
const schema = <T extends z.ZodType>(
  summary: string,
  success: T,
  guard: 'self' | 'renew' | 'public' = 'public',
) => ({
  summary,
  tags: ['Authentication'],
  querystring: empty,
  description:
    (summary.includes('CSRF')
      ? 'Browser only. Send the configured Origin or Sec-Fetch-Site same-origin.'
      : 'Web mutations require exact Origin, the state cookie and X-CSRF-Token. Native requests require X-KF-Client: mobile and no cookies or Origin. ') +
    (guard === 'renew'
      ? 'Always supply a refresh credential. Send {} with the HttpOnly refresh cookie or include refreshToken in the native JSON body. '
      : '') +
    (Object.is(success, pair)
      ? 'Web returns sessionId and csrfToken with Secure HttpOnly cookies. Native returns the token pair.'
      : ''),
  security:
    guard === 'self'
      ? [{ bearerAuth: [] }, { webAccess: [] }]
      : guard === 'renew'
        ? [{ webRefresh: [] }, {}]
        : [],
  response: { 200: success, ...common },
});
export type AuthPrincipal = Principal & Readonly<{ email: string }>;
export interface AuthGateway {
  checkOperator(this: void, email: string, password: string): Promise<string | undefined>;
  authenticate(this: void, req: FastifyRequest): Promise<AuthPrincipal>;
  isEligibleUser(this: void, userId: string): Promise<boolean>;
  mac(this: void, purpose: string, ...values: string[]): string;
  secret(this: void): string;
  deliver(this: void, notice: Notice | undefined): void;
  limit(
    this: void,
    req: FastifyRequest,
    reply: FastifyReply,
    purpose: string,
    value: string,
  ): Promise<boolean>;
  enforce(this: void, req: FastifyRequest): Promise<void>;
}
const auth = '/api/v1/auth/';
export async function authRoutes(
  app: FastifyInstance,
  config: Config,
  transport?: Transport,
): Promise<AuthGateway | undefined> {
  const c = config.auth;
  if (!c) return;
  const tokens = tokenService(c);
  const hashes = passwordService(c);
  await hashes.ready;
  const db = identityStore(config, c, () => app.log.warn('Identity pool unavailable'));
  const mail = dispatcher(transport ?? localMail(c), () =>
    app.log.warn('Local mail delivery failed'),
  );
  app.addHook('onClose', async () => {
    await mail.close();
    await db.close();
  });
  app.decorateRequest('principal', null);
  app.decorate('identityReady', db.ready);
  await app.register(fastifyCookie);
  const service = accounts(c, db, tokens, hashes, mail);
  const session = sessions(c, db, tokens, hashes);
  const limit = abuse(app, config, c, tokens, db);
  const api = app.withTypeProvider<ZodTypeProvider>();
  const context = (req: FastifyRequest) => clientContext(req, c, tokens);
  async function guard(req: FastifyRequest) {
    const ctx = context(req);
    return session.authorize(ctx, accessToken(req, ctx), (p) => {
      req.principal = p;
    });
  }
  const enforce = (req: FastifyRequest) => {
    context(req);
    return Promise.resolve();
  };
  api.get(
    auth + 'csrf',
    { schema: schema('Get a short-lived browser CSRF proof', z.strictObject({ csrfToken: csrf })) },
    (req, reply) => bootstrap(req, reply, c, tokens),
  );
  api.post(
    auth + 'registrations',
    {
      onRequest: enforce,
      schema: {
        ...schema('Register a pending identity', ack),
        body: z.strictObject({ email, password: newPassword }),
      },
    },
    async (req, reply) => {
      if (!(await limit(req, reply, 'register', req.body.email))) return reply;
      await service.register(req.body.email, req.body.password, req.id);
      return accepted;
    },
  );
  for (const action of ['recovery', 'resend-verification']) {
    const reset = action === 'recovery';
    api.post(
      auth + action,
      {
        onRequest: enforce,
        schema: {
          ...schema(reset ? 'Request password recovery' : 'Resend verification', ack),
          body: z.strictObject({ email }),
        },
      },
      async (req, reply) => {
        if (!(await limit(req, reply, reset ? 'forgot' : 'resend', req.body.email))) return reply;
        await service.resend(req.body.email, reset ? 'RESET' : 'VERIFY', req.id);
        return accepted;
      },
    );
  }
  api.post(
    auth + 'verifications',
    {
      onRequest: enforce,
      schema: { ...schema('Consume a verification proof', ack), body: z.strictObject({ proof }) },
    },
    async (req, reply) => {
      if (!(await limit(req, reply, 'verify', req.body.proof))) return reply;
      await service.redeem(req.body.proof, req.id);
      return accepted;
    },
  );
  api.post(
    auth + 'resets',
    {
      onRequest: enforce,
      schema: {
        ...schema('Replace a password and revoke sessions', ack),
        body: z.strictObject({ proof, password: newPassword }),
      },
    },
    async (req, reply) => {
      if (!(await limit(req, reply, 'reset', req.body.proof))) return reply;
      await service.redeem(req.body.proof, req.id, req.body.password);
      if (context(req).client === 'web') clear(reply);
      return accepted;
    },
  );
  api.post(
    auth + 'sessions',
    {
      onRequest: enforce,
      schema: {
        ...schema('Open a verified business session', pair),
        body: z.strictObject({ email, password }),
      },
    },
    async (req, reply) => {
      const ctx = context(req);
      if (!(await limit(req, reply, 'login', req.body.email))) return reply;
      const credentials = await session.login(ctx, req.body.email, req.body.password);
      return deliver(reply, ctx, tokens, c, credentials);
    },
  );
  api.post(
    auth + 'refresh',
    {
      onRequest: enforce,
      schema: { ...schema('Rotate one refresh family', pair, 'renew'), body: rotate },
    },
    async (req, reply) => {
      const ctx = context(req);
      const token = refreshToken(req, ctx, req.body);
      if (!(await limit(req, reply, 'refresh', token))) return reply;
      const result = await session.renew(ctx, token, false);
      if (!result) throw new ApplicationError(401);
      return deliver(reply, ctx, tokens, c, result);
    },
  );
  api.post(
    auth + 'logout',
    {
      onRequest: enforce,
      schema: {
        ...schema('Revoke current family using refresh proof', ack, 'renew'),
        body: rotate,
      },
    },
    async (req, reply) => {
      const ctx = context(req);
      await session.renew(ctx, refreshToken(req, ctx, req.body), true);
      if (ctx.client === 'web') clear(reply);
      return accepted;
    },
  );
  api.get(
    '/api/v1/me',
    { schema: schema('Read current global identity', profile, 'self') },
    async (req) => (await guard(req)).profile(),
  );
  api.get(
    '/api/v1/me/sessions',
    { schema: schema('List active personal sessions', list, 'self') },
    async (req) => (await guard(req)).list(),
  );
  api.delete(
    '/api/v1/me/sessions/:id',
    {
      schema: {
        ...schema('Revoke one owned session', ack, 'self'),
        params: z.strictObject({ id: z.uuid() }),
      },
    },
    async (req, reply) => {
      if ((await (await guard(req)).revoke(req.params.id)) && context(req).client === 'web')
        clear(reply);
      return accepted;
    },
  );
  api.post(
    auth + 'logout-all',
    { schema: { ...schema('Revoke all sessions after recent login', ack, 'self'), body: empty } },
    async (req, reply) => {
      await (await guard(req)).revoke();
      if (context(req).client === 'web') clear(reply);
      return accepted;
    },
  );
  api.post(
    auth + 'change-password',
    {
      schema: {
        ...schema('Change password and end sessions', ack, 'self'),
        body: z.strictObject({ currentPassword: password, newPassword }),
      },
    },
    async (req, reply) => {
      const subject = await guard(req);
      const user = await subject.profile();
      if (!(await limit(req, reply, 'change', user.userId))) return reply;
      await subject.change(req.body.currentPassword, req.body.newPassword);
      if (context(req).client === 'web') clear(reply);
      return accepted;
    },
  );
  return Object.freeze({
    async checkOperator(email: string, password: string) {
      if (!config.platform) return;
      const candidate = await db.transaction(async (repo) => {
        const account = await repo.lookup(email);
        if (!account) return;
        const user = await repo.lock(account.id);
        if (!user?.operator || !user.verified) return;
        return { id: account.id, hash: await repo.password(account.id) };
      });
      return (await hashes.check(password, candidate?.hash)) ? candidate?.id : undefined;
    },
    async authenticate(req: FastifyRequest): Promise<AuthPrincipal> {
      const subject = await guard(req);
      return Object.freeze(await subject.profile());
    },
    isEligibleUser(userId: string): Promise<boolean> {
      return db.transaction((repo) => repo.isEligible(userId));
    },
    mac: (purpose: string, ...values: string[]) => tokens.mac(purpose, ...values),
    secret,
    deliver: (notice: Notice | undefined) => {
      mail.deliver(notice);
    },
    limit,
    enforce,
  });
}
