import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Config } from '../../config/env.ts';
import { problemContent } from '../../shared/problems.ts';
import { collection, pageResult, paginated, resource } from '../../shared/responses.ts';
import { identifier, listing } from '../../shared/validation.ts';
import { email } from '../auth/password.ts';
import type { AuthGateway } from '../auth/routes.ts';
import { listAuditEvents } from '../audit/service.ts';
import { createRole, listPermissions, listRoles, updateRole } from '../roles/service.ts';
import {
  businessNameSchema,
  parseIdempotencyKey,
  roleNameSchema,
  slugSchema,
  timezoneSchema,
  versionSchema,
} from './context.ts';
import {
  acceptInvitation,
  createInvitation,
  listInvitations,
  resendInvitation,
  revokeInvitation,
} from './invitations.ts';
import { getMember, listMembers, updateMember } from './members.ts';
import {
  createBusiness,
  getBusiness,
  getContext,
  listMemberships,
  updateBusiness,
} from './service.ts';

const empty = z.strictObject({});
const tenantParams = z.strictObject({ tenantId: identifier });
const tenantItemParams = z.strictObject({ tenantId: identifier, id: identifier });
const proofSchema = z.string().regex(/^[\w-]{43}$/);
const tokenCode = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
const tenantState = z.enum(['ACTIVE', 'SUSPENDED', 'ARCHIVED']);
const memberState = z.enum(['ACTIVE', 'SUSPENDED', 'REVOKED']);
const inviteState = z.enum(['PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED']);

