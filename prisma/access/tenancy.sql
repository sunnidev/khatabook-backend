-- D-028 development and isolated testing only (owner-approved 2026-12-18).
-- Run as kf_migrator after all migrations and scripts/local-grants.sql.
-- 108 exact column/action pairs (105 proposed + 3 for invitations.invited_by_id
-- SELECT/INSERT/UPDATE per Optional Schema Decision B) + 2 RLS-scoped DELETE
-- grants (tenant_grants, role_assignments) + 4 EXECUTE grants.
-- Zero grants on users, challenges, devices, sessions, refresh_verifiers, platform_*.
GRANT USAGE ON SCHEMA public TO kf_application;

GRANT INSERT (id, slug, name),
      UPDATE (name)
  ON public.tenants TO kf_application;

GRANT SELECT (id, tenant_id, currency, timezone, version),
      INSERT (tenant_id, currency, timezone),
      UPDATE (timezone, version)
  ON public.tenant_settings TO kf_application;

GRANT SELECT (id, tenant_id, user_id, status, version, email_notices),
      INSERT (tenant_id, user_id, status),
      UPDATE (status, version)
  ON public.memberships TO kf_application;

GRANT SELECT (id, tenant_id, name, archived_at),
      INSERT (tenant_id, name),
      UPDATE (name, archived_at)
  ON public.tenant_roles TO kf_application;

GRANT SELECT (id, tenant_id, role_id, permission_id, scope),
      INSERT (tenant_id, role_id, permission_id, scope),
      DELETE
  ON public.tenant_grants TO kf_application;

GRANT SELECT (id, tenant_id, membership_id, role_id),
      INSERT (tenant_id, membership_id, role_id),
      DELETE
  ON public.role_assignments TO kf_application;

GRANT SELECT (id, tenant_id, role_id, email, digest, expires_at, accepted_at, revoked_at, invited_by_id),
      INSERT (tenant_id, role_id, email, digest, expires_at, invited_by_id),
      UPDATE (digest, expires_at, accepted_at, revoked_at, invited_by_id)
  ON public.invitations TO kf_application;

GRANT SELECT (id, scope, code)
  ON public.permissions TO kf_application;

GRANT SELECT (id, tenant_id, actor_id, intent_id, action, resource, resource_id, request_id, outcome, occurred_at),
      INSERT (tenant_id, actor_id, intent_id, action, resource, resource_id, request_id, outcome)
  ON public.audit_events TO kf_application;

GRANT INSERT (user_id, client_key, fingerprint, tenant_id)
  ON public.tenant_creation_intents TO kf_application;

GRANT SELECT (id, tenant_id, actor_id, action, client_key, fingerprint, created_at, completed_at),
      INSERT (tenant_id, actor_id, action, client_key, fingerprint, completed_at)
  ON public.operation_intents TO kf_application;

REVOKE ALL ON FUNCTION public.kf_list_user_memberships(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.kf_find_invitation_by_digest(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.kf_lookup_tenant_member_emails(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.kf_lookup_tenant_creation_intent(uuid, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.kf_list_user_memberships(uuid) TO kf_application;
GRANT EXECUTE ON FUNCTION public.kf_find_invitation_by_digest(text) TO kf_application;
GRANT EXECUTE ON FUNCTION public.kf_lookup_tenant_member_emails(uuid) TO kf_application;
GRANT EXECUTE ON FUNCTION public.kf_lookup_tenant_creation_intent(uuid, text) TO kf_application;
