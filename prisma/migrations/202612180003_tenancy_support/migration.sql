-- Forward-only additive migration for Phase 08 (D-028, D-030 Optional Decision B).
-- Preserves 202612160001_baseline and 202612160002_integrity untouched.
-- Adds tenant_creation_intents (39th model), invitations.invited_by_id,
-- invitation integrity constraints, 5 narrow TO kf_migrator SELECT RLS policies
-- and 4 zero-dynamic-SQL SECURITY DEFINER lookup functions (pg_temp last).
BEGIN;

-- 1. Durable user-scoped business creation intent table (API-013)
CREATE TABLE "tenant_creation_intents" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "client_key" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "tenant_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tenant_creation_intents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "tenant_creation_intents_user_id_client_key_key" ON "tenant_creation_intents"("user_id", "client_key");
CREATE UNIQUE INDEX "tenant_creation_intents_tenant_id_key" ON "tenant_creation_intents"("tenant_id");

ALTER TABLE "tenant_creation_intents" ADD CONSTRAINT "tenant_creation_intents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "tenant_creation_intents" ADD CONSTRAINT "tenant_creation_intents_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE tenant_creation_intents ADD CONSTRAINT ck_tenant_creation_intents_key CHECK (length(btrim(client_key)) BETWEEN 8 AND 128 AND fingerprint ~ '^[a-f0-9]{64}$');
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON tenant_creation_intents FOR EACH ROW EXECUTE FUNCTION kf_immutable();

-- 2. Invitation sender attribution (Optional Schema Decision B) and integrity constraints
ALTER TABLE "invitations" ADD COLUMN "invited_by_id" UUID;
CREATE INDEX "invitations_tenant_id_invited_by_id_idx" ON "invitations"("tenant_id", "invited_by_id");
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_tenant_id_invited_by_id_fkey" FOREIGN KEY ("tenant_id", "invited_by_id") REFERENCES "memberships"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE invitations ADD CONSTRAINT ck_invitations_email CHECK (email = lower(btrim(email)) AND email <> '');
-- No time-dependent predicate (e.g. NOW()); expired pending rows are explicitly revoked before reissue.
CREATE UNIQUE INDEX uq_invitation_pending ON invitations (tenant_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- 3. Narrow SELECT RLS policies restricted strictly to kf_migrator (SECURITY DEFINER owner).
-- kf_application, kf_worker and kf_identity cannot match these policies even if setting khata.lookup_*.
-- No circular recursion: memberships is the base table; the next three reference memberships only.
CREATE POLICY migrator_user_memberships_read ON memberships FOR SELECT TO kf_migrator
  USING (user_id = NULLIF(current_setting('khata.lookup_user_id', true), '')::uuid);

CREATE POLICY migrator_user_tenants_read ON tenants FOR SELECT TO kf_migrator
  USING (EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.tenant_id = tenants.id
      AND m.user_id = NULLIF(current_setting('khata.lookup_user_id', true), '')::uuid
  ));

CREATE POLICY migrator_user_role_assignments_read ON role_assignments FOR SELECT TO kf_migrator
  USING (EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.tenant_id = role_assignments.tenant_id
      AND m.id = role_assignments.membership_id
      AND m.user_id = NULLIF(current_setting('khata.lookup_user_id', true), '')::uuid
  ));

CREATE POLICY migrator_user_tenant_roles_read ON tenant_roles FOR SELECT TO kf_migrator
  USING (EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.tenant_id = tenant_roles.tenant_id
      AND m.user_id = NULLIF(current_setting('khata.lookup_user_id', true), '')::uuid
  ));

CREATE POLICY migrator_invite_digest_read ON invitations FOR SELECT TO kf_migrator
  USING (digest = NULLIF(current_setting('khata.lookup_invite_digest', true), ''));

-- 4. Narrow SECURITY DEFINER lookup functions (owned by kf_migrator, zero dynamic SQL, pg_temp last).

