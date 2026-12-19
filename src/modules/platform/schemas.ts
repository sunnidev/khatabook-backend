import { z } from 'zod';
import { email, password } from '../auth/password.ts';
export const obj = z.strictObject;
export const empty = obj({});
const str = z.string(),
  int = z.number().int(),
  num = int.nonnegative(),
  id = z.uuid(),
  time = z.iso.datetime(),
  version = int.positive(),
  state = z.enum(['ACTIVE', 'SUSPENDED', 'ARCHIVED']);
export const param = obj({ id });
export const ack = obj({ ok: z.literal(true) });
export const code = str.regex(/^\d{6}$/);
export const login = obj({ email, password, code });
export const step = obj({ password, code });
export const issued = obj({ sessionId: id, csrfToken: str });
export const bootstrap = obj({ csrfToken: str, refreshCsrf: str });
export const profile = obj({
  id,
  email: z.email(),
  sessionId: id,
  permissions: z.array(str),
  roles: z.array(str),
  authenticatedAt: time,
  csrfToken: str,
});
export const sessions = z.array(
  obj({ id, createdAt: time, expiresAt: time, lastSeenAt: time, current: z.boolean() }),
);
const reason = str
  .trim()
  .min(5)
  .max(240)
  .regex(/^[\p{L}\p{M}\p{N} .,'()\-]+$/u)
  .refine((s) => !/(?:password|secret|token|otp|bearer|\d{6}|[\w-]{32})/i.test(s));
const page = z.coerce.number().int().min(1).max(10000).default(1);
const size = z.coerce
  .number()
  .int()
  .refine((n) => [10, 25, 50].includes(n))
  .default(25);
const term = str.trim().max(80).optional();
const pages = { page, size };
export const paging = obj(pages);
export const businesses = obj({
  ...pages,
  q: term,
  status: state.optional(),
  sort: z.enum(['newest', 'name']).default('newest'),
});
export const users = obj({ ...pages, q: term, status: z.enum(['ACTIVE', 'DISABLED']).optional() });
export const audits = obj({
  ...pages,
  actor: id.optional(),
  target: id.optional(),
  action: term,
  outcome: z.enum(['ALLOWED', 'DENIED']).optional(),
  from: time.optional(),
  to: time.optional(),
}).refine((v) => !v.from || !v.to || v.from <= v.to);
export const notices = obj({ ...pages, status: z.enum(['DRAFT', 'PUBLISHED']).optional() });
export const months = z.coerce
  .number()
  .int()
  .refine((n) => [3, 6, 12].includes(n));
export const range = obj({ months: months.optional() });
export const transition = obj({
  expected: z.enum(['ACTIVE', 'SUSPENDED']),
  status: z.enum(['ACTIVE', 'SUSPENDED']),
  reason,
}).refine((x) => x.status !== x.expected);
export const account = obj({ version, disabled: z.boolean(), reason });
export const grants = obj({
  version,
  permissions: z
    .array(str.regex(/^platform\.[a-z]+\.[a-z]+$/))
    .min(1)
    .max(14)
    .refine((a) => new Set(a).size === a.length),
  reason,
});
const copy = str
  .trim()
  .min(1)
  .regex(/^[^<>\u0000-\u0008\u000b-\u001f]+$/u);
export const draft = obj({
  title: copy.max(120),
  body: copy.max(2000),
  audience: z.enum(['ALL', 'OWNERS']),
});
const display = {
  pageSize: int.refine((n) => [10, 25, 50].includes(n)),
  months: int.refine((n) => [3, 6, 12].includes(n)),
};
export const settings = obj({ ...display, version });
export const save = settings.extend({ reason });
const event = obj({
  id,
  actorId: id.nullable(),
  action: str,
  resource: str,
  resourceId: id,
  requestId: id,
  outcome: str,
  occurredAt: time,
  reason: str.nullable(),
});
export const tenant = obj({
  id,
  name: str,
  slug: str,
  status: state,
  createdAt: time,
  currency: str.nullable(),
  timezone: str.nullable(),
});
export const detail = tenant.extend({
  members: z.array(obj({ status: str, role: str.nullable(), count: num })),
  history: z.array(obj({ action: str, occurredAt: time })),
});
const list = <T extends z.ZodType>(item: T) => obj({ items: z.array(item), more: z.boolean() });
export const directory = list(tenant);
export const people = list(
  obj({
    id,
    email: z.email(),
    verified: z.boolean(),
    disabled: z.boolean(),
    createdAt: time,
    roles: z.array(str),
    version,
  }),
);
export const roles = list(
  obj({ id, name: str, version, permissions: z.array(str), immutable: z.boolean() }),
);
export const auditPage = list(event);
export const announcements = list(
  draft.extend({ id, authorId: id, approvedById: id.nullable(), publishedAt: time.nullable() }),
);
export const dashboard = obj({
  businesses: num,
  active: num,
  suspended: num,
  archived: num,
  users: num,
  operators: num,
  activeOperators: num,
});
export const series = z.array(obj({ month: str, businesses: num, users: num }));
export const health = obj({
  checkedAt: time,
  signals: z.array(
    obj({
      service: z.enum(['api', 'postgres', 'redis', 'bullmq', 'storage', 'backup']),
      status: z.enum(['ready', 'unavailable']),
    }),
  ),
});
export const changed = obj({ id, version });
export const status = obj({ id, status: state });
export const created = obj({ id });
export const published = obj({ id, publishedAt: time });
