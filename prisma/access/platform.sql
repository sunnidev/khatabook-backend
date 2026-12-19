-- Apply only as kf_migrator to an isolated database after migration 0004.
GRANT USAGE ON SCHEMA public TO kf_platform;
GRANT SELECT (id, email, verified_at, disabled_at, created_at, version) ON public.users TO kf_platform;
GRANT SELECT (user_id, role_id) ON public.platform_assignments TO kf_platform;
GRANT SELECT (id, name, version),
      UPDATE (version) ON public.platform_roles TO kf_platform;
GRANT SELECT (role_id, permission_id, scope),
      INSERT (role_id, permission_id) ON public.platform_grants TO kf_platform;
GRANT SELECT (id, code, scope) ON public.permissions TO kf_platform;
GRANT SELECT (id, actor_id, action, resource, resource_id, request_id, outcome, occurred_at, reason),
      INSERT (actor_id, action, resource, resource_id, request_id, outcome, reason) ON public.platform_audit TO kf_platform;
GRANT SELECT (id, author_id, title, body, audience, published_at, approved_by_id, archived_at),
      INSERT (author_id, title, body, audience),
      UPDATE (published_at, approved_by_id) ON public.announcements TO kf_platform;
GRANT SELECT (key, value_json, version, updated_by_id, updated_at),
      UPDATE (value_json, version, updated_by_id, updated_at) ON public.platform_settings TO kf_platform;
GRANT SELECT (actor_id, operation, key, fingerprint, result),
      INSERT (actor_id, operation, key, fingerprint, result) ON public.platform_operation_intents TO kf_platform;
GRANT INSERT (announcement_id) ON public.platform_outbox TO kf_platform;
GRANT SELECT (user_id, encrypted_secret, confirmed_at, last_counter),
      UPDATE (last_counter) ON public.operator_mfa_factors TO kf_platform;
GRANT SELECT (id, user_id, created_at, last_seen_at, authenticated_at, expires_at, revoked_at),
      INSERT (id, user_id, created_at, last_seen_at, authenticated_at, expires_at),
      UPDATE (last_seen_at, authenticated_at, revoked_at) ON public.platform_sessions TO kf_platform;
GRANT SELECT (session_id, digest, expires_at, consumed_at),
      INSERT (session_id, digest, expires_at),
      UPDATE (consumed_at) ON public.platform_refresh_verifiers TO kf_platform;
GRANT DELETE ON public.platform_grants TO kf_platform;
GRANT EXECUTE ON FUNCTION public.kf_platform_registry(), public.kf_platform_members(uuid), public.kf_platform_transition(uuid,text,text,uuid,uuid,text), public.kf_platform_account(uuid,int,boolean,uuid,uuid,text) TO kf_platform;
