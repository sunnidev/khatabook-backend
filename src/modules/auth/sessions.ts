import type { AuthConfig } from '../../config/auth.ts';
import type { Identity, Store, Account, Family } from '../../infrastructure/database/identity.ts';
import { ApplicationError } from '../../shared/problems.ts';
import { secret, type Client, type Tokens } from './tokens.ts';
import type { Passwords } from './accounts.ts';

export type Principal = Readonly<{
  userId: string;
  sessionId: string;
  client: Client;
  emailVerified: true;
  authenticatedAt: number;
}>;
export interface Context {
  client: Client;
  request: string;
  bound?: string;
}
function denied(): never {
  throw new ApplicationError(401);
}
export function sessions(c: AuthConfig, store: Store, tokens: Tokens, passwords: Passwords) {
  const digest = (client: Client, token: string) => tokens.mac('refresh', client, token);
  async function credentials(
    repo: Identity,
    user: string,
    family: Pick<Family, 'id' | 'expires_at'>,
    client: Client,
  ) {
    const refreshToken = secret();
    await repo.insertVerifier(
      family.id,
      digest(client, refreshToken),
      family.expires_at,
      c.AUTH_IDLE_SECONDS,
    );
    const accessToken = await tokens.issue(user, family.id, client);
    return { accessToken, refreshToken, sessionId: family.id, expiresAt: family.expires_at };
  }
  async function login(ctx: Context, email: string, password: string) {
    const initial = await store.transaction(async (repo) => {
      const id = await repo.lookup(email);
      return id && { id: id.id, hash: await repo.password(id.id) };
    });
    const matches = await passwords.check(password, initial?.hash);
    const upgrade =
      matches && initial?.hash && passwords.needsUpgrade(initial.hash)
        ? await passwords.encode(password)
        : undefined;
    const result = await store.transaction(async (repo) => {
      const user = initial && (await repo.lock(initial.id));
      if (
        !user ||
        !matches ||
        !user.verified ||
        user.blocked ||
        initial?.hash !== (await repo.password(user.id))
      ) {
        if (user?.blocked) await repo.revoke(user.id);
        await repo.audit(
          ctx.request,
          user?.blocked
            ? user.operator
              ? 'PRIVILEGED_AUTHENTICATION_DENIED'
              : 'ACCOUNT_DISABLED_ACCESS_DENIED'
            : 'LOGIN_FAILED',
          user?.id,
          undefined,
          'DENIED',
        );
        return;
      }
      if (upgrade) await repo.replace(user.id, upgrade);
      const family = await repo.start(
        user.id,
        ctx.client === 'web' ? 'Web browser' : 'Mobile app',
        c.AUTH_ABSOLUTE_SECONDS,
      );
      const creds = await credentials(repo, user.id, family, ctx.client);
      await repo.audit(ctx.request, 'LOGIN_SUCCEEDED', user.id, family.id);
      await repo.audit(ctx.request, 'SESSION_CREATED', user.id, family.id);
      return creds;
    });
    return result ?? denied();
  }
  async function renew(ctx: Context, token: string, logout: boolean) {
    const hash = digest(ctx.client, token);
    const result = await store.transaction(async (repo) => {
      const owner = await repo.owner(hash);
      const user = owner && (await repo.lock(owner.user_id));
      if (!user) return;
      const session = await repo.verifier(hash);
      if (
        !session ||
        session.user_id !== user.id ||
        (ctx.bound !== undefined && session.id !== ctx.bound)
      )
        return;
      if (user.blocked || !user.verified) {
        await repo.revoke(user.id);
        await repo.audit(
          ctx.request,
          user.operator ? 'PRIVILEGED_AUTHENTICATION_DENIED' : 'ACCOUNT_DISABLED_ACCESS_DENIED',
          user.id,
          session.id,
          'DENIED',
        );
        return;
      }
      if (!session.active) return;
      if (session.used || logout) {
        await repo.revoke(user.id, session.id);
        await repo.audit(
          ctx.request,
          session.used ? 'REFRESH_REUSE_DETECTED' : 'LOGOUT',
          user.id,
          session.id,
          session.used ? 'DENIED' : 'SUCCESS',
        );
        return;
      }
      if (!session.valid || !(await repo.consumeRefresh(hash))) return;
      const next = await credentials(repo, user.id, session, ctx.client);
      await repo.audit(ctx.request, 'TOKEN_REFRESHED', user.id, session.id);
      return next;
    });
    // A replay denial must happen after the revocation commits.
    if (!logout && !result) denied();
    return result;
  }
  async function authorize(ctx: Context, access: string, attach: (p: Principal) => void) {
    const jwt = await tokens.validate(access, ctx.client);
    if (ctx.bound !== undefined && ctx.bound !== jwt.sid) throw new ApplicationError(403);
    async function run<T>(
      work: (repo: Identity, principal: Principal, user: Account) => Promise<T>,
    ) {
      const outcome = await store.transaction(async (repo) => {
        const user = await repo.lock(jwt.sub);
        if (!user) return;
        if (user.blocked || !user.verified) {
          await repo.revoke(user.id);
          await repo.audit(
            ctx.request,
            user.operator ? 'PRIVILEGED_AUTHENTICATION_DENIED' : 'ACCOUNT_DISABLED_ACCESS_DENIED',
            user.id,
            jwt.sid,
            'DENIED',
          );
          return;
        }
        const session = await repo.current(user.id, jwt.sid);
        if (!session?.active || jwt.exp + 3 <= Date.now() / 1000) return;
        const principal: Principal = Object.freeze({
          userId: user.id,
          sessionId: jwt.sid,
          authenticatedAt: session.created_at.getTime(),
          emailVerified: true,
          client: ctx.client,
        });
        attach(principal);
        return { value: await work(repo, principal, user) };
      });
      if (!outcome) return denied();
      return outcome.value;
    }
    return {
      profile: () => run((_repo, p, user) => Promise.resolve({ ...p, email: user.email })),
      list: () =>
        run(async (repo, p) =>
          (await repo.sessions(p.userId)).map((s) => ({
            id: s.id,
            device: s.label,
            current: s.id === p.sessionId,
            createdAt: s.created_at.toISOString(),
            lastActiveAt: s.issued_at.toISOString(),
            expiresAt: s.expires_at.toISOString(),
          })),
        ),
      revoke: (id?: string) =>
        run(async (repo, p) => {
          if (!id && Date.now() - p.authenticatedAt > 300000) throw new ApplicationError(403);
          const count = await repo.revoke(p.userId, id);
          if (!count && id) throw new ApplicationError(404);
          await repo.audit(
            ctx.request,
            id ? 'SESSION_REVOKED' : 'LOGOUT_ALL',
            p.userId,
            id ?? p.sessionId,
          );
          return !id || id === p.sessionId;
        }),
      async change(current: string, next: string) {
        const previous = await run((repo, p) => repo.password(p.userId));
        if (!previous || !(await passwords.check(current, previous)) || current === next) denied();
        const hash = await passwords.encode(next);
        await run(async (repo, p) => {
          if ((await repo.password(p.userId)) !== previous) denied();
          await repo.replace(p.userId, hash);
          await repo.retire(p.userId, 'RESET');
          await repo.revoke(p.userId);
          await repo.audit(ctx.request, 'PASSWORD_CHANGED', p.userId, p.sessionId);
        });
      },
    };
  }
  return { login, renew, authorize };
}
