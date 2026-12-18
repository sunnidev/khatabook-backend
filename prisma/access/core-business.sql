-- D-035 development and isolated testing only (owner-approved 2026-12-18).
-- Run as kf_migrator after all migrations, scripts/local-grants.sql,
-- prisma/access/identity.sql and prisma/access/tenancy.sql.
-- 230 exact new column/action pairs (108 SELECT + 82 INSERT + 40 UPDATE) across 14 tables
-- + 2 RLS-scoped draft-only DELETE grants (invoices, invoice_lines).
-- Zero changes to kf_identity (53 pairs), tenancy.sql (108 pairs + 2 DELETE + 4 EXECUTE),
-- or local-grants.sql (SELECT on tenants and parties).

-- parties: SELECT (10 cols) inherited from scripts/local-grants.sql
GRANT INSERT (tenant_id, kind, code, name, phone, email, assigned_to_id),
      UPDATE (name, phone, email, assigned_to_id, archived_at, version)
  ON public.parties TO kf_application;

GRANT SELECT (id, tenant_id, party_id, purpose, address_text, is_default, archived_at),
      INSERT (tenant_id, party_id, purpose, address_text, is_default),
      UPDATE (purpose, address_text, is_default, archived_at)
  ON public.addresses TO kf_application;

GRANT SELECT (id, tenant_id, code, name, kind, control, archived_at),
      INSERT (tenant_id, code, name, kind, control),
      UPDATE (name, archived_at)
  ON public.accounts TO kf_application;

GRANT SELECT (id, tenant_id, name, account_id, archived_at),
      INSERT (tenant_id, name, account_id),
      UPDATE (name, account_id, archived_at)
  ON public.expense_categories TO kf_application;

GRANT SELECT (id, tenant_id, name, account_id, archived_at),
      INSERT (tenant_id, name, account_id),
      UPDATE (name, account_id, archived_at)
  ON public.payment_methods TO kf_application;

GRANT SELECT (id, tenant_id, kind, prefix, last_value),
      INSERT (tenant_id, kind, prefix),
      UPDATE (last_value)
  ON public.document_series TO kf_application;

GRANT SELECT (id, tenant_id, intent_id, book_date, currency, description, status, reverse_of_id, reason, created_at),
      INSERT (tenant_id, intent_id, book_date, description, reverse_of_id, reason),
      UPDATE (status)
  ON public.journals TO kf_application;

GRANT SELECT (id, tenant_id, journal_id, line_no, account_id, party_id, side, amount),
      INSERT (tenant_id, journal_id, line_no, account_id, party_id, side, amount)
  ON public.journal_lines TO kf_application;

GRANT SELECT (id, tenant_id, party_id, creator_id, journal_id, series_id, number, book_date, due_date, currency, customer_snapshot, billing_address, total, version, issued_at),
      INSERT (tenant_id, party_id, creator_id, book_date, due_date, billing_address, total),
      UPDATE (party_id, book_date, due_date, customer_snapshot, billing_address, total, version, journal_id, series_id, number, issued_at),
      DELETE
  ON public.invoices TO kf_application;

GRANT SELECT (id, tenant_id, invoice_id, line_no, description, quantity, unit_price, discount, tax, line_total),
      INSERT (tenant_id, invoice_id, line_no, description, quantity, unit_price, discount, tax, line_total),
      DELETE
  ON public.invoice_lines TO kf_application;

GRANT SELECT (id, tenant_id, category_id, creator_id, supplier_id, method_id, journal_id, book_date, currency, amount, description, version),
      INSERT (tenant_id, category_id, creator_id, supplier_id, method_id, book_date, amount, description),
      UPDATE (category_id, supplier_id, method_id, book_date, amount, description, version, journal_id)
  ON public.expenses TO kf_application;

-- UPDATE (id) is required strictly for PostgreSQL SELECT ... FOR UPDATE in kf_check_allocation()
-- and deterministic locking. The immutable_history trigger unconditionally rejects every
-- actual UPDATE on payments (SQLSTATE 23514).
GRANT SELECT (id, tenant_id, party_id, method_id, journal_id, direction, book_date, currency, amount, reference),
      INSERT (tenant_id, party_id, method_id, journal_id, direction, book_date, amount, reference),
      UPDATE (id)
  ON public.payments TO kf_application;

GRANT SELECT (id, tenant_id, payment_id, invoice_id, expense_id, journal_id, undo_of_id, amount),
      INSERT (tenant_id, payment_id, invoice_id, expense_id, journal_id, undo_of_id, amount)
  ON public.allocations TO kf_application;

GRANT SELECT (id, tenant_id, intent_id, event_type, subject_id, created_at),
      INSERT (tenant_id, intent_id, event_type, subject_id)
  ON public.outbox_events TO kf_application;
