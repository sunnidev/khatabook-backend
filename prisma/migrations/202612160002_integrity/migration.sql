-- PostgreSQL additions to the Prisma-generated baseline.
BEGIN;
ALTER TABLE platform_grants ADD CONSTRAINT ck_platform_grants_scope CHECK (scope = 'PLATFORM');
ALTER TABLE tenant_grants ADD CONSTRAINT ck_tenant_grants_scope CHECK (scope = 'TENANT');
ALTER TABLE users ADD CONSTRAINT ck_users_email CHECK (email = lower(btrim(email)) AND email <> '');
ALTER TABLE tenant_settings ADD CONSTRAINT ck_tenant_settings_currency CHECK (currency = 'PKR');
ALTER TABLE journals ADD CONSTRAINT ck_journals_currency CHECK (currency = 'PKR');
ALTER TABLE invoices ADD CONSTRAINT ck_invoices_currency CHECK (currency = 'PKR');
ALTER TABLE payments ADD CONSTRAINT ck_payments_currency CHECK (currency = 'PKR');
ALTER TABLE expenses ADD CONSTRAINT ck_expenses_currency CHECK (currency = 'PKR');
ALTER TABLE sessions ADD CONSTRAINT ck_sessions_expires CHECK (expires_at > created_at);
ALTER TABLE refresh_verifiers ADD CONSTRAINT ck_refresh_verifiers_expires CHECK (expires_at > issued_at);
ALTER TABLE journals ADD CONSTRAINT ck_journals_reversal CHECK (reverse_of_id IS NULL OR (reverse_of_id <> id AND length(btrim(reason)) > 0 AND reason IS NOT NULL));
ALTER TABLE journal_lines ADD CONSTRAINT ck_journal_lines_amount CHECK (amount > 0 AND amount <> 'NaN'::numeric AND line_no > 0);
ALTER TABLE invoices ADD CONSTRAINT ck_invoices_issued CHECK ((journal_id IS NULL AND issued_at IS NULL AND number IS NULL) OR (journal_id IS NOT NULL AND issued_at IS NOT NULL AND series_id IS NOT NULL AND number > 0 AND number IS NOT NULL AND customer_snapshot IS NOT NULL));
ALTER TABLE invoices ADD CONSTRAINT ck_invoices_total CHECK (total >= 0 AND total <> 'NaN'::numeric);
ALTER TABLE invoice_lines ADD CONSTRAINT ck_invoice_lines_amounts CHECK (line_no > 0 AND quantity > 0 AND unit_price >= 0 AND discount >= 0 AND tax >= 0 AND line_total >= 0 AND 'NaN'::numeric NOT IN (quantity, unit_price, discount, tax, line_total));
ALTER TABLE payments ADD CONSTRAINT ck_payments_amount CHECK (amount > 0 AND amount <> 'NaN'::numeric);
ALTER TABLE expenses ADD CONSTRAINT ck_expenses_amount CHECK (amount > 0 AND amount <> 'NaN'::numeric);
ALTER TABLE allocations ADD CONSTRAINT ck_allocations_capacity CHECK (num_nonnulls(invoice_id, expense_id) = 1 AND amount > 0 AND amount <> 'NaN'::numeric AND undo_of_id IS DISTINCT FROM id);
ALTER TABLE file_assets ADD CONSTRAINT ck_file_assets_parent CHECK (num_nonnulls(invoice_id, export_id) = 1 AND bytes >= 0);
ALTER TABLE inbox_items ADD CONSTRAINT ck_inbox_items_source CHECK (num_nonnulls(announcement_id,event_id) = 1);
ALTER TABLE document_series ADD CONSTRAINT ck_document_series_value CHECK (last_value >= 0);
ALTER TABLE outbox_events ADD CONSTRAINT ck_outbox_events_version CHECK (event_version > 0 AND attempts >= 0);
ALTER TABLE operation_intents ADD CONSTRAINT ck_operation_intents_identity CHECK (btrim(client_key) <> '' AND btrim(action) <> '' AND fingerprint ~ '^[a-f0-9]{64}$');
ALTER TABLE accounts ADD CONSTRAINT ck_accounts_classification CHECK ((control IN ('GENERAL','OPENING') OR (control IN ('CASH','BANK','RECEIVABLE','SUPPLIER_ADVANCE') AND kind='ASSET') OR (control IN ('PAYABLE','CUSTOMER_ADVANCE') AND kind='LIABILITY')));
CREATE UNIQUE INDEX uq_address_default ON addresses (tenant_id,party_id,purpose) WHERE is_default AND archived_at IS NULL;
CREATE UNIQUE INDEX uq_current_verifier ON refresh_verifiers(session_id) WHERE consumed_at IS NULL;

