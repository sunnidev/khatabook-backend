-- Synthetic fixtures. The harness creates this database and marker before loading.
DO $$ BEGIN
  IF current_database() <> 'khataflow_phase04_test' OR current_setting('khata.fixture',true) IS DISTINCT FROM 'disposable' THEN
    RAISE EXCEPTION 'disposable fixture database required';
  END IF;
END $$;
INSERT INTO users(id,email,password_hash) VALUES ('00000000-0000-4000-8000-000000000001','tester@example.invalid','disabled-test-verifier') ON CONFLICT DO NOTHING;
DO $$
DECLARE
  n int; t uuid; m uuid; r uuid; customer uuid; cash uuid; cost uuid;
BEGIN
  FOR n IN 1..2 LOOP
    t := ('10000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid;
    m := ('20000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid;
    PERFORM set_config('khata.tenant_id',t::text,true);
    INSERT INTO tenants(id,slug,name) VALUES(t,'fixture-'||n,'Test book '||n) ON CONFLICT DO NOTHING;
    INSERT INTO tenant_settings(tenant_id,timezone) VALUES(t,'Asia/Karachi') ON CONFLICT DO NOTHING;
    INSERT INTO memberships(tenant_id,id,user_id) VALUES(t,m,'00000000-0000-4000-8000-000000000001') ON CONFLICT DO NOTHING;
    INSERT INTO tenant_roles(tenant_id,name) SELECT t,role_name FROM unnest(ARRAY['Business Owner','Business Admin','Manager','Staff']) role_name ON CONFLICT DO NOTHING;
    SELECT id INTO r FROM tenant_roles WHERE tenant_id=t AND name='Business Owner';
    INSERT INTO role_assignments(tenant_id,membership_id,role_id) VALUES(t,m,r) ON CONFLICT DO NOTHING;
    INSERT INTO parties(tenant_id,kind,code,name) VALUES (t,'CUSTOMER','C01','Fixture customer'),(t,'SUPPLIER','S01','Fixture supplier') ON CONFLICT DO NOTHING;
    INSERT INTO accounts(tenant_id,code,name,kind,control) VALUES
      (t,'100','Fixture cash','ASSET','CASH'),(t,'110','Fixture receivables','ASSET','RECEIVABLE'),
      (t,'210','Fixture payables','LIABILITY','PAYABLE'),(t,'400','Fixture revenue','INCOME','GENERAL'),(t,'500','Fixture cost','EXPENSE','GENERAL') ON CONFLICT DO NOTHING;
    SELECT id INTO cash FROM accounts WHERE tenant_id=t AND code='100';
    SELECT id INTO cost FROM accounts WHERE tenant_id=t AND code='500';
    INSERT INTO payment_methods(tenant_id,name,account_id) VALUES(t,'Cash',cash) ON CONFLICT DO NOTHING;
    INSERT INTO expense_categories(tenant_id,name,account_id) VALUES(t,'Supplies',cost) ON CONFLICT DO NOTHING;
    INSERT INTO document_series(tenant_id,kind,prefix) VALUES(t,'INVOICE','INV') ON CONFLICT DO NOTHING;
  END LOOP;
END $$;
