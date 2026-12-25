-- D-048D. Additive and transactional. No backfill of ledger or identity data.
BEGIN;
CREATE TABLE "sync_installations" (
    "tenant_id" UUID NOT NULL,
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "actor_id" UUID NOT NULL,
    "installation_id" UUID NOT NULL,
    "client_key" UUID NOT NULL,
    "binding_hash" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now() + interval '30 days',
    "revoked_at" TIMESTAMPTZ(3),
    CONSTRAINT "sync_installations_pkey" PRIMARY KEY ("tenant_id","id")
);
CREATE TABLE "sync_heads" (
    "tenant_id" UUID NOT NULL,
    "revision" BIGINT NOT NULL DEFAULT 0,
    "retained_floor" BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT "sync_heads_pkey" PRIMARY KEY ("tenant_id")
);
CREATE TABLE "sync_party_changes" (
    "tenant_id" UUID NOT NULL,
    "revision" BIGINT NOT NULL,
    "kind" "party_kind" NOT NULL,
    "party_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "removed" BOOLEAN NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sync_party_changes_pkey" PRIMARY KEY ("tenant_id","revision")
);
CREATE UNIQUE INDEX "sync_installations_tenant_id_actor_id_installation_id_key" ON "sync_installations"("tenant_id","actor_id","installation_id");
CREATE UNIQUE INDEX "sync_installations_tenant_id_actor_id_client_key_key" ON "sync_installations"("tenant_id","actor_id","client_key");
ALTER TABLE "sync_installations" ADD CONSTRAINT "sync_installations_tenant_id_actor_id_fkey" FOREIGN KEY ("tenant_id","actor_id") REFERENCES "memberships"("tenant_id","id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "sync_heads" ADD CONSTRAINT "sync_heads_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "sync_party_changes" ADD CONSTRAINT "sync_party_changes_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "sync_heads"("tenant_id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE sync_installations ADD CONSTRAINT sync_hashes CHECK (binding_hash ~ '^[a-f0-9]{64}$' AND request_hash ~ '^[a-f0-9]{64}$');
ALTER TABLE sync_heads ADD CONSTRAINT sync_floor CHECK (revision >= retained_floor AND retained_floor >= 0);
ALTER TABLE sync_party_changes ADD CONSTRAINT sync_revision CHECK (revision > 0 AND version > 0);
ALTER TABLE sync_installations ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_installations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON sync_installations USING (tenant_id = nullif(current_setting('khata.tenant_id',true),'')::uuid AND actor_id = nullif(current_setting('khata.sync_actor',true),'')::uuid);
ALTER TABLE sync_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_heads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON sync_heads USING (tenant_id = nullif(current_setting('khata.tenant_id',true),'')::uuid);
ALTER TABLE sync_party_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_party_changes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON sync_party_changes USING (tenant_id = nullif(current_setting('khata.tenant_id',true),'')::uuid);
CREATE FUNCTION public.kf_track_party() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE p public.parties%ROWTYPE; n bigint;
BEGIN
  IF TG_RELID <> 'public.parties'::regclass THEN RAISE EXCEPTION 'Invalid source'; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.tenant_id, NEW.id, NEW.kind) IS DISTINCT FROM (OLD.tenant_id, OLD.id, OLD.kind)
    THEN RAISE EXCEPTION 'Immutable party scope'; END IF;
  IF TG_OP = 'DELETE' THEN p := OLD; ELSE p := NEW; END IF;
  IF p.tenant_id IS DISTINCT FROM nullif(current_setting('khata.tenant_id',true),'')::uuid
    THEN RAISE EXCEPTION 'Missing tenant scope'; END IF;
  INSERT INTO public.sync_heads (tenant_id,revision) VALUES(p.tenant_id,1)
    ON CONFLICT (tenant_id) DO UPDATE SET revision=sync_heads.revision+1 RETURNING revision INTO n;
  INSERT INTO public.sync_party_changes (tenant_id,revision,kind,party_id,version,removed)
    VALUES(p.tenant_id,n,p.kind,p.id,p.version,TG_OP='DELETE' OR p.archived_at IS NOT NULL);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.kf_track_party() FROM PUBLIC;
CREATE TRIGGER kf_party_delta AFTER INSERT OR UPDATE OR DELETE ON parties FOR EACH ROW EXECUTE FUNCTION kf_track_party();
COMMIT;
