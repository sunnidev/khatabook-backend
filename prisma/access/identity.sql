-- D-023 development only. Run as the migration owner after both migrations.
GRANT USAGE ON SCHEMA public TO kf_identity;
GRANT SELECT (id, email, password_hash, verified_at, disabled_at),
      INSERT (email, password_hash),
      UPDATE (verified_at, password_hash)
  ON public.users TO kf_identity;
GRANT SELECT (user_id, purpose, digest, expires_at, used_at),
      INSERT (user_id, purpose, digest, expires_at),
      UPDATE (used_at)
  ON public.challenges TO kf_identity;
GRANT SELECT (id, user_id, label, revoked_at),
      INSERT (user_id, label)
  ON public.devices TO kf_identity;
GRANT SELECT (id, user_id, device_id, audience, created_at, expires_at, revoked_at),
      INSERT (user_id, device_id, audience, expires_at),
      UPDATE (revoked_at)
  ON public.sessions TO kf_identity;
GRANT SELECT (session_id, digest, issued_at, expires_at, consumed_at),
      INSERT (session_id, digest, expires_at),
      UPDATE (consumed_at)
  ON public.refresh_verifiers TO kf_identity;
GRANT SELECT (user_id)
  ON public.platform_assignments TO kf_identity;
GRANT INSERT (actor_id, action, resource, resource_id, request_id, outcome)
  ON public.platform_audit TO kf_identity;
