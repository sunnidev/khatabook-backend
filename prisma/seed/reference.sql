-- Idempotent reference vocabulary. Role assignments require separate authorization.
INSERT INTO permissions(scope,code) VALUES
 ('PLATFORM','platform.registry.read'),('PLATFORM','platform.lifecycle.manage'),
 ('TENANT','party.view'),('TENANT','invoice.issue'),('TENANT','payment.post'),
 ('TENANT','payment.allocate'),('TENANT','ledger.reverse'),('TENANT','audit.view')
ON CONFLICT(scope,code) DO NOTHING;
INSERT INTO platform_roles(name) VALUES ('Super Admin') ON CONFLICT(name) DO NOTHING;
