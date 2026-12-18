-- D-029 canonical permission vocabulary (idempotent; owner-approved 2026-12-18).
-- Replaces the unused Phase 04 stubs (verified zero references before replacement):
--   party.view, invoice.issue, payment.post, payment.allocate, audit.view,
--   platform.registry.read, platform.lifecycle.manage (ledger.reverse reserved for Phase 09).
-- Removes only unreferenced legacy stub codes on re-seed if a database was initialized earlier.
DELETE FROM permissions p
WHERE (p.scope = 'TENANT' AND p.code IN ('party.view','invoice.issue','payment.post','payment.allocate','ledger.reverse','audit.view')
       AND NOT EXISTS (SELECT 1 FROM tenant_grants tg WHERE tg.permission_id = p.id))
   OR (p.scope = 'PLATFORM' AND p.code IN ('platform.registry.read','platform.lifecycle.manage')
       AND NOT EXISTS (SELECT 1 FROM platform_grants pg WHERE pg.permission_id = p.id));

-- 10 Phase 08 active TENANT permissions (37 future codes remain RESERVED in PERMISSION_CATALOG.md)
INSERT INTO permissions(scope,code) VALUES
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
