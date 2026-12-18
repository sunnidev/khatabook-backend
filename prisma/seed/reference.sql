-- D-029 + D-036 canonical permission vocabulary (idempotent; owner-approved 2026-12-18).
-- Replaces unused Phase 04 stubs (ledger.reverse removed from delete list in Phase 09 because
-- it is now activated as a canonical Phase 09 TENANT permission).
DELETE FROM permissions p
WHERE (p.scope = 'TENANT' AND p.code IN ('party.view','invoice.issue','payment.post','payment.allocate','audit.view')
       AND NOT EXISTS (SELECT 1 FROM tenant_grants tg WHERE tg.permission_id = p.id))
   OR (p.scope = 'PLATFORM' AND p.code IN ('platform.registry.read','platform.lifecycle.manage')
       AND NOT EXISTS (SELECT 1 FROM platform_grants pg WHERE pg.permission_id = p.id));

-- 39 active TENANT permissions (10 Phase 08 + 29 Phase 09 MVP).
-- 2 Candidate (invoices.export, invoices.share), 6 other reserved (expenses.attach,
-- reports.export, inbox.readOwn, inbox.manageOwn, sync.register, sync.read), and
-- 1 excluded commercial code (billing.read, AQ-25) remain unseeded.
INSERT INTO permissions(scope,code) VALUES
 -- Phase 08 (10)
 ('TENANT','business.switch'),
 ('TENANT','business.read'),
 ('TENANT','business.update'),
 ('TENANT','staff.read'),
 ('TENANT','staff.invite'),
 ('TENANT','staff.manage'),
 ('TENANT','staff.suspend'),
 ('TENANT','roles.read'),
 ('TENANT','roles.manage'),
 ('TENANT','audit.read'),
 -- Phase 09 MVP (29)
 ('TENANT','customers.read'),
 ('TENANT','customers.create'),
 ('TENANT','customers.update'),
 ('TENANT','customers.archive'),
 ('TENANT','suppliers.read'),
 ('TENANT','suppliers.create'),
 ('TENANT','suppliers.update'),
 ('TENANT','suppliers.archive'),
 ('TENANT','ledger.read'),
 ('TENANT','ledger.post'),
 ('TENANT','ledger.reverse'),
 ('TENANT','transactions.read'),
 ('TENANT','transactions.post'),
 ('TENANT','invoices.read'),
 ('TENANT','invoices.create'),
 ('TENANT','invoices.update'),
 ('TENANT','invoices.deleteDraft'),
 ('TENANT','invoices.issue'),
 ('TENANT','invoices.reverse'),
 ('TENANT','payments.read'),
 ('TENANT','payments.record'),
 ('TENANT','payments.allocate'),
 ('TENANT','payments.reverse'),
 ('TENANT','expenses.read'),
 ('TENANT','expenses.create'),
 ('TENANT','expenses.update'),
 ('TENANT','expenses.post'),
 ('TENANT','dashboard.read'),
 ('TENANT','reports.read'),
 -- 16 PLATFORM permissions (isolated from tenant roles via ck_tenant_grants_scope; API-006/075-092 stay disabled)
 ('PLATFORM','platform.analytics.read'),
 ('PLATFORM','platform.announcements.approve'),
 ('PLATFORM','platform.announcements.create'),
 ('PLATFORM','platform.announcements.read'),
 ('PLATFORM','platform.audit.read'),
 ('PLATFORM','platform.health.read'),
 ('PLATFORM','platform.roles.manage'),
 ('PLATFORM','platform.roles.read'),
 ('PLATFORM','platform.settings.manage'),
 ('PLATFORM','platform.settings.read'),
 ('PLATFORM','platform.support.end'),
 ('PLATFORM','platform.support.request'),
 ('PLATFORM','platform.tenants.manage'),
 ('PLATFORM','platform.tenants.read'),
 ('PLATFORM','platform.users.manage'),
 ('PLATFORM','platform.users.read')
ON CONFLICT(scope,code) DO NOTHING;

INSERT INTO platform_roles(name) VALUES ('Super Admin') ON CONFLICT(name) DO NOTHING;
