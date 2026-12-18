# KhataFlow backend operations

## Enable local accounts

Follow [authentication setup](AUTHENTICATION.md) before creating a fresh volume if you need identity access. Keep the default setup below for operational endpoints alone. Add npm run test:auth, node scripts/test-database.mjs --auth --combined and node scripts/benchmark-argon.mjs for live HTTP, integrated coverage and host hash measurements. Use node scripts/check-container.mjs NAME:TAG --auth to verify the extra Compose profile.

Use Node 24 LTS (24.24.0 verified), npm 11.21.3, PostgreSQL 18 tools and Docker with Linux containers. Work inside the backend checkout. Use npm.cmd in PowerShell if script execution policy blocks npm.ps1. The API and CLI read process variables separately.

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run db:validate
npm.cmd run db:generate
npm.cmd run check
$env:PG_BIN = 'C:\Program Files\PostgreSQL\18\bin'
npm.cmd run test:infra
npm.cmd run test:server
```

The infrastructure suite creates its own loopback databases and Redis container. It also executes the Phase 04 regression and restore checks. It needs no regular credentials. The server smoke suite needs a built application. Use npm run db:test for PostgreSQL alone.

## First local startup with Compose

For an empty development workspace create four independent, randomly generated hex secrets. Keep them in a private local secret store for that volume's lifetime. Supply POSTGRES_PASSWORD, MIGRATION_PASSWORD, APPLICATION_PASSWORD and REDIS_PASSWORD through the shell. Use URL-safe values. Never use production credentials. Avoid printing resolved Compose configuration.

```powershell
docker compose --profile api config --quiet
docker compose up -d --wait postgres redis
$env:DATABASE_URL = "postgresql://kf_migrator:$($env:MIGRATION_PASSWORD)@127.0.0.1:55432/khataflow"
npm.cmd run db:migrate:deploy
Remove-Item Env:DATABASE_URL
$env:PGPASSWORD = $env:MIGRATION_PASSWORD
& "$env:PG_BIN\psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 55432 -U kf_migrator -d khataflow -f scripts/local-grants.sql
Remove-Item Env:PGPASSWORD
```

Stop at any failure. These commands are for your own new local Compose database. The role initializer runs on first volume creation. Migration deployment is always explicit. Keep existing volumes and credentials together. Use a fresh application shell with only the two runtime secrets. For native development set the following, or put just the equivalent application configuration in a private .env file.

```powershell
$env:DATABASE_URL = "postgresql://kf_application:$($env:APPLICATION_PASSWORD)@127.0.0.1:55432/khataflow"
$env:REDIS_URL = "redis://:$($env:REDIS_PASSWORD)@127.0.0.1:56379"
npm.cmd run dev
```

Open http://127.0.0.1:3000/health/ready and /docs/ in development. For a compiled listener run npm run build then set NODE_ENV to production and run npm start with runtime variables already present. Alternatively, from the Compose shell use docker compose --profile api up -d --build --wait with the four local values. The API binds to loopback port 53000 on the host. Stop that stack with docker compose --profile api down, retaining the named volumes.

## Boundaries for a standalone checkout

With authentication disabled only GET /health/live, /health/ready and /api/v1 are registered. Both infrastructure probes are required for readiness. Expected results are 200 with status live or ready, and 503 Problem Details for dependency failure. Use the [actual OpenAPI](openapi.json) and [database guide](DATABASE.md). npm run openapi updates the snapshot. The development UI is under /docs/. Production disables it.

src/app.ts builds Fastify without listening. src/server.ts starts the listener. The database plugin owns Prisma and pg. Supply a restricted kf_application account with forced row security, no owner membership, DDL, verifier or truncate access. Only a trusted, verified tenant may enter withTenant. It uses serializable transactions and transaction-local scope. Do not expose raw clients, use migration credentials or trust tenant headers. Future identity, grants and account mapping require separate approval.

Backend npm lifecycle hooks remain disabled. The Prisma 7.10.1 configuration dependency uses a scoped Effect 3.22.6 override for GHSA-7589-6fvf-x4pw. Run npm audit --include=dev and npm audit --omit=dev after changes and repeat generation, deployment and regression checks. Never run forced dependency fixes. The full workspace retains central security decisions in docs/backend/ outside this repository.

## Approved development revision · 2026-12-17

D-018 accepts the Fastify foundation. D-017 still governs the PKR database. The approved package-lock.json SHA-256 is `0A532FE821AE59B973E8637D22ACF3B071B5DD03187456830E74A047E0F00DC9`. Recheck the latest compatible stable releases before future installations. Keep installation hooks disabled and retain the scoped Effect override until an upstream resolution passes a clean install, both audit views and the database and application regressions.

KI-012 also tracks the deprecated transitive abort controller, Prisma Studio tooling, lifecycle scripts and container supply chain. Dockerfile validation does not establish image safety. Production roles, proxy trust and recovery targets require separate evidence. Forced shutdown expiry passed in a local child process.


## Phase 06 workflow

Run npm.cmd run openapi before the integration comparison, npm.cmd run test:security for the boundary checks and npm.cmd run check for the full fast gate. npm.cmd run test:server now requires Docker and creates an isolated Redis because the version endpoint and development Swagger are quota-protected. Use a healthy Redis for manual testing. An early 503 during connection startup can clear on subsequent readiness checks. Wait for /health/ready before admitting traffic.

The reviewed backend lock SHA-256 is BD66C1B5EE13AE1DE08E8816EAC955609412D2FB24F23667E7E96F754C5BF462. Keep installation scripts disabled. Both npm audits returned zero findings. The container supply chain has an independent gate. See [security configuration](SECURITY.md).


**Phase 06 · COMPLETED** · [KI-013](SECURITY.md) RESOLVED. The owner approved D-019–021 for development on 2026-12-18 and D-022 with conditions. KI-014 remains open for production.

Run node scripts/check-container.mjs NAME:TAG from backend after db:generate against an explicitly built local tag. The check creates and removes only a unique disposable Compose project, uses host Prisma for migration and stops and restores its own PostgreSQL and Redis. Keep the scanner separate from timing-sensitive tests. The API image runs Node without package managers.

The development baseline covers 77 fast and nine isolated live cases. Recheck [KI-014](SECURITY.md) before authentication or dependency changes. Rebuild and retest each release candidate.

## Phase 08 workflow · multi-tenancy, memberships and RBAC

Follow [TENANCY.md](TENANCY.md) after [AUTHENTICATION.md](AUTHENTICATION.md) to apply `prisma/access/tenancy.sql` and `prisma/seed/reference.sql`. Add `npm.cmd run test:tenancy` (runs under strictly minimal `local-grants.sql` + `identity.sql` + `tenancy.sql`, NOT `test-roles.sql`), `node scripts/test-database.mjs --tenancy --combined`, and `node scripts/check-container.mjs NAME:TAG --auth --tenancy` to your verification loop. `AUTH_ENABLED=true` exposes **35** operations (3 operational + 14 auth + 18 tenancy).
