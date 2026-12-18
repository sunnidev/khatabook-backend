# KhataFlow backend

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