const roleSummaryDto = z.strictObject({ id: identifier, name: z.string() });
const businessDto = z.strictObject({
  id: identifier,
  slug: z.string(),
  name: z.string(),
  status: tenantState,
  currency: z.string(),
  timezone: z.string(),
  version: z.int(),
  onboardingStatus: z.literal('COMPLETE'),
  createdAt: z.iso.datetime(),
  archivedAt: z.iso.datetime().nullable(),
});
const membershipSummaryDto = z.strictObject({
  tenantId: identifier,
  slug: z.string(),
  name: z.string(),
  businessStatus: tenantState,
  membershipId: identifier,
  membershipStatus: memberState,
  membershipVersion: z.int(),
  roles: z.array(z.string()),
  selectable: z.boolean(),
  availableActions: z.array(z.literal('switch')),
});
const contextDto = z.strictObject({
  business: businessDto,
  membership: z.strictObject({
    id: identifier,
    status: z.literal('ACTIVE'),
    version: z.int(),
    roles: z.array(roleSummaryDto),
  }),
  permissions: z.array(z.string()),
});
const memberDto = z.strictObject({
  id: identifier,
  userId: identifier,
  email: z.string(),
  status: memberState,
  version: z.int(),
  roles: z.array(roleSummaryDto),
});
const roleDto = z.strictObject({
  id: identifier,
  name: z.string(),
  system: z.boolean(),
  archivedAt: z.iso.datetime().nullable(),
  permissions: z.array(z.string()),
});
const permissionDto = z.strictObject({
  code: z.string(),
  scope: z.literal('TENANT'),
  category: z.string(),
  description: z.string(),
  delegation: z.string(),
  delegableByCaller: z.boolean(),
});
const invitationDto = z.strictObject({
  id: identifier,
  email: z.string(),
  roleId: identifier,
  roleName: z.string(),
  invitedById: identifier.nullable(),
  status: inviteState,
  expiresAt: z.iso.datetime(),
  acceptedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
const acceptDto = z.strictObject({
  tenantId: identifier,
  tenantSlug: z.string(),
  tenantName: z.string(),
  membershipId: identifier,
  membershipStatus: z.literal('ACTIVE'),
  roles: z.array(roleSummaryDto),
});
const auditDto = z.strictObject({
  id: identifier,
  actorId: identifier.nullable(),
  action: z.string(),
  resource: z.string(),
  resourceId: identifier,
  requestId: identifier,
  outcome: z.string(),
  occurredAt: z.iso.datetime(),
});

const errors = {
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

const security = [{ bearerAuth: [] }, { webAccess: [] }];

function meta(tag: string, summary: string, permission: string, description = '') {
  return {
    tags: [tag],
    summary,
    description:
      `Required authority: ${permission}. ` +
      'Web mutations require exact Origin, __Host-kf-state cookie and X-CSRF-Token. ' +
      'Native clients require X-KF-Client: mobile with Authorization Bearer and no cookies or Origin. ' +
      description,
    security,
  };
}

export function tenancyRoutes(app: FastifyInstance, config: Config, auth: AuthGateway) {
  const c = config.auth;
  if (!c) return;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const wrap = <T>(data: T, requestId: string) => ({ data, meta: { requestId } });

  // API-013 · Create business (durable Idempotency-Key)
  api.post(
    '/api/v1/tenants',
    {
      onRequest: auth.enforce,
      schema: {
        ...meta(
          'Tenancy',
          'Create a business and assign initial owner (API-013)',
          'business.create (verified ordinary user)',
          'Requires Idempotency-Key header (8-128 printable ASCII chars). Returns 201 on create or 200 with Idempotency-Replayed: true on authorized replay.',
        ),
        querystring: empty,
        body: z.strictObject({
          name: businessNameSchema,
          slug: slugSchema,
          timezone: timezoneSchema.default('Asia/Karachi'),
          currency: z.literal('PKR').default('PKR'),
        }),
        response: {
          200: resource(businessDto),
          201: resource(businessDto),
          ...errors,
        },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      if (!(await auth.limit(req, reply, 'tenant-create', principal.userId))) return reply;
      const { business, replayed } = await createBusiness(
        app.database,
        principal,
        req.id,
        key,
        req.body,
      );
      reply.header('location', `/api/v1/tenants/${business.id}/business`);
      if (replayed) {
        reply.header('idempotency-replayed', 'true');
        return reply.code(200).send(wrap(business, req.id));
      }
      return reply.code(201).send(wrap(business, req.id));
    },
  );

  // API-014 · List own memberships
  api.get(
    '/api/v1/me/memberships',
    {
      schema: {
        ...meta(
          'Tenancy',
          'List current user business memberships (API-014)',
          'memberships.readOwn (self)',
          'Excludes REVOKED memberships. Suspended/archived businesses appear with selectable=false.',
        ),
        querystring: empty,
        response: { 200: collection(membershipSummaryDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(await listMemberships(app.database, principal), req.id);
    },
  );

  // API-015 · Resolve active tenant context / switch
  api.get(
    '/api/v1/tenants/:tenantId/context',
    {
      schema: {
        ...meta(
          'Tenancy',
          'Resolve business context and effective permissions (API-015)',
          'business.switch',
          'Stateless per-request authorization check; never mutates session or JWT.',
        ),
        params: tenantParams,
        querystring: empty,
        response: { 200: resource(contextDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(await getContext(app.database, req.params.tenantId, principal, req.id), req.id);
    },
  );

  // API-016 · Get business profile and settings
  api.get(
    '/api/v1/tenants/:tenantId/business',
    {
      schema: {
        ...meta('Tenancy', 'Read business profile and settings (API-016)', 'business.read'),
        params: tenantParams,
        querystring: empty,
        response: { 200: resource(businessDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(await getBusiness(app.database, req.params.tenantId, principal, req.id), req.id);
    },
  );

  // API-017 · Update business profile and settings
  api.patch(
    '/api/v1/tenants/:tenantId/business',
    {
      onRequest: auth.enforce,
      schema: {
        ...meta(
          'Tenancy',
          'Update authorized business name or timezone (API-017)',
          'business.update',
          'Requires expected version for optimistic concurrency. Currency remains locked to PKR.',
        ),
        params: tenantParams,
        querystring: empty,
        body: z.strictObject({
          name: businessNameSchema.optional(),
          timezone: timezoneSchema.optional(),
          version: versionSchema,
        }),
        response: { 200: resource(businessDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const updated = await updateBusiness(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.body,
      );
      return wrap(updated, req.id);
    },
  );

  // API-018 · Create staff invitation
  api.post(
    '/api/v1/tenants/:tenantId/invitations',
    {
      onRequest: auth.enforce,
      schema: {
        ...meta(
          'Invitations',
          'Create a staff invitation (API-018)',
          'staff.invite',
          'Requires Idempotency-Key header. Proof is delivered only via post-commit local synthetic mail.',
        ),
        params: tenantParams,
        querystring: empty,
        body: z.strictObject({ email, roleId: identifier }),
        response: {
          200: resource(invitationDto),
          201: resource(invitationDto),
          ...errors,
        },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      if (!(await auth.limit(req, reply, 'invite-create', principal.userId))) return reply;
      const { invitation, replayed, notice } = await createInvitation(
        app.database,
        auth,
        c,
        req.params.tenantId,
        principal,
        req.id,
        key,
        req.body,
      );
      auth.deliver(notice);
      reply.header('location', `/api/v1/tenants/${req.params.tenantId}/invitations`);
      if (replayed) {
        reply.header('idempotency-replayed', 'true');
        return reply.code(200).send(wrap(invitation, req.id));
      }
      return reply.code(201).send(wrap(invitation, req.id));
    },
  );

  // P08-02 · List invitations
  api.get(
    '/api/v1/tenants/:tenantId/invitations',
    {
      schema: {
        ...meta('Invitations', 'List business invitations (P08-02)', 'staff.invite'),
        params: tenantParams,
        querystring: listing(['expiresAt', 'email', 'id']).extend({
          status: inviteState.optional(),
        }),
        response: { 200: paginated(invitationDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const { items, total } = await listInvitations(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.query,
      );
      return pageResult(items, req.id, req.query, total);
    },
  );

  // P08-03 · Resend / reissue invitation (rotates proof & updates invitedById)
  api.post(
    '/api/v1/tenants/:tenantId/invitations/:id/resend',
    {
      onRequest: auth.enforce,
      schema: {
        ...meta(
          'Invitations',
          'Resend and rotate a pending invitation proof (P08-03)',
          'staff.invite',
          'Rotates HMAC digest (invalidating prior proof), extends expiry and attributes resend to the acting admin.',
        ),
        params: tenantItemParams,
        querystring: empty,
        body: empty,
        response: { 200: resource(invitationDto), ...errors },
      },
    },
    async (req, reply) => {
      const principal = await auth.authenticate(req);
      if (!(await auth.limit(req, reply, 'invite-resend', req.params.id))) return reply;
      const { invitation, notice } = await resendInvitation(
        app.database,
        auth,
        c,
        req.params.tenantId,
        principal,
        req.id,
        req.params.id,
      );
      auth.deliver(notice);
      return wrap(invitation, req.id);
    },
  );

  // API-019 · Accept invitation
  api.post(
    '/api/v1/me/invitations/accept',
    {
      onRequest: auth.enforce,
      schema: {
        ...meta(
          'Invitations',
          'Accept a staff invitation (API-019)',
          'invite proof (verified matching ordinary user)',
          'Revalidates inviter eligibility, active membership, staff.invite, role delegation, tenant status, role and expiry. Repeat acceptance by the same active member is idempotent.',
        ),
        querystring: empty,
        body: z.strictObject({ proof: proofSchema }),
        response: { 200: resource(acceptDto), ...errors },
      },
    },
    async (req, reply) => {
      const principal = await auth.authenticate(req);
      if (!(await auth.limit(req, reply, 'invite-accept', principal.userId))) return reply;
      const { accepted, replayed } = await acceptInvitation(
        app.database,
        auth,
        principal,
        req.id,
        req.body.proof,
      );
      if (replayed) reply.header('idempotency-replayed', 'true');
      return wrap(accepted, req.id);
    },
  );

  // API-020 · Revoke invitation
  api.delete(
    '/api/v1/tenants/:tenantId/invitations/:id',
    {
      onRequest: auth.enforce,
      schema: {
        ...meta(
          'Invitations',
          'Revoke a pending invitation (API-020)',
          'staff.invite',
          'Idempotent for already revoked invitations; returns 409 if already accepted.',
        ),
        params: tenantItemParams,
        querystring: empty,
        response: { 200: resource(invitationDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const revoked = await revokeInvitation(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.params.id,
      );
      return wrap(revoked, req.id);
    },
  );

  // API-021 · List members
  api.get(
    '/api/v1/tenants/:tenantId/members',
    {
      schema: {
        ...meta('Memberships', 'List business members (API-021)', 'staff.read'),
        params: tenantParams,
        querystring: listing(['status', 'id']).extend({ status: memberState.optional() }),
        response: { 200: paginated(memberDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const { items, total } = await listMembers(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.query,
      );
      return pageResult(items, req.id, req.query, total);
    },
  );

  // P08-01 · Get member detail
  api.get(
    '/api/v1/tenants/:tenantId/members/:id',
    {
      schema: {
        ...meta('Memberships', 'Read a business member (P08-01)', 'staff.read'),
        params: tenantItemParams,
        querystring: empty,
        response: { 200: resource(memberDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const member = await getMember(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.params.id,
      );
      return wrap(member, req.id);
    },
  );

  // API-022 · Update member status and/or role assignments
  api.patch(
    '/api/v1/tenants/:tenantId/members/:id',
    {
      onRequest: auth.enforce,
      schema: {
        ...meta(
          'Memberships',
          'Update member roles or status (API-022)',
          'staff.manage (roles) and/or staff.suspend (status)',
          'Requires expected version. Rejects self-mutation, non-owner edits of Owners, Business Owner assignment/removal and last-active-owner removal.',
        ),
        params: tenantItemParams,
        querystring: empty,
        body: z.strictObject({
          status: memberState.optional(),
          roleIds: z.array(identifier).max(10).optional(),
          version: versionSchema,
        }),
        response: { 200: resource(memberDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const updated = await updateMember(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.params.id,
        req.body,
      );
      return wrap(updated, req.id);
    },
  );

  // API-023 · List tenant roles
  api.get(
    '/api/v1/tenants/:tenantId/roles',
    {
      schema: {
        ...meta('RBAC', 'List tenant roles (API-023)', 'roles.read'),
        params: tenantParams,
        querystring: listing(['name', 'id']).extend({
          includeArchived: z.enum(['true', 'false']).default('false'),
        }),
        response: { 200: paginated(roleDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const { items, total } = await listRoles(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        { ...req.query, includeArchived: req.query.includeArchived === 'true' },
      );
      return pageResult(items, req.id, req.query, total);
    },
  );

  // API-024 · List eligible permissions
  api.get(
    '/api/v1/tenants/:tenantId/permissions',
    {
      schema: {
        ...meta(
          'RBAC',
          'List active tenant permissions and caller ceiling (API-024)',
          'roles.read',
        ),
        params: tenantParams,
        querystring: empty,
        response: { 200: collection(permissionDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      return wrap(
        await listPermissions(app.database, req.params.tenantId, principal, req.id),
        req.id,
      );
    },
  );

  // API-025 · Create custom role
  api.post(
    '/api/v1/tenants/:tenantId/roles',
    {
      onRequest: auth.enforce,
      schema: {
        ...meta(
          'RBAC',
          'Create a custom tenant role (API-025)',
          'roles.manage',
          'Requires Idempotency-Key header. Every permission must be an active TENANT code held by the caller.',
        ),
        params: tenantParams,
        querystring: empty,
        body: z.strictObject({
          name: roleNameSchema,
          permissions: z.array(z.string().max(64)).max(20),
        }),
        response: {
          200: resource(roleDto),
          201: resource(roleDto),
          ...errors,
        },
      },
    },
    async (req, reply) => {
      const key = parseIdempotencyKey(req);
      const principal = await auth.authenticate(req);
      const { role, replayed } = await createRole(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        key,
        req.body,
      );
      reply.header('location', `/api/v1/tenants/${req.params.tenantId}/roles`);
      if (replayed) {
        reply.header('idempotency-replayed', 'true');
        return reply.code(200).send(wrap(role, req.id));
      }
      return reply.code(201).send(wrap(role, req.id));
    },
  );

  // API-026 · Update or archive custom role (Serializable + FOR UPDATE, no version column)
  api.patch(
    '/api/v1/tenants/:tenantId/roles/:id',
    {
      onRequest: auth.enforce,
      schema: {
        ...meta(
          'RBAC',
          'Update or archive a tenant role (API-026)',
          'roles.manage',
          'Serialized via Serializable isolation, FOR UPDATE locking and bounded retry. Business Owner is immutable.',
        ),
        params: tenantItemParams,
        querystring: empty,
        body: z.strictObject({
          name: roleNameSchema.optional(),
          permissions: z.array(z.string().max(64)).max(20).optional(),
          archive: z.boolean().optional(),
        }),
        response: { 200: resource(roleDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const updated = await updateRole(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.params.id,
        req.body,
      );
      return wrap(updated, req.id);
    },
  );

  // API-074 · List tenant audit events
  api.get(
    '/api/v1/tenants/:tenantId/audit',
    {
      schema: {
        ...meta('Audit', 'List redacted tenant audit events (API-074)', 'audit.read'),
        params: tenantParams,
        querystring: listing(['occurredAt', 'action', 'id']).extend({
          action: tokenCode.optional(),
          resource: tokenCode.optional(),
          outcome: z.enum(['SUCCESS', 'DENIED']).optional(),
        }),
        response: { 200: paginated(auditDto), ...errors },
      },
    },
    async (req) => {
      const principal = await auth.authenticate(req);
      const { items, total } = await listAuditEvents(
        app.database,
        req.params.tenantId,
        principal,
        req.id,
        req.query,
      );
      return pageResult(items, req.id, req.query, total);
    },
  );
}
