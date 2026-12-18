# KhataFlow backend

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

Follow [security configuration and verification](docs/SECURITY.md) before running the [development workflow](docs/DEVELOPMENT.md). Redis is now required for quota-protected traffic, including API identity and development Swagger. Browser origins and proxy networks default to empty. No authentication or tenant API is enabled. Keep Phase 07 on hold.


**Phase 06 · COMPLETED** · [KI-013](docs/SECURITY.md) RESOLVED. The owner approved D-019–021 for development on 2026-12-18 and D-022 with conditions. KI-014 remains open for production.

Use node scripts/check-container.mjs NAME:TAG after generation and local image build. Run migrations from the host. The final runtime starts via Node. See [security review](docs/SECURITY.md).
