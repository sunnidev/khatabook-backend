import { randomBytes, randomUUID, createHmac } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import type { FastifyRequest, FastifyReply } from 'fastify';
import type { PlatformConfig } from '../../config/platform.ts';
import type { AuthConfig } from '../../config/auth.ts';
import { type Tx, audit, operator } from '../../infrastructure/database/platform.ts';
import { ApplicationError } from '../../shared/problems.ts';
import { matches, acceptedStep, openFactor } from './factors.ts';

const access = '__Host-kf-plat-access',
  refresh = '__Secure-kf-plat-refresh',
  state = '__Host-kf-plat-state';
const options = { secure: true, httpOnly: true, sameSite: 'strict' as const, path: '/' };
const refreshOptions = { ...options, path: '/api/v1/platform/sessions' };
const random = () => randomBytes(32).toString('base64url');
export const recent = (date: Date) => Date.now() - date.getTime() <= 300000;
export function platformTokens(c: PlatformConfig, a: AuthConfig) {
  const key = Buffer.from(c.PLATFORM_SIGNING_KEY, 'hex'),
    issuer = a.AUTH_ISSUER + '/platform',
    audience = a.AUTH_PLATFORM_AUDIENCE;
  const mac = (purpose: string, value: string) =>
    createHmac('sha256', Buffer.from(c.PLATFORM_STATE_KEY, 'hex'))
      .update(purpose + ':' + value)
      .digest('base64url');
  function csrf(req: FastifyRequest, binding: string) {
    const nonce = req.cookies[state] ?? '',
      incoming = req.headers['x-csrf-token'];
    if (!nonce || typeof incoming !== 'string' || !matches(incoming, mac(binding, nonce)))
      throw new ApplicationError(403);
  }
  function bootstrap(req: FastifyRequest, reply: FastifyReply) {
    const nonce = req.cookies[state] || random();
    reply.setCookie(state, nonce, { ...options, maxAge: 28800 });
    return { csrfToken: mac('bootstrap', nonce), refreshCsrf: mac(nonce.slice(0, 36), nonce) };
  }
  async function verifyFactor(tx: Tx, id: string, proof: string) {
    const f = await tx.operatorMfaFactor.findUnique({ where: { userId: id } });
    if (!f) throw new ApplicationError(401);
    const counter = acceptedStep(
      openFactor(Buffer.from(c.PLATFORM_FACTOR_KEY, 'hex'), id, f.encryptedSecret),
      proof,
    );
    if (
      counter === undefined ||
      !(
        await tx.operatorMfaFactor.updateMany({
          where: { userId: id, lastCounter: { lt: BigInt(counter) } },
          data: { lastCounter: BigInt(counter) },
        })
      ).count
    )
      throw new ApplicationError(401);
  }
  async function issue(tx: Tx, id: string, sid: string, until: Date, nonce: string) {
    const value = sid + '.' + random();
    await tx.$executeRaw`INSERT INTO platform_refresh_verifiers(session_id,digest,expires_at) VALUES(${sid}::uuid,${mac('refresh', value)},${until})`;
    const token = await new SignJWT({ sid, scope: 'platform' })
      .setProtectedHeader({ alg: 'HS256', typ: 'platform+jwt' })
      .setAudience(audience)
      .setIssuer(issuer)
      .setSubject(id)
      .setIssuedAt()
      .setExpirationTime(
        Math.min(Math.floor(until.getTime() / 1000), Math.floor(Date.now() / 1000) + 300),
      )
      .sign(key);
    return {
      send(reply: FastifyReply) {
        const maxAge = Math.max(1, Math.floor((until.getTime() - Date.now()) / 1000));
        reply
          .setCookie(access, token, { ...options, maxAge: Math.min(maxAge, 300) })
          .setCookie(refresh, value, { ...refreshOptions, maxAge })
          .setCookie(state, nonce, { ...options, maxAge });
        return { sessionId: sid, csrfToken: mac(sid, nonce) };
      },
    };
  }
  async function login(tx: Tx, id: string, code: string, request: string) {
    await operator(tx, id);
    await verifyFactor(tx, id, code);
    const now = new Date(),
      until = new Date(now.getTime() + 28800000),
      sid = randomUUID();
    await tx.$executeRaw`INSERT INTO platform_sessions(id,user_id,created_at,last_seen_at,authenticated_at,expires_at) VALUES(${sid}::uuid,${id}::uuid,${now},${now},${now},${until})`;
    await audit(tx, request, id, 'LOGIN', 'session', sid);
    return issue(tx, id, sid, until, sid + '.' + random());
  }
  async function current(tx: Tx, sid: string, id?: string) {
    const now = new Date();
    const row = await tx.platformSession.updateMany({
      where: {
        id: sid,
        ...(id ? { userId: id } : {}),
        revokedAt: null,
        expiresAt: { gt: now },
        lastSeenAt: { gt: new Date(now.getTime() - 3600000) },
      },
      data: { lastSeenAt: now },
    });
    if (row.count !== 1) throw new ApplicationError(401);
    const session = await tx.platformSession.findUniqueOrThrow({ where: { id: sid } });
    return {
      ...(await operator(tx, session.userId)),
      id: session.userId,
      sid,
      at: session.authenticatedAt,
      expires: session.expiresAt,
    };
  }
  async function guard(tx: Tx, req: FastifyRequest) {
    const data = await jwtVerify(req.cookies[access] ?? '', key, {
      issuer,
      audience,
      algorithms: ['HS256'],
      typ: 'platform+jwt',
      requiredClaims: ['exp', 'iat', 'sub', 'sid'],
      maxTokenAge: 300,
    }).catch(() => undefined);
    const p = data?.payload;
    if (!p || p.scope !== 'platform' || typeof p.sid !== 'string' || !p.sub || p.aud !== audience)
      throw new ApplicationError(401);
    if (req.method !== 'GET') csrf(req, p.sid);
    return current(tx, p.sid, p.sub);
  }
  async function rotate(tx: Tx, req: FastifyRequest) {
    const value = req.cookies[refresh] ?? '',
      sid = value.split('.')[0];
    if (!sid || !/^[a-f0-9-]{36}\.[\w-]{43}$/.test(value)) throw new ApplicationError(401);
    csrf(req, sid);
    const digest = mac('refresh', value);
    const row = await tx.platformRefreshVerifier.findUnique({ where: { digest } });
    if (!row || row.sessionId !== sid || row.expiresAt <= new Date())
      throw new ApplicationError(401);
    const who = await current(tx, sid);
    if (
      !(
        await tx.platformRefreshVerifier.updateMany({
          where: { digest, consumedAt: null },
          data: { consumedAt: new Date() },
        })
      ).count
    ) {
      await tx.platformSession.updateMany({ where: { id: sid }, data: { revokedAt: new Date() } });
      await audit(tx, req.id, who.id, 'REFRESH_REUSE', 'session', sid, undefined, 'DENIED');
      return null;
    }
    return issue(tx, who.id, sid, who.expires, req.cookies[state] ?? '');
  }
  return {
    guard,
    login,
    rotate,
    csrf,
    bootstrap,
    verifyFactor,
    proof: (req: FastifyRequest, sid: string) => mac(sid, req.cookies[state] ?? ''),
    clear(reply: FastifyReply) {
      reply
        .clearCookie(access, options)
        .clearCookie(refresh, refreshOptions)
        .clearCookie(state, options);
    },
  };
}
export type Actor = Awaited<ReturnType<ReturnType<typeof platformTokens>['guard']>>;
