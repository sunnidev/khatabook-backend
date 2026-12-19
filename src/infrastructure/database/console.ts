import type { z } from 'zod';
import { ApplicationError } from '../../shared/problems.ts';
import { type Tx, audit } from './platform.ts';
import * as d from '../../modules/platform/schemas.ts';
import type { Actor } from '../../modules/platform/auth.ts';

type Paging = z.infer<typeof d.paging>;
function page<T>(p: Paging, items: T[]) {
  return { items: items.slice(0, p.size), more: items.length > p.size };
}
const offset = (p: Paging) => (p.page - 1) * p.size;
export function consoleData(tx: Tx, actor: Actor, request: string) {
  const id = actor.id;
  async function settings() {
    const row = await tx.platformSetting.findUniqueOrThrow({ where: { key: 'display' } });
    return d.settings.parse({ ...(row.valueJson as object), version: row.version });
  }
  return {
    settings,
    async dashboard() {
      const [row] = await tx.$queryRaw<unknown[]>`SELECT count(*)::int businesses,
 count(*) FILTER(WHERE status='ACTIVE')::int active,count(*) FILTER(WHERE status='SUSPENDED')::int suspended,
 count(*) FILTER(WHERE status='ARCHIVED')::int archived,(SELECT count(*)::int FROM users) users,
 (SELECT count(DISTINCT user_id)::int FROM platform_assignments) operators,
 (SELECT count(DISTINCT u.id)::int FROM users u JOIN operator_mfa_factors f ON u.id=f.user_id
 JOIN platform_assignments a ON a.user_id=u.id JOIN platform_grants g ON g.role_id=a.role_id JOIN permissions p ON p.id=g.permission_id
 WHERE p.code NOT LIKE 'platform.support.%' AND u.verified_at IS NOT NULL AND u.disabled_at IS NULL) "activeOperators"
 FROM kf_platform_registry()`;
      return row;
    },
    async analytics(p: z.infer<typeof d.range>) {
      const months = p.months ?? (await settings()).months;
      return tx.$queryRaw`WITH dates AS (SELECT generate_series(date_trunc('month',now() AT TIME ZONE 'UTC')-(${months}::int-1)*interval '1 month',date_trunc('month',now() AT TIME ZONE 'UTC'),interval '1 month') AS m),
 t AS (SELECT date_trunc('month',created_at AT TIME ZONE 'UTC') m,count(*)::int n FROM kf_platform_registry() GROUP BY 1),
 u AS (SELECT date_trunc('month',created_at AT TIME ZONE 'UTC') m,count(*)::int n FROM users GROUP BY 1)
 SELECT to_char(d.m,'YYYY-MM') AS "month",coalesce(t.n,0) businesses,coalesce(u.n,0) users FROM dates d LEFT JOIN t USING(m) LEFT JOIN u USING(m) ORDER BY d.m`;
    },
    async businesses(p: z.infer<typeof d.businesses>) {
      const q = p.q ?? '';
      return page(
        p,
        await tx.$queryRaw<
          unknown[]
        >`SELECT id,name,slug,status,created_at AS "createdAt",currency,timezone FROM kf_platform_registry()
 WHERE (${p.status ?? ''}='' OR status=${p.status ?? ''}) AND strpos(lower(name||' '||slug),lower(${q}))>0
 ORDER BY CASE WHEN ${p.sort}='name' THEN lower(name) END,created_at DESC,id LIMIT ${p.size + 1} OFFSET ${offset(p)}`,
      );
    },
    async detail(target: string) {
      const [row] = await tx.$queryRaw<
        object[]
      >`SELECT id,name,slug,status,created_at AS "createdAt",currency,timezone FROM kf_platform_registry() WHERE id=${target}::uuid`;
      if (!row) throw new ApplicationError(404);
      const members =
        await tx.$queryRaw`SELECT status,role_name AS role,n AS count FROM kf_platform_members(${target}::uuid) ORDER BY status,role_name NULLS FIRST`;
      const history = await tx.platformAudit.findMany({
        where: {
          resource: 'tenant',
          resourceId: target,
          outcome: 'ALLOWED',
          action: { in: ['TENANT_SUSPENDED', 'TENANT_ACTIVE'] },
        },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        take: 25,
        select: { action: true, occurredAt: true },
      });
      return { ...row, members, history };
    },
    async transition(target: string, b: z.infer<typeof d.transition>) {
      const [row] = await tx.$queryRaw<
        { ok: boolean }[]
      >`SELECT kf_platform_transition(${target}::uuid,${b.expected},${b.status},${id}::uuid,${request}::uuid,${b.reason}) ok`;
      if (!row?.ok) throw new ApplicationError(409);
      return { id: target, status: b.status };
    },
    async users(p: z.infer<typeof d.users>) {
      return page(
        p,
        await tx.$queryRaw<
          unknown[]
        >`SELECT u.id,u.email,u.version,u.verified_at IS NOT NULL verified,u.disabled_at IS NOT NULL disabled,u.created_at AS "createdAt",
 ARRAY(SELECT r.name FROM platform_roles r JOIN platform_assignments a ON a.role_id=r.id WHERE a.user_id=u.id ORDER BY r.name) roles
 FROM users u WHERE strpos(lower(u.email),lower(${p.q ?? ''}))>0 AND (${p.status ?? ''}='' OR (u.disabled_at IS NULL)=${p.status === 'ACTIVE'})
 ORDER BY u.created_at DESC,u.id LIMIT ${p.size + 1} OFFSET ${offset(p)}`,
      );
    },
    async account(target: string, b: z.infer<typeof d.account>) {
      if (id === target) throw new ApplicationError(403);
      const [row] = await tx.$queryRaw<
        { ok: boolean }[]
      >`SELECT kf_platform_account(${target}::uuid,${b.version}::int,${b.disabled},${id}::uuid,${request}::uuid,${b.reason}) ok`;
      if (!row?.ok) throw new ApplicationError(409);
      return { id: target, version: b.version + 1 };
    },
    async roles(p: Paging) {
      const data = await tx.$queryRaw<
        { id: string; name: string; version: number; permissions: string[] }[]
      >`SELECT r.id,r.name,r.version,
 ARRAY(SELECT p.code FROM permissions p JOIN platform_grants g ON g.permission_id=p.id WHERE g.role_id=r.id AND p.scope='PLATFORM' ORDER BY p.code) permissions
 FROM platform_roles r ORDER BY r.name,r.id LIMIT ${p.size + 1} OFFSET ${offset(p)}`;
      return page(
        p,
        data.map((r) => ({
          ...r,
          immutable:
            r.name === 'Super Admin' ||
            actor.roles.includes(r.name) ||
            r.permissions.some((c) => !actor.permissions.includes(c)),
        })),
      );
    },
    async grants(target: string, b: z.infer<typeof d.grants>) {
      const role = await tx.platformRole.findUnique({
        where: { id: target },
        select: {
          name: true,
          version: true,
        },
      });
      if (!role) throw new ApplicationError(404);
      const old = (
        await tx.$queryRaw<
          { code: string }[]
        >`SELECT p.code FROM permissions p JOIN platform_grants g ON g.permission_id=p.id WHERE g.role_id=${target}::uuid`
      ).map((g) => g.code);
      if (
        role.name === 'Super Admin' ||
        actor.roles.includes(role.name) ||
        [...b.permissions, ...old].some(
          (c) => !actor.permissions.includes(c) || c.startsWith('platform.support.'),
        )
      )
        throw new ApplicationError(403);
      const codes = await tx.permission.findMany({
        where: { scope: 'PLATFORM', code: { in: b.permissions } },
        select: { id: true },
      });
      if (codes.length !== b.permissions.length) throw new ApplicationError(403);
      if (
        !(
          await tx.platformRole.updateMany({
            where: { id: target, version: b.version },
            data: { version: { increment: 1 } },
          })
        ).count
      )
        throw new ApplicationError(409);
      await tx.$executeRaw`DELETE FROM platform_grants WHERE role_id=${target}::uuid`;
      for (const p of codes)
        await tx.$executeRaw`INSERT INTO platform_grants(role_id,permission_id) VALUES(${target}::uuid,${p.id}::uuid)`;
      await tx.$executeRaw`UPDATE platform_sessions SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL AND user_id IN (SELECT user_id FROM platform_assignments WHERE role_id=${target}::uuid)`;
      await audit(tx, request, id, 'ROLE_GRANTS_CHANGED', 'role', target, b.reason);
      return { id: target, version: b.version + 1 };
    },
    async events(p: z.infer<typeof d.audits>) {
      return page(
        p,
        await tx.platformAudit.findMany({
          where: {
            ...(p.actor ? { actorId: p.actor } : {}),
            ...(p.target ? { resourceId: p.target } : {}),
            ...(p.outcome ? { outcome: p.outcome } : {}),
            ...(p.action ? { action: { contains: p.action, mode: 'insensitive' } } : {}),
            occurredAt: { ...(p.from ? { gte: p.from } : {}), ...(p.to ? { lt: p.to } : {}) },
          },
          orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
          skip: offset(p),
          take: p.size + 1,
        }),
      );
    },
    async announcements(p: z.infer<typeof d.notices>) {
      return page(
        p,
        await tx.announcement.findMany({
          where: {
            archivedAt: null,
            audience: { not: null },
            ...(p.status ? { publishedAt: p.status === 'DRAFT' ? null : { not: null } } : {}),
          },
          select: {
            id: true,
            title: true,
            body: true,
            authorId: true,
            audience: true,
            approvedById: true,
            publishedAt: true,
          },
          orderBy: { id: 'desc' },
          take: p.size + 1,
          skip: offset(p),
        }),
      );
    },
    async create(b: z.infer<typeof d.draft>) {
      const [row] = await tx.$queryRaw<
        { id: string }[]
      >`INSERT INTO announcements(author_id,title,body,audience) VALUES(${id}::uuid,${b.title},${b.body},${b.audience}) RETURNING id`;
      if (!row) throw new ApplicationError(503);
      await audit(tx, request, id, 'ANNOUNCEMENT_DRAFT', 'announcement', row.id);
      return row;
    },
    async publish(target: string) {
      const draft = await tx.announcement.findUnique({
        where: { id: target },
        select: { authorId: true },
      });
      if (!draft) throw new ApplicationError(404);
      if (draft.authorId === id) throw new ApplicationError(403);
      const publishedAt = new Date();
      if (
        !(
          await tx.announcement.updateMany({
            where: { id: target, archivedAt: null, publishedAt: null, audience: { not: null } },
            data: { approvedById: id, publishedAt },
          })
        ).count
      )
        throw new ApplicationError(409);
      await tx.$executeRaw`INSERT INTO platform_outbox(announcement_id) VALUES(${target}::uuid)`;
      await audit(tx, request, id, 'ANNOUNCEMENT_PUBLISHED', 'announcement', target);
      return { id: target, publishedAt };
    },
    async save(b: z.infer<typeof d.save>) {
      if (
        !(
          await tx.platformSetting.updateMany({
            where: { key: 'display', version: b.version },
            data: {
              version: { increment: 1 },
              updatedById: id,
              updatedAt: new Date(),
              valueJson: { months: b.months, pageSize: b.pageSize },
            },
          })
        ).count
      )
        throw new ApplicationError(409);
      await audit(tx, request, id, 'DISPLAY_SETTINGS', 'settings', request, b.reason);
      return settings();
    },
  };
}
