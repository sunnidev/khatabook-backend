# KhataFlow backend

See the [Phase 15 synchronization guide](../docs/backend/sync/MOBILE_SYNC.md) for the current 108-operation contract. The phase-specific counts below record earlier baselines.

## Phase 11 · Local platform console

Off by default. The Phase 11 [OpenAPI document](docs/openapi.json) included 106 operations over 85 paths, SHA-256 `05DDE10FBF95360F20289C36B67DDE497DD5C302CCD4AABFFDB81D0E50D49EB9`. The earlier sections describe historical feature sets. The business API excludes operators. Never use database credentials for sign-in.

### Disposable verification

With Node 24, locked dependencies, Docker Redis available locally and PostgreSQL 18 binaries, run from this folder in PowerShell.

```powershell
$env:PG_BIN='C:\Program Files\PostgreSQL\18\bin'
npm.cmd run db:generate
npm.cmd run check
node scripts/check-platform-contract.mjs
node scripts/test-database.mjs --platform --core --combined
```

### Private operator enrollment and recovery

For an automated rehearsal, use `node scripts/test-database.mjs --platform` from backend with PG_BIN set. The platform tests launch the actual Node CLI and destroy the database afterward. See the subprocess controller in [flows.test.ts](tests/platform/flows.test.ts).

For owner-controlled local use, prepare the isolated database and role grants described below. Start a private process with `node scripts/operator.mjs` in the backend directory. Use a trusted controller with non-TTY stdin and private stdout, NODE_ENV=development, OPERATOR_PROVISION_DATABASE_URL for that disposable loopback kf_migrator and the correct PLATFORM_FACTOR_KEY. Do not run this in the API process or an interactive shell that echoes secrets. Keep the pipes open between the following exchanges.

1. Send a single JSON line with email, password and role. Only use a synthetic .test identity and the documented approved role names. For recovery include recoveryCode with the existing password and one unused recovery code. Recovery preserves the existing assignment.
2. Consume the enrollment field privately. Import it into a trusted TOTP authenticator using six digits, SHA-1 and 30 seconds. Send the current code as plain digits on a second line and close stdin. Never put either line in an argument, script literal, console transcript or test attachment.
3. Require exit 0 and a final object containing id and eight one-use codes. Save those once in protected storage. Never publish output. A nonzero exit or missing result requires reconciliation with audit evidence before another attempt.
4. Use a fresh counter for the next /platform/login. Successful recovery rotates the factor and code set and invalidates prior sessions. Verify that the previous device returns to sign-in. Production and incomplete enrollment must fail closed. Keep key material separate from the web deployment.

### Local activation

1. Only use a new isolated database. Follow the existing role and auth setup below. Create a separate LOGIN NOINHERIT kf_platform role with a unique password and no administrative, ownership, membership or RLS bypass rights. Follow [the fixture order](scripts/test-database.mjs) for Prisma deploy through 0004, reference data, local, identity, tenancy and core grants. Apply [platform.sql](prisma/access/platform.sql) as kf_migrator. Never apply to an existing database without authorization.
2. In an offline development process only, provide OPERATOR_PROVISION_DATABASE_URL for loopback kf_migrator and PLATFORM_FACTOR_KEY through a protected environment. Run `node scripts/operator.mjs` via an interactive controller with private piped stdin and stdout. The first JSON line provides a synthetic .test email, strong password and role (Super Admin for bootstrap, Observer, Editor or Publisher thereafter). Use recoveryCode with existing credentials for recovery. Import the returned enrollment secret into the authenticator and send the six-digit TOTP on a second line. Securely retain the eight one-time codes. Never log this exchange. Wait for a fresh code before sign-in. The disposable harness automates this without creating a persistent account.
3. Start Fastify separately with the existing development auth environment, AUTH_ENABLED=true, PLATFORM_ENABLED=true and PLATFORM_DATABASE_URL for kf_platform on 127.0.0.1 using the same port and database as the other two pools. Use a distinct URL-safe password of at least 24 characters. Provide independent random PLATFORM_SIGNING_KEY, PLATFORM_STATE_KEY and PLATFORM_FACTOR_KEY, each 64 lowercase hexadecimal characters. Use the same factor key as enrollment. Never put provisioning credentials in this environment. Run `npm.cmd run dev` on a free loopback port with the configured HTTPS browser origin.
4. Enable the web application separately and use /platform/login behind its HTTPS proxy. Platform mode rejects production. No default credentials, customer data or external delivery are required. The parent workspace documents permissions in docs/backend/platform/PLATFORM_DATABASE_ACCESS.md.

