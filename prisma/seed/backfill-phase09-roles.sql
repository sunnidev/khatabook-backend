-- D-036 Option A existing-tenant role backfill (owner-approved 2026-12-18).
-- Run strictly as kf_migrator (NOT kf_application) AFTER prisma/seed/reference.sql.
-- Idempotently grants the 29 newly activated Phase 09 MVP TENANT permissions ONLY to
-- existing Business Owner roles. Does NOT expand Business Admin, Manager, Staff or
-- any custom roles. Uses existing TO kf_migrator RLS lookup policy with zero BYPASSRLS.
DO $$
DECLARE
  u record;
  t record;
  seen uuid[] := ARRAY[]::uuid[];
  codes text[] := ARRAY[
    'customers.read','customers.create','customers.update','customers.archive',
    'suppliers.read','suppliers.create','suppliers.update','suppliers.archive',
    'ledger.read','ledger.post','ledger.reverse',
    'transactions.read','transactions.post',
    'invoices.read','invoices.create','invoices.update','invoices.deleteDraft','invoices.issue','invoices.reverse',
    'payments.read','payments.record','payments.allocate','payments.reverse',
    'expenses.read','expenses.create','expenses.update','expenses.post',
    'dashboard.read','reports.read'
  ];
BEGIN
  IF current_user <> 'kf_migrator' THEN
    RAISE EXCEPTION 'backfill-phase09-roles.sql must be executed by kf_migrator' USING ERRCODE = '42501';
  END IF;
  BEGIN
    FOR u IN SELECT id FROM public.users ORDER BY id ASC LOOP
      PERFORM set_config('khata.lookup_user_id', u.id::text, true);
      FOR t IN SELECT DISTINCT tenant_id FROM public.memberships WHERE user_id = u.id ORDER BY tenant_id ASC LOOP
        IF t.tenant_id = ANY(seen) THEN
          CONTINUE;
        END IF;
        seen := array_append(seen, t.tenant_id);
        PERFORM set_config('khata.tenant_id', t.tenant_id::text, true);
        INSERT INTO public.tenant_grants(tenant_id, role_id, permission_id, scope)
        SELECT tr.tenant_id, tr.id, p.id, 'TENANT'::public.scope
        FROM public.tenant_roles tr
        CROSS JOIN public.permissions p
        WHERE tr.tenant_id = t.tenant_id
          AND tr.name = 'Business Owner'
          AND p.scope = 'TENANT'
          AND p.code = ANY(codes)
        ON CONFLICT (tenant_id, role_id, permission_id) DO NOTHING;
        PERFORM set_config('khata.tenant_id', '', true);
      END LOOP;
      PERFORM set_config('khata.lookup_user_id', '', true);
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('khata.tenant_id', '', true);
    PERFORM set_config('khata.lookup_user_id', '', true);
    RAISE;
  END;
END $$;