-- 4a. Self-membership discovery (API-014). Excludes REVOKED memberships.
CREATE FUNCTION public.kf_list_user_memberships(p_user_id uuid)
RETURNS TABLE (
  tenant_id uuid,
  tenant_slug text,
  tenant_name text,
  tenant_status public.tenant_state,
  membership_id uuid,
  membership_status public.member_state,
  membership_version integer,
  role_names text[]
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NULLIF(current_setting('khata.tenant_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'scoped context disallowed' USING ERRCODE = '42501';
  END IF;
  IF p_user_id IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = p_user_id AND u.verified_at IS NOT NULL AND u.disabled_at IS NULL
  ) OR EXISTS (
    SELECT 1 FROM public.platform_assignments pa WHERE pa.user_id = p_user_id
  ) THEN
    RETURN;
  END IF;
  PERFORM set_config('khata.lookup_user_id', p_user_id::text, true);
  BEGIN
    RETURN QUERY
      SELECT
        t.id,
        t.slug,
        t.name,
        t.status,
        m.id,
        m.status,
        m.version,
        COALESCE(
          array_agg(tr.name ORDER BY tr.name) FILTER (WHERE tr.id IS NOT NULL AND tr.archived_at IS NULL),
          ARRAY[]::text[]
        )
      FROM public.memberships m
      JOIN public.tenants t ON t.id = m.tenant_id
      LEFT JOIN public.role_assignments ra ON ra.tenant_id = m.tenant_id AND ra.membership_id = m.id
      LEFT JOIN public.tenant_roles tr ON tr.tenant_id = ra.tenant_id AND tr.id = ra.role_id
      WHERE m.user_id = p_user_id AND m.status <> 'REVOKED'
      GROUP BY t.id, t.slug, t.name, t.status, m.id, m.status, m.version
      ORDER BY t.name ASC, t.id ASC;
    PERFORM set_config('khata.lookup_user_id', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('khata.lookup_user_id', '', true);
    RAISE;
  END;
END $$;

-- 4b. Invitation lookup by exact keyed HMAC-SHA-256 base64url digest (API-019).
CREATE FUNCTION public.kf_find_invitation_by_digest(p_digest text)
RETURNS TABLE (
  tenant_id uuid,
  id uuid,
  role_id uuid,
  email text,
  invited_by_id uuid,
  expires_at timestamptz(3),
  accepted_at timestamptz(3),
  revoked_at timestamptz(3)
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NULLIF(current_setting('khata.tenant_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'scoped context disallowed' USING ERRCODE = '42501';
  END IF;
  IF p_digest IS NULL OR p_digest !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('khata.lookup_invite_digest', p_digest, true);
  BEGIN
    RETURN QUERY
      SELECT i.tenant_id, i.id, i.role_id, i.email, i.invited_by_id, i.expires_at, i.accepted_at, i.revoked_at
      FROM public.invitations i
      WHERE i.digest = p_digest
      LIMIT 1;
    PERFORM set_config('khata.lookup_invite_digest', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('khata.lookup_invite_digest', '', true);
    RAISE;
  END;
END $$;

-- 4c. Scoped member email projection (API-021, P08-01). Requires active matching khata.tenant_id.
CREATE FUNCTION public.kf_lookup_tenant_member_emails(p_tenant_id uuid)
RETURNS TABLE (
  user_id uuid,
  email text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF p_tenant_id IS NULL OR NULLIF(current_setting('khata.tenant_id', true), '')::uuid IS DISTINCT FROM p_tenant_id THEN
    RAISE EXCEPTION 'tenant context mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT m.user_id, u.email
    FROM public.memberships m
    JOIN public.users u ON u.id = m.user_id
    WHERE m.tenant_id = p_tenant_id;
END $$;

-- 4d. Tenant creation idempotency intent lookup (API-013). At most 1 row for (user_id, client_key).
CREATE FUNCTION public.kf_lookup_tenant_creation_intent(p_user_id uuid, p_client_key text)
RETURNS TABLE (
  id uuid,
  fingerprint text,
  tenant_id uuid,
  created_at timestamptz(3)
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NULLIF(current_setting('khata.tenant_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'scoped context disallowed' USING ERRCODE = '42501';
  END IF;
  IF p_user_id IS NULL OR p_client_key IS NULL OR length(btrim(p_client_key)) NOT BETWEEN 8 AND 128 THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT tci.id, tci.fingerprint, tci.tenant_id, tci.created_at
    FROM public.tenant_creation_intents tci
    WHERE tci.user_id = p_user_id AND tci.client_key = p_client_key
    LIMIT 1;
END $$;

REVOKE ALL ON FUNCTION public.kf_list_user_memberships(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.kf_find_invitation_by_digest(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.kf_lookup_tenant_member_emails(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.kf_lookup_tenant_creation_intent(uuid, text) FROM PUBLIC;

COMMIT;
