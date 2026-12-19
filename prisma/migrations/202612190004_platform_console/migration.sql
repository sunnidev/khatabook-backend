BEGIN;
ALTER TABLE "users" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "platform_roles" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "announcements" ADD COLUMN "approved_by_id" UUID;
ALTER TABLE "announcements" ADD COLUMN "audience" TEXT;
ALTER TABLE "platform_audit" ADD COLUMN "reason" TEXT;
ALTER TABLE "announcements" ADD CONSTRAINT "announcements_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE TABLE "platform_settings" (
  "key" TEXT NOT NULL,
  "value_json" JSONB NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "updated_by_id" UUID,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("key")
);
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE TABLE "platform_operation_intents" (
  "actor_id" UUID NOT NULL,
  "operation" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "result" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "platform_operation_intents_pkey" PRIMARY KEY ("actor_id", "operation", "key")
);
ALTER TABLE "platform_operation_intents" ADD CONSTRAINT "platform_operation_intents_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE TABLE "operator_mfa_factors" (
  "user_id" UUID NOT NULL,
  "encrypted_secret" TEXT NOT NULL,
  "confirmed_at" TIMESTAMPTZ(3) NOT NULL,
  "last_counter" BIGINT NOT NULL,
  CONSTRAINT "operator_mfa_factors_pkey" PRIMARY KEY ("user_id")
);
ALTER TABLE "operator_mfa_factors" ADD CONSTRAINT "operator_mfa_factors_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE TABLE "operator_recovery_codes" (
  "digest" TEXT NOT NULL,
  "user_id" UUID NOT NULL,
  "consumed_at" TIMESTAMPTZ(3),
  CONSTRAINT "operator_recovery_codes_pkey" PRIMARY KEY ("digest")
);
ALTER TABLE "operator_recovery_codes" ADD CONSTRAINT "operator_recovery_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "operator_recovery_codes_user_id_idx" ON "operator_recovery_codes"("user_id");
CREATE TABLE "platform_sessions" (
  "id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL,
  "last_seen_at" TIMESTAMPTZ(3) NOT NULL,
  "authenticated_at" TIMESTAMPTZ(3) NOT NULL,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "revoked_at" TIMESTAMPTZ(3),
  CONSTRAINT "platform_sessions_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "platform_sessions" ADD CONSTRAINT "platform_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "platform_sessions_user_id_expires_at_idx" ON "platform_sessions"("user_id", "expires_at");
CREATE TABLE "platform_refresh_verifiers" (
  "digest" TEXT NOT NULL,
  "session_id" UUID NOT NULL,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "consumed_at" TIMESTAMPTZ(3),
  CONSTRAINT "platform_refresh_verifiers_pkey" PRIMARY KEY ("digest")
);
ALTER TABLE "platform_refresh_verifiers" ADD CONSTRAINT "platform_refresh_verifiers_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "platform_sessions"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE INDEX "platform_refresh_verifiers_session_id_idx" ON "platform_refresh_verifiers"("session_id");
CREATE TABLE "platform_outbox" (
  "announcement_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "platform_outbox_pkey" PRIMARY KEY ("announcement_id")
);
ALTER TABLE "platform_outbox" ADD CONSTRAINT "platform_outbox_announcement_id_fkey" FOREIGN KEY ("announcement_id") REFERENCES "announcements"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE users ADD CONSTRAINT ck_user_revision CHECK (version > 0);
ALTER TABLE platform_roles ADD CONSTRAINT ck_role_revision CHECK (version > 0);
ALTER TABLE platform_audit ADD CONSTRAINT ck_platform_reason CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 5 AND 240);
ALTER TABLE operator_mfa_factors ADD CONSTRAINT ck_mfa_counter CHECK (last_counter >= 0 AND length(encrypted_secret) BETWEEN 48 AND 256);
ALTER TABLE platform_settings ADD CONSTRAINT ck_display CHECK (key='display' AND version>0 AND value_json ?& ARRAY['pageSize','months'] AND value_json - 'pageSize' - 'months' = '{}'::jsonb AND value_json->'pageSize' IN ('10','25','50') AND value_json->'months' IN ('3','6','12'));
ALTER TABLE platform_operation_intents ADD CONSTRAINT ck_platform_action CHECK (operation IN ('API-078','API-086','API-087') AND length(key) BETWEEN 8 AND 128 AND length(fingerprint)=64);
ALTER TABLE platform_sessions ADD CONSTRAINT ck_platform_expiry CHECK (expires_at>created_at AND expires_at<=created_at+interval '8 hours' AND authenticated_at>=created_at AND last_seen_at>=created_at);
ALTER TABLE announcements ADD CONSTRAINT ck_publication CHECK ((audience IS NULL AND approved_by_id IS NULL) OR (audience IS NOT NULL AND audience IN ('ALL','OWNERS') AND (published_at IS NULL)=(approved_by_id IS NULL) AND approved_by_id IS DISTINCT FROM author_id));
CREATE UNIQUE INDEX uq_platform_current ON platform_refresh_verifiers(session_id) WHERE consumed_at IS NULL;
CREATE INDEX "platform_audit_resource_id_occurred_at_idx" ON "platform_audit"("resource_id","occurred_at");
INSERT INTO platform_settings(key,value_json) VALUES ('display','{"pageSize":25,"months":6}');