CREATE FUNCTION kf_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'historical record is immutable' USING ERRCODE='23514';
END $$;

CREATE FUNCTION kf_financial_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'serializable' THEN
    RAISE EXCEPTION 'financial writes require a serializable transaction' USING ERRCODE='25001';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION kf_lock_document() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'journals' THEN
    IF TG_OP <> 'INSERT' AND OLD.status = 'POSTED' THEN
      RAISE EXCEPTION 'posted journal is immutable' USING ERRCODE='23514';
    END IF;
    IF TG_OP = 'INSERT' AND NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'assemble lines before posting' USING ERRCODE='23514';
    END IF;
  ELSIF OLD.journal_id IS NOT NULL THEN
    RAISE EXCEPTION 'posted source is immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION kf_guard_detail() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  business uuid; parent uuid; frozen boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN business := OLD.tenant_id; ELSE business := NEW.tenant_id; END IF;
  IF TG_TABLE_NAME = 'journal_lines' THEN
    IF TG_OP='UPDATE' AND (NEW.tenant_id,NEW.journal_id) IS DISTINCT FROM (OLD.tenant_id,OLD.journal_id) THEN RAISE EXCEPTION 'cannot reparent journal line' USING ERRCODE='23514'; END IF;
    IF TG_OP='DELETE' THEN parent:=OLD.journal_id; ELSE parent:=NEW.journal_id; END IF;
    SELECT status='POSTED' INTO frozen FROM journals WHERE tenant_id=business AND id=parent FOR UPDATE;
  ELSE
    IF TG_OP='UPDATE' AND (NEW.tenant_id,NEW.invoice_id) IS DISTINCT FROM (OLD.tenant_id,OLD.invoice_id) THEN RAISE EXCEPTION 'cannot reparent invoice line' USING ERRCODE='23514'; END IF;
    IF TG_OP='DELETE' THEN parent:=OLD.invoice_id; ELSE parent:=NEW.invoice_id; END IF;
    SELECT journal_id IS NOT NULL INTO frozen FROM invoices WHERE tenant_id=business AND id=parent FOR UPDATE;
  END IF;
  IF frozen THEN RAISE EXCEPTION 'posted detail is immutable' USING ERRCODE='23514'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION kf_check_journal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  j journals%ROWTYPE; original journals%ROWTYPE; source_count int;
BEGIN
  SELECT * INTO j FROM journals WHERE (tenant_id,id)=(NEW.tenant_id,NEW.id);
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF j.status <> 'POSTED' OR NOT EXISTS (
    SELECT 1 FROM journal_lines WHERE tenant_id=j.tenant_id AND journal_id=j.id
    HAVING count(*)>=2 AND sum(CASE side WHEN 'DEBIT' THEN amount ELSE -amount END)=0
  ) THEN RAISE EXCEPTION 'incomplete or unbalanced posting' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS (SELECT 1 FROM operation_intents WHERE tenant_id=j.tenant_id AND id=j.intent_id AND completed_at IS NOT NULL)
    OR NOT EXISTS (SELECT 1 FROM audit_events WHERE tenant_id=j.tenant_id AND intent_id=j.intent_id AND outcome='SUCCESS')
    OR NOT EXISTS (SELECT 1 FROM outbox_events WHERE tenant_id=j.tenant_id AND intent_id=j.intent_id) THEN
    RAISE EXCEPTION 'posting requires completed intent, audit and outbox' USING ERRCODE='23514';
  END IF;
  SELECT (SELECT count(*) FROM payments WHERE tenant_id=j.tenant_id AND journal_id=j.id)
       + (SELECT count(*) FROM invoices WHERE tenant_id=j.tenant_id AND journal_id=j.id)
       + (SELECT count(*) FROM expenses WHERE tenant_id=j.tenant_id AND journal_id=j.id) INTO source_count;
  IF source_count>1 THEN RAISE EXCEPTION 'journal has multiple source documents' USING ERRCODE='23514'; END IF;
  IF j.reverse_of_id IS NOT NULL THEN
    SELECT * INTO STRICT original FROM journals WHERE tenant_id=j.tenant_id AND id=j.reverse_of_id;
    IF original.reverse_of_id IS NOT NULL OR original.status <> 'POSTED' OR original.currency<>j.currency OR EXISTS (
      SELECT 1 FROM journal_lines WHERE tenant_id=j.tenant_id AND journal_id IN(j.id,original.id)
      GROUP BY account_id,party_id HAVING sum(CASE side WHEN 'DEBIT' THEN amount ELSE -amount END)<>0
    ) THEN RAISE EXCEPTION 'invalid full reversal' USING ERRCODE='23514'; END IF;
    IF EXISTS (
      SELECT 1 FROM allocations a JOIN payments p ON (p.tenant_id,p.id)=(a.tenant_id,a.payment_id)
      LEFT JOIN invoices i ON (i.tenant_id,i.id)=(a.tenant_id,a.invoice_id)
      LEFT JOIN expenses e ON (e.tenant_id,e.id)=(a.tenant_id,a.expense_id)
      WHERE a.tenant_id=j.tenant_id AND a.undo_of_id IS NULL AND original.id IN(p.journal_id,i.journal_id,e.journal_id,a.journal_id)
      AND NOT EXISTS (SELECT 1 FROM allocations u WHERE u.tenant_id=a.tenant_id AND u.undo_of_id=a.id)
    ) THEN RAISE EXCEPTION 'release allocations before reversal' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION kf_check_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  party_kind party_kind; journal_day date; sources int;
