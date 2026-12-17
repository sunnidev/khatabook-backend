-- Disposable cluster role grants for boundary tests. Production grants require review.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO kf_application,kf_worker;
GRANT SELECT ON tenants, tenant_settings, memberships, tenant_roles, permissions, accounts, expense_categories, payment_methods TO kf_application;
GRANT SELECT,INSERT,UPDATE,DELETE ON parties, invoices, invoice_lines, journal_lines, role_assignments TO kf_application;
GRANT SELECT,INSERT,UPDATE ON journals, operation_intents, document_series, outbox_events TO kf_application;
GRANT SELECT,INSERT ON payments, allocations, expenses, audit_events TO kf_application;
-- FOR UPDATE on capacity rows requires column update privilege. Posted rows reject edits by trigger.
GRANT UPDATE(id) ON payments, expenses TO kf_application;
GRANT SELECT ON tenants, memberships, outbox_events TO kf_worker;
GRANT UPDATE(available_at,lease_until,published_at,attempts) ON outbox_events TO kf_worker;
GRANT SELECT,INSERT,UPDATE(completed_at) ON deliveries TO kf_worker;