## Phase 09 · Core Business APIs, Digital Khata & Accounting Engine (`COMPLETED`)

See [standalone setup](docs/CORE_BUSINESS.md) and [enabled OpenAPI](docs/openapi.json). When `AUTH_ENABLED=true`, Phase 09 adds **47** opt-in core business and accounting operations (`38` `API_INVENTORY.md` MVP + `9` supporting `P09-01`–`P09-09` = `21 GET` + `26` mutations) alongside the 35 inherited operations (**82 operations total** across 64 unique paths; OpenAPI 3.1.0 SHA-256 `78180C98617585C5962E7945C0DFAC577EF3B0DC0F2B267271C23133E1303915`): native `BigInt` fixed-point `PKR` arithmetic (**0** new npm packages), customers & suppliers with addresses & statements, default Chart of Accounts (10 protected system + 5 starter expense + custom) & payment methods/expense categories/`INV-` series, atomic `Serializable` double-entry posting engine, opening balances & Digital Khata, direct transactions & `API-046` outcome lookup, sales invoices (`ROUND_HALF_UP`, exclusive tax `taxRate` XOR `tax`), supplier bills via credit `expenses` (**Option A** — NOT dedicated line-item purchase invoices or inventory), customer collections & supplier disbursements, explicit payment allocations & zero-cash advance reclassification, full linked reversals with allocation checks, open accounting dates (**Option A**), dashboard, and 8 basic posted reports.

**Phase 09 · `COMPLETED` · Owner-approved 2026-12-18 (`D-032`–`D-036` retained for local development and isolated testing only; no production deployment, statutory FBR/tax compliance, or Phase 10 authorization).** Zero new migrations (`0001`–`0003` unchanged; 39 models / 39 tables / 84 FKs / 27 forced RLS tables / 32 policies). `prisma/access/core-business.sql` grants **230** exact new column/action pairs (`108 SELECT + 82 INSERT + 40 UPDATE`) across 14 tables + **2** draft-only RLS-scoped `DELETE` grants (`invoices`, `invoice_lines`), preserving `kf_identity` (53 pairs) and `tenancy.sql` (108 pairs + 2 `DELETE` + 4 `EXECUTE`). `prisma/seed/reference.sql` activates 29 MVP `TENANT` codes (`39 TENANT + 16 PLATFORM = 55` rows, retaining `ledger.reverse`). `prisma/seed/backfill-phase09-roles.sql` (**Option A**, `kf_migrator`-only, 0 `BYPASSRLS`) grants the 29 new codes **only** to existing `Business Owner` roles (`39/8/2/2`; new businesses receive `39/34/19/8`; custom roles untouched). `webMutationRoutes` holds **36** exact `METHOD /path` entries. Run `npm run test:core` (10 live scenarios incl. closeout `Phase 09.H`, strict `core-business.sql`, NOT `test-roles.sql`) and `node scripts/check-container.mjs NAME:TAG --auth --tenancy --core`. **0** new npm packages (`package-lock.json` SHA-256 `583D92E57BF6E29C0C1E41CB5808A51AE392435AADD83B99314018EB3EB7F10D`, 418 entries, both npm audits 0/0). `KI-012`, `KI-014` (211 Debian OS matches, 114 IDs, 4 Critical, 34 High, 0 fixable, 0 npm) and `KI-015` remain open; `AQ-01`–`AQ-29` are `28 OPEN + 1 DEFERRED (AQ-25)`. In the full workspace see `../docs/phases/phase-09/SUMMARY.md`, `../docs/backend/core-business/CORE_BUSINESS_OVERVIEW.md`, and `../docs/frontend/handover/PHASE_10_FRONTEND_HANDOVER.md` (excluded from a standalone checkout under `D-013`). Phase 10 is `NOT_STARTED`.

## Phase 08 · Multi-tenancy, memberships & RBAC (`COMPLETED`)

