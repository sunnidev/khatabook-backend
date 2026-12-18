# KhataFlow database checkout

This backend repository owns the owner-approved D-017 development baseline verified on PostgreSQL 18.7 (2026-12-16), Prisma 7.10.1 schema, lockfile, migrations and repeatable tests. The central workspace documentation is separately maintained under D-013. In a full workspace open [the database overview](../../docs/database/DATABASE_OVERVIEW.md).

Phase 05 retained disabled installation scripts after auditing the lockfile. Follow the [development guide](DEVELOPMENT.md) and use npm ci --ignore-scripts. Use Node 24 LTS, then npm run db:validate and npm run db:generate. prisma7.config.ts reads DATABASE_URL from the environment. Supply secrets through the process environment. Keep local environment files outside Git. Only run migrate deploy against an explicitly authorized database using its migration identity.

For disposable verification set PG_BIN to the directory containing initdb, pg_ctl, pg_dump and pg_restore. Run npm run db:test. The runner creates a new cluster, creates separate non-owner application and worker roles, migrates, seeds and tests two synthetic businesses. It also restores into a separate test database and stops the cluster. It never uses an existing application connection.

For a full workspace run npm run db:metadata to rebuild the schema metadata, dictionary, catalogs, diagrams and embedded HTML data. node scripts/check-erd.mjs exercises the standalone explorer and exports SVGs using a local headless browser and a browser-loadable Mermaid ES module selected by MERMAID_MODULE. PG_BIN, MERMAID_MODULE and CHROME_PATH are development tool locations. No additional runtime packages are needed for diagram viewing.

Use transaction-local tenant context and serializable financial writes. Restrict service credentials and keep Prisma model types behind the API. Posting, tax, rounding, retention and security procedure approvals remain subject to the central policy register.

## Phase 08 additive revision (`2026-12-18.1`, `D-028`)

Preserves both original migrations (`202612160001_baseline`, `202612160002_integrity`) and adds `202612180003_tenancy_support` (**39 models**, **84 foreign keys**, **27 forced RLS tables**, **32 RLS policies** = 27 `tenant_scope` + 5 `migrator_*`). Adds `tenant_creation_intents`, nullable `invitations.invited_by_id` (composite FK to `memberships(tenant_id, id)`), `ck_invitations_email`, `uq_invitation_pending`, and 4 zero-dynamic-SQL `SECURITY DEFINER` lookup functions (`pg_temp` last, `REVOKE ALL FROM PUBLIC`). Apply `prisma/access/tenancy.sql` (108 column/action pairs + 2 `DELETE` + 4 `EXECUTE` on `kf_application`) and `prisma/seed/reference.sql` in isolated development setups; see [TENANCY.md](TENANCY.md).