BEGIN
  IF NEW.journal_id IS NULL THEN RETURN NULL; END IF;
  SELECT book_date INTO journal_day FROM journals WHERE tenant_id=NEW.tenant_id AND id=NEW.journal_id AND status='POSTED' AND reverse_of_id IS NULL;
  IF journal_day IS DISTINCT FROM NEW.book_date THEN RAISE EXCEPTION 'source requires original posting on book date' USING ERRCODE='23514'; END IF;
  SELECT (SELECT count(*) FROM invoices WHERE tenant_id=NEW.tenant_id AND journal_id=NEW.journal_id)
    +(SELECT count(*) FROM payments WHERE tenant_id=NEW.tenant_id AND journal_id=NEW.journal_id)
    +(SELECT count(*) FROM expenses WHERE tenant_id=NEW.tenant_id AND journal_id=NEW.journal_id) INTO sources;
  IF sources<>1 THEN RAISE EXCEPTION 'posting already owns a source' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='expenses' THEN
    IF NEW.supplier_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM parties WHERE tenant_id=NEW.tenant_id AND id=NEW.supplier_id AND kind='SUPPLIER') THEN RAISE EXCEPTION 'supplier required' USING ERRCODE='23514'; END IF;
  ELSE
    SELECT kind INTO party_kind FROM parties WHERE tenant_id=NEW.tenant_id AND id=NEW.party_id;
    IF TG_TABLE_NAME='invoices' THEN
      IF party_kind<>'CUSTOMER' OR NOT EXISTS(SELECT 1 FROM invoice_lines WHERE tenant_id=NEW.tenant_id AND invoice_id=NEW.id HAVING count(*)>0 AND sum(line_total)=NEW.total) THEN RAISE EXCEPTION 'invalid issued invoice details' USING ERRCODE='23514'; END IF;
    ELSIF (NEW.direction='IN')<>(party_kind='CUSTOMER') THEN RAISE EXCEPTION 'invalid payment party direction' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION kf_check_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p payments%ROWTYPE; original allocations%ROWTYPE; target_party uuid; target_currency char(3); target_amount numeric; target_journal uuid; used_payment numeric; used_target numeric;
