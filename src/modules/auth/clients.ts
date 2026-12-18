import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuthConfig } from '../../config/auth.ts';
import { ApplicationError } from '../../shared/problems.ts';
import { secret, type Tokens } from './tokens.ts';
import type { Context } from './sessions.ts';
const state = '__Host-kf-state';
const access = '__Host-kf-access';
const refresh = '__Secure-kf-refresh';
const cookie = { secure: true, httpOnly: true, sameSite: 'lax', path: '/' } as const;
const narrow = { ...cookie, path: '/api/v1/auth' };
function forbidden(): never {
  throw new ApplicationError(403);
}
export function clientContext(
  req: FastifyRequest,
  c: AuthConfig,
  tokens: Tokens,
  bootstrap = false,
): Context {
  const request = req.id;
  const mode = req.headers['x-kf-client'];
  const auth = req.headers.authorization;
  if (mode === 'mobile') {
    if (
      req.headers.cookie !== undefined ||
      req.headers.origin !== undefined ||
      req.headers['sec-fetch-site'] !== undefined ||
      bootstrap
    )
      forbidden();
    return { client: 'mobile', request };
  }
  if (
    auth !== undefined ||
    mode !== undefined ||
    (req.headers.origin !== undefined && req.headers.origin !== c.AUTH_WEB_ORIGIN)
  )
    forbidden();
  const present = (req.headers.cookie ?? '').split(';').map((pair) => pair.trim().split('=')[0]);
  for (const name of [access, refresh, state])
    if (present.filter((k) => k === name).length > 1) forbidden();
  const ctx: Context = { client: 'web', request };
  if (req.method !== 'GET') {
    if (req.headers.origin !== c.AUTH_WEB_ORIGIN) forbidden();
    const token = req.headers['x-csrf-token'];
    const binding = req.cookies[state];
    if (typeof token !== 'string' || !binding) forbidden();
    tokens.checkCsrf(binding, token);
    ctx.bound = binding.split('.')[0] ?? '';
  }
  return ctx;
}
export function bootstrap(req: FastifyRequest, reply: FastifyReply, c: AuthConfig, tokens: Tokens) {
  clientContext(req, c, tokens, true);
  if (req.headers.origin !== c.AUTH_WEB_ORIGIN && req.headers['sec-fetch-site'] !== 'same-origin')
    forbidden();
  let binding = req.cookies[state];
  if (!binding) {
    binding = 'pre.' + secret();
    reply.setCookie(state, binding, { ...cookie, maxAge: 600 });
  }
  return { csrfToken: tokens.csrf(binding) };
}
export function accessToken(req: FastifyRequest, ctx: Context) {
  const value =
    ctx.client === 'web'
      ? req.cookies[access]
      : req.headers.authorization?.match(/^Bearer ([\w.-]+)$/)?.[1];
  if (!value || value.length > 2048) throw new ApplicationError(401);
  return value;
}
export function refreshToken(
  req: FastifyRequest,
  ctx: Context,
  body: { refreshToken?: string | undefined },
) {
  if (req.headers.authorization || (ctx.client === 'web' && body.refreshToken !== undefined))
    forbidden();
  const value = ctx.client === 'web' ? req.cookies[refresh] : body.refreshToken;
  if (!value || !/^[-\w]{43}$/.test(value)) throw new ApplicationError(401);
  return value;
}
export function clear(reply: FastifyReply) {
  reply.clearCookie(refresh, narrow).clearCookie(access, cookie).clearCookie(state, cookie);
}
export function deliver(
  reply: FastifyReply,
  ctx: Context,
  tokens: Tokens,
  c: AuthConfig,
  creds: { sessionId: string; accessToken: string; refreshToken: string; expiresAt: Date },
) {
  const { sessionId, accessToken, refreshToken, expiresAt } = creds;
  if (ctx.client === 'mobile') return { sessionId, accessToken, refreshToken };
  const binding = sessionId + '.' + secret();
  const maxAge = Math.min(
    c.AUTH_IDLE_SECONDS,
    Math.floor((expiresAt.getTime() - Date.now()) / 1000),
  );
  reply
    .setCookie(state, binding, { ...cookie, maxAge })
    .setCookie(access, accessToken, { ...cookie, maxAge: Math.min(c.AUTH_ACCESS_SECONDS, maxAge) })
    .setCookie(refresh, refreshToken, { ...narrow, maxAge });
  return { sessionId, csrfToken: tokens.csrf(binding) };
}