-- Owner-only metadata reads are active only inside the fixed functions below.
CREATE POLICY console_read ON tenants FOR SELECT TO kf_migrator USING (current_setting('khata.console',true)='metadata');
CREATE POLICY console_read ON tenant_settings FOR SELECT TO kf_migrator USING (current_setting('khata.console',true)='metadata');
CREATE POLICY console_read ON memberships FOR SELECT TO kf_migrator USING (current_setting('khata.console',true)='metadata');
CREATE POLICY console_read ON tenant_roles FOR SELECT TO kf_migrator USING (current_setting('khata.console',true)='metadata');
CREATE POLICY console_read ON role_assignments FOR SELECT TO kf_migrator USING (current_setting('khata.console',true)='metadata');
CREATE POLICY console_transition ON tenants FOR UPDATE TO kf_migrator USING (current_setting('khata.console',true)='metadata' AND status IN ('ACTIVE','SUSPENDED')) WITH CHECK (status IN ('ACTIVE','SUSPENDED'));

CREATE FUNCTION kf_platform_registry()
RETURNS TABLE(id uuid,name text,slug text,status text,created_at timestamptz,currency text,timezone text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  PERFORM set_config('khata.console','metadata',true);
  RETURN QUERY
  SELECT t.id,t.name,t.slug,t.status::text,t.created_at,s.currency::text,s.timezone
  FROM public.tenants t LEFT JOIN public.tenant_settings s ON s.tenant_id=t.id;
  PERFORM set_config('khata.console','off',true);
END $$;
CREATE FUNCTION kf_platform_members(target uuid)
RETURNS TABLE(status text,role_name text,n int)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  PERFORM set_config('khata.console','metadata',true);
  RETURN QUERY
  SELECT m.status::text,NULL::text,count(*)::int FROM public.memberships m WHERE m.tenant_id=target GROUP BY m.status
  UNION ALL
  SELECT m.status::text,r.name,count(*)::int FROM public.memberships m
    JOIN public.role_assignments a ON a.tenant_id=m.tenant_id AND a.membership_id=m.id
    JOIN public.tenant_roles r ON r.tenant_id=a.tenant_id AND r.id=a.role_id
    WHERE m.tenant_id=target GROUP BY m.status,r.name;
  PERFORM set_config('khata.console','off',true);
END $$;

CREATE FUNCTION kf_platform_transition(target uuid,expected text,desired text,actor uuid,request uuid,why text)
RETURNS boolean LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF (expected,desired) NOT IN (('ACTIVE','SUSPENDED'),('SUSPENDED','ACTIVE')) OR NOT EXISTS (
    SELECT 1 FROM public.users u JOIN public.platform_assignments a ON a.user_id=u.id
    JOIN public.platform_grants g ON g.role_id=a.role_id JOIN public.permissions p ON p.id=g.permission_id
    WHERE u.id=actor AND u.disabled_at IS NULL AND u.verified_at IS NOT NULL AND p.code='platform.tenants.manage'
  ) THEN RETURN false; END IF;
  PERFORM set_config('khata.console','metadata',true);
  UPDATE public.tenants SET status=desired::public.tenant_state WHERE id=target AND status::text=expected;
  IF NOT FOUND THEN PERFORM set_config('khata.console','off',true); RETURN false; END IF;
  PERFORM set_config('khata.console','off',true);
  INSERT INTO public.platform_audit(actor_id,action,resource,resource_id,request_id,outcome,reason)
    VALUES(actor,'TENANT_'||desired,'tenant',target,request,'ALLOWED',why);
  RETURN true;
END $$;

CREATE FUNCTION kf_platform_account(target uuid,revision int,disable boolean,actor uuid,request uuid,why text)
RETURNS boolean LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE boss uuid;
BEGIN
  SELECT id INTO boss FROM public.platform_roles WHERE name='Super Admin' FOR UPDATE;
  IF boss IS NULL OR actor=target OR NOT EXISTS (
    SELECT 1 FROM public.users u JOIN public.platform_assignments a ON a.user_id=u.id
    JOIN public.platform_grants g ON g.role_id=a.role_id JOIN public.permissions p ON p.id=g.permission_id
    WHERE u.id=actor AND u.disabled_at IS NULL AND u.verified_at IS NOT NULL AND p.code='platform.users.manage'
  ) THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM public.platform_assignments WHERE user_id=target)
    AND NOT EXISTS (SELECT 1 FROM public.platform_assignments WHERE user_id=actor AND role_id=boss)
    THEN RETURN false; END IF;
  IF disable AND NOT EXISTS (
    SELECT 1 FROM public.users u JOIN public.platform_assignments a ON a.user_id=u.id
    JOIN public.operator_mfa_factors f ON f.user_id=u.id
    WHERE u.id<>target AND u.disabled_at IS NULL AND u.verified_at IS NOT NULL AND a.role_id=boss
  ) THEN RETURN false; END IF;
  UPDATE public.users SET disabled_at=CASE WHEN disable THEN clock_timestamp() END,version=version+1
   WHERE id=target AND version=revision AND (disabled_at IS NULL)=disable;
  IF NOT FOUND THEN RETURN false; END IF;
  IF disable THEN
    UPDATE public.sessions SET revoked_at=clock_timestamp() WHERE user_id=target AND revoked_at IS NULL;
    UPDATE public.platform_sessions SET revoked_at=clock_timestamp() WHERE user_id=target AND revoked_at IS NULL;
  END IF;
  INSERT INTO public.platform_audit(actor_id,action,resource,resource_id,request_id,outcome,reason)
    VALUES(actor,CASE WHEN disable THEN 'ACCOUNT_DISABLED' ELSE 'ACCOUNT_ENABLED' END,'user',target,request,'ALLOWED',why);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION kf_platform_registry(),kf_platform_members(uuid),kf_platform_transition(uuid,text,text,uuid,uuid,text),kf_platform_account(uuid,int,boolean,uuid,uuid,text) FROM PUBLIC;

CREATE FUNCTION kf_protect_bootstrap() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
  IF current_user <> 'kf_migrator' AND EXISTS (
    SELECT 1 FROM public.platform_roles WHERE name='Super Admin' AND id=CASE WHEN TG_OP='DELETE' THEN OLD.role_id ELSE NEW.role_id END
  ) THEN RAISE EXCEPTION 'protected role' USING ERRCODE='42501'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION kf_protect_bootstrap() FROM PUBLIC;
CREATE TRIGGER immutable_bootstrap BEFORE INSERT OR DELETE ON platform_grants FOR EACH ROW EXECUTE FUNCTION kf_protect_bootstrap();
COMMIT;