BEGIN
  SELECT * INTO STRICT p FROM payments WHERE (tenant_id,id)=(NEW.tenant_id,NEW.payment_id) FOR UPDATE;
  IF NEW.invoice_id IS NOT NULL THEN
    SELECT party_id,currency,total,journal_id INTO target_party,target_currency,target_amount,target_journal FROM invoices WHERE (tenant_id,id)=(NEW.tenant_id,NEW.invoice_id) FOR UPDATE;
  ELSE
    SELECT supplier_id,currency,amount,journal_id INTO target_party,target_currency,target_amount,target_journal FROM expenses WHERE (tenant_id,id)=(NEW.tenant_id,NEW.expense_id) AND method_id IS NULL FOR UPDATE;
  END IF;
  IF target_journal IS NULL OR target_party IS DISTINCT FROM p.party_id OR target_currency IS DISTINCT FROM p.currency THEN
    RAISE EXCEPTION 'ineligible allocation target' USING ERRCODE='23514';
  END IF;
  IF NEW.undo_of_id IS NOT NULL THEN
    SELECT * INTO STRICT original FROM allocations WHERE (tenant_id,id)=(NEW.tenant_id,NEW.undo_of_id);
    IF original.undo_of_id IS NOT NULL OR (original.payment_id,original.invoice_id,original.expense_id,original.amount) IS DISTINCT FROM (NEW.payment_id,NEW.invoice_id,NEW.expense_id,NEW.amount)
    OR NOT EXISTS(SELECT 1 FROM journals WHERE tenant_id=NEW.tenant_id AND id=NEW.journal_id AND reverse_of_id=original.journal_id) THEN
      RAISE EXCEPTION 'invalid allocation release' USING ERRCODE='23514';
    END IF;
  ELSIF EXISTS(SELECT 1 FROM journals WHERE tenant_id=NEW.tenant_id AND (reverse_of_id IN(p.journal_id,target_journal,NEW.journal_id) OR (id=NEW.journal_id AND reverse_of_id IS NOT NULL))) THEN
    RAISE EXCEPTION 'reversed obligation, payment or posting' USING ERRCODE='23514';
  END IF;
  SELECT coalesce(sum(CASE WHEN undo_of_id IS NULL THEN amount ELSE -amount END),0) INTO used_payment FROM allocations WHERE tenant_id=NEW.tenant_id AND payment_id=p.id;
  SELECT coalesce(sum(CASE WHEN undo_of_id IS NULL THEN amount ELSE -amount END),0) INTO used_target FROM allocations WHERE tenant_id=NEW.tenant_id AND (invoice_id=NEW.invoice_id OR expense_id=NEW.expense_id);
  IF used_payment NOT BETWEEN 0 AND p.amount OR used_target NOT BETWEEN 0 AND target_amount THEN RAISE EXCEPTION 'over-allocation' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION kf_intent_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR OLD.completed_at IS NOT NULL OR (to_jsonb(NEW)-'completed_at') IS DISTINCT FROM (to_jsonb(OLD)-'completed_at') THEN
    RAISE EXCEPTION 'durable intent identity is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_intent BEFORE UPDATE OR DELETE ON operation_intents FOR EACH ROW EXECUTE FUNCTION kf_intent_transition();
CREATE TRIGGER guard_journal BEFORE INSERT OR UPDATE OR DELETE ON journals FOR EACH ROW EXECUTE FUNCTION kf_lock_document();
CREATE CONSTRAINT TRIGGER balance_at_commit AFTER INSERT OR UPDATE ON journals DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kf_check_journal();
CREATE CONSTRAINT TRIGGER allocation_at_commit AFTER INSERT ON allocations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kf_check_allocation();
CREATE TRIGGER require_serializable BEFORE INSERT OR UPDATE OR DELETE ON journals FOR EACH ROW EXECUTE FUNCTION kf_financial_write();
CREATE TRIGGER require_serializable BEFORE INSERT OR UPDATE OR DELETE ON journal_lines FOR EACH ROW EXECUTE FUNCTION kf_financial_write();
CREATE TRIGGER require_serializable BEFORE INSERT OR UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION kf_financial_write();
CREATE TRIGGER require_serializable BEFORE INSERT OR UPDATE OR DELETE ON invoice_lines FOR EACH ROW EXECUTE FUNCTION kf_financial_write();
CREATE TRIGGER require_serializable BEFORE INSERT OR UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION kf_financial_write();
CREATE TRIGGER require_serializable BEFORE INSERT OR UPDATE OR DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION kf_financial_write();
CREATE TRIGGER require_serializable BEFORE INSERT OR UPDATE OR DELETE ON allocations FOR EACH ROW EXECUTE FUNCTION kf_financial_write();
CREATE TRIGGER require_serializable BEFORE INSERT OR UPDATE OR DELETE ON operation_intents FOR EACH ROW EXECUTE FUNCTION kf_financial_write();
CREATE TRIGGER immutable_posted BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION kf_lock_document();
CREATE TRIGGER immutable_posted BEFORE UPDATE OR DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION kf_lock_document();
CREATE TRIGGER lock_parent BEFORE INSERT OR UPDATE OR DELETE ON invoice_lines FOR EACH ROW EXECUTE FUNCTION kf_guard_detail();
CREATE TRIGGER lock_parent BEFORE INSERT OR UPDATE OR DELETE ON journal_lines FOR EACH ROW EXECUTE FUNCTION kf_guard_detail();
CREATE CONSTRAINT TRIGGER source_at_commit AFTER INSERT OR UPDATE ON invoices DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kf_check_source();
CREATE CONSTRAINT TRIGGER source_at_commit AFTER INSERT OR UPDATE ON expenses DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kf_check_source();
CREATE CONSTRAINT TRIGGER source_at_commit AFTER INSERT OR UPDATE ON payments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kf_check_source();
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION kf_immutable();
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON platform_audit FOR EACH ROW EXECUTE FUNCTION kf_immutable();
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION kf_immutable();
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON allocations FOR EACH ROW EXECUTE FUNCTION kf_immutable();