See [standalone setup](docs/TENANCY.md) and [enabled OpenAPI](docs/openapi.json). When `AUTH_ENABLED=true`, Phase 08 adds **18** opt-in operations alongside the 3 operational GETs and 14 ordinary auth operations (**35 operations total**; OpenAPI 3.1.0 SHA-256 `2105140FD1FF7238A682C361B6F3B659115FCB5C9CA94449D0CFAE029C7C3815`): atomic business creation (`Idempotency-Key`), membership discovery, stateless switching, profile/settings with optimistic `version`, canonical RBAC (10 active `TENANT` + 16 `PLATFORM` seeded permissions, 37 reserved), restricted custom roles, membership lifecycle, staff invitations (`invited_by_id`, 11-point acceptance revalidation, proof-rotating resend), and redacted tenant audit. Run `npm run test:tenancy` against disposable fixtures (strictly minimal `local-grants.sql` + `identity.sql` + `tenancy.sql`, NOT `test-roles.sql`) and `node scripts/check-container.mjs NAME:TAG --auth --tenancy` for two-instance Linux verification.

**Phase 08 · `COMPLETED` · Owner-approved 2026-12-18 (local development and isolated testing only; `D-028`–`D-031` retained approved, no production deployment or Phase 09 authorization).** Additive migration `202612180003_tenancy_support` preserves both Phase 04 migrations untouched (39 models, 84 FKs, 27 forced RLS tables, 32 policies, 4 `SECURITY DEFINER` lookup functions). `kf_identity` remains at 53 exact pairs (`D-023`); `prisma/access/tenancy.sql` grants **108** exact column/action pairs (+3 for `invitations.invited_by_id`) + 2 `DELETE` + 4 `EXECUTE` on `kf_application`. **0** new npm packages (`package-lock.json` SHA-256 `583D92E57BF6E29C0C1E41CB5808A51AE392435AADD83B99314018EB3EB7F10D`, 418 entries, `ignore-scripts=true`, `@prisma/config@7.10.1` → `effect@3.22.6` override retained; both npm audits 0/0). `KI-012`, `KI-014` (211 Debian OS matches, 114 IDs, 4 Critical, 34 High, 0 fixable, 0 npm) and `KI-015` remain open. In the full workspace see `../docs/phases/phase-08/SUMMARY.md` and `../docs/backend/tenancy/TENANCY_OVERVIEW.md` (excluded from a standalone checkout under `D-013`). Phase 09 is `NOT_STARTED`.

## Phase 07 · Ordinary account authentication

See [standalone setup](docs/AUTHENTICATION.md) and [enabled OpenAPI](docs/openapi.json). `AUTH_ENABLED` defaults off. The development profile adds 14 routes alongside the three operational GETs (17 operations total; OpenAPI SHA-256 `A845AF32D4B3CC43BD7C23878FAA96E2023E7323885FEA18E87E4078C9591734`) with verified login, separate web and native transport, password recovery, replay detection and personal sessions. Run `npm run test:auth` against disposable fixtures.

**Phase 07 · COMPLETED · Owner-approved 2026-12-18 (local development and isolated testing only).** The owner approved the ordinary global identity and session management implementation, retained `D-023` (53 exact column/action pairs on `kf_identity`; no expansion) and approved 15 named development-only defaults from `D-024`–`D-027`. Remaining policies inside `D-024`–`D-027`, the `NFR-SEC-003` login rate-limit variance (counting successes vs failures only), the `API-001` natural-key registration interpretation and the `API-012` route path remain open proposals (in the full workspace see `../docs/DECISION_LOG.md` and `../docs/phases/phase-07/SUMMARY.md`; a standalone checkout excludes central files under `D-013`). Pinned `package-lock.json` SHA-256 is `583D92E57BF6E29C0C1E41CB5808A51AE392435AADD83B99314018EB3EB7F10D` (keep `ignore-scripts=true` and the scoped `@prisma/config@7.10.1` → `effect@3.22.6` override). No tenant access, privileged operator sign-in (`API-006`), external mail, unrestricted database privileges or production approval. `KI-012`, `KI-014` (211 Debian OS matches, 114 advisory IDs, 4 Critical, 34 High, 0 listed fixes; separate from 0/0 npm audit results) and `KI-015` remain open. Phase 08 is `NOT_STARTED`.