-- The trusted API or worker binds this setting after checking authority in the transaction.
-- An untrusted direct SQL client cannot be given these service credentials.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON tenants USING (id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON tenant_settings USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON memberships USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE tenant_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON tenant_roles USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE tenant_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON tenant_grants USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE role_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE role_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON role_assignments USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON invitations USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE parties ENABLE ROW LEVEL SECURITY;
ALTER TABLE parties FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON parties USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE addresses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON addresses USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON accounts USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE expense_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON expense_categories USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE payment_methods ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_methods FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON payment_methods USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE document_series ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_series FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON document_series USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE operation_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE operation_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON operation_intents USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE journals ENABLE ROW LEVEL SECURITY;
ALTER TABLE journals FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON journals USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE journal_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON journal_lines USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON invoices USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE invoice_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON invoice_lines USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE expenses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON expenses USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON payments USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE allocations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON allocations USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON audit_events USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON outbox_events USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON deliveries USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE inbox_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbox_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON inbox_items USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE export_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE export_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON export_requests USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
ALTER TABLE file_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_assets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON file_assets USING (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('khata.tenant_id', true), '')::uuid);
-- A DRAFT journal cannot survive commit. Attaching a source while it is still
-- open binds that source, its allocations and its intent to the same unit of work.
CREATE FUNCTION kf_require_open_posting() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.journal_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM journals WHERE tenant_id=NEW.tenant_id AND id=NEW.journal_id AND status='DRAFT'
  ) THEN RAISE EXCEPTION 'source or allocation requires an open posting' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bind_payment BEFORE INSERT ON payments FOR EACH ROW EXECUTE FUNCTION kf_require_open_posting();
CREATE TRIGGER bind_allocation BEFORE INSERT ON allocations FOR EACH ROW EXECUTE FUNCTION kf_require_open_posting();
CREATE TRIGGER bind_expense BEFORE INSERT OR UPDATE OF journal_id ON expenses FOR EACH ROW EXECUTE FUNCTION kf_require_open_posting();
CREATE TRIGGER bind_invoice BEFORE INSERT OR UPDATE OF journal_id ON invoices FOR EACH ROW EXECUTE FUNCTION kf_require_open_posting();

-- Financial classifications and event identity must remain stable after use.
CREATE FUNCTION kf_stable_fields() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE field_name text;
BEGIN
  FOREACH field_name IN ARRAY TG_ARGV LOOP
    IF to_jsonb(NEW)->field_name IS DISTINCT FROM to_jsonb(OLD)->field_name THEN
      RAISE EXCEPTION 'immutable identity or classification' USING ERRCODE='23514';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER stable_party BEFORE UPDATE ON parties FOR EACH ROW EXECUTE FUNCTION kf_stable_fields('tenant_id','id','kind');
CREATE TRIGGER stable_account BEFORE UPDATE ON accounts FOR EACH ROW EXECUTE FUNCTION kf_stable_fields('tenant_id','id','kind','control');
CREATE TRIGGER stable_envelope BEFORE UPDATE ON outbox_events FOR EACH ROW EXECUTE FUNCTION kf_stable_fields('tenant_id','id','intent_id','event_type','event_version','subject_id','created_at');
CREATE FUNCTION kf_series_progress() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id,NEW.id,NEW.kind,NEW.prefix) IS DISTINCT FROM (OLD.tenant_id,OLD.id,OLD.kind,OLD.prefix) OR NEW.last_value < OLD.last_value THEN
    RAISE EXCEPTION 'issued number series cannot move backwards or change identity' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER stable_series BEFORE UPDATE ON document_series FOR EACH ROW EXECUTE FUNCTION kf_series_progress();

COMMIT;