This repository owns the Fastify REST API, Prisma access to PostgreSQL, tenant authorization and authoritative financial posting for the web and mobile clients. The approved Phase 01 deliverable is a planning baseline. See the [development guide](docs/DEVELOPMENT.md) for local startup and verification.

Maintain API-specific setup, configuration, migration, test and deployment instructions here as those capabilities are implemented. The backend owns its dependencies, lockfile, environment and deployment workflow. In the full KhataFlow workspace, project requirements, architecture and phase records are in the sibling workspace directory `../docs/`. Outstanding accounting policies remain provisional.

## Phase 02 design handover

Review screen-level read models, tenant context, event semantics and permissions before planning Fastify contracts. In the complete workspace see `../docs/design/handover/BACKEND_DATA_REQUIREMENTS.md`. This repository retains its own environment, dependencies and release process.

## Phase 03 architecture reference · 2026-12-16 · owner-approved baseline

Resolve current membership and action authority before scoped access. Commit financial sources, lines, allocations, durable intent, audit and outbox together. Recheck worker authority after commit. Own validation, schema compatibility and versioned OpenAPI publication.

D-013 preserves independent releases. D-015 preserves the approved design. D-003 and D-016 are approved subject to their recorded gates. Enforce tenant-aware foreign keys and exact balanced journal writes in the shared PostgreSQL schema. Issue short-lived JWTs, rotate refresh families, detect reuse and enforce current resource grants. In the full workspace see `../docs/architecture/BACKEND_ARCHITECTURE.md` and `../docs/architecture/API_CONTRACT_STRATEGY.md`. A standalone checkout excludes those central files. This summary records the approved 2026-12-16 revision. The OpenAPI artifact and digest are pending publication under AQ-29. Verify the digest at adoption. Publish only with explicit owner authorization.

## Phase 04 approved database baseline · 2026-12-16

This repository now owns the Prisma 7.10.1 schema, migrations, lockfile and synthetic database tests. See the [checkout guide](docs/DATABASE.md) for setup, client generation and disposable verification. The owner approved the 38-model PKR development baseline under D-017. Phase 04 is COMPLETED. Preserve both ordered migrations. At Phase 04 closeout, Phase 05 inherited the dependency vulnerability audit and installation script review. D-003, D-013, D-015 and D-016 remain the approved architecture baseline.

## Phase 05 · 2026-12-17 · COMPLETED

The backend now has a port-free Fastify factory, a compiled Node listener, scoped Prisma transactions, Redis readiness and an opt-in BullMQ producer. See the [checkout workflow](docs/DEVELOPMENT.md) and [operational contract](docs/openapi.json). Start with npm ci --ignore-scripts, npm run db:generate and npm run check. The test:infra suite launches its own disposable infrastructure. No business endpoint or worker is enabled. Central review records are maintained separately in the workspace docs/backend and docs/phases/phase-05 directories.

The owner approved D-018 on 2026-12-17 for development. Preserve D-017, the pinned lockfile and disabled installation hooks. KI-011 is resolved for this revision. KI-012 remains open for dependency and image monitoring. Phase 06 was subsequently authorized. Authentication belongs to Phase 07.


## Phase 06 · COMPLETED

Follow [security configuration and verification](docs/SECURITY.md) before running the [development workflow](docs/DEVELOPMENT.md). Redis is now required for quota-protected traffic, including API identity and development Swagger. Browser origins and proxy networks default to empty. The Phase 06 profile contains no identity or tenant API.


**Phase 06 · COMPLETED** · [KI-013](docs/SECURITY.md) RESOLVED. The owner approved D-019–021 for development on 2026-12-18 and D-022 with conditions. KI-014 remains open for production.

Use node scripts/check-container.mjs NAME:TAG after generation and local image build. Run migrations from the host. The final runtime starts via Node. See [security review](docs/SECURITY.md).

## Phase 15 · Local development and disposable tests

D-048D adds [0005](prisma/migrations/202612230005_mobile_sync/migration.sql) and [restricted grants](prisma/access/sync.sql) only for new isolated databases. Never run against existing databases. The [sync routes](src/modules/sync/routes.ts) require a mobile principal and current source grants. Keep API-095 inactive. Restart invalidates process-scoped cursors. [OpenAPI](docs/openapi.json) now describes 108 operations on 87 paths. Maintain PGOPTIONS=-c timezone=UTC in local tests. No production approval.
