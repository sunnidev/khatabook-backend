# Multi-tenancy, memberships and RBAC for a standalone backend checkout

Phase 08 adds **18 opt-in tenancy, membership, RBAC, invitation and audit operations** alongside the 3 operational GETs and 14 ordinary authentication operations (**35 operations total** when `AUTH_ENABLED=true`). Decisions `D-028`–`D-031` (including Optional Schema Decisions A and B) were approved by the owner on **2026-12-18 for local development and isolated testing only**. No production deployment approval, external mail delivery, ownership transfer, or privileged operator login (`API-006`) is included.

## Prerequisites & verification

1. Follow [DEVELOPMENT.md](DEVELOPMENT.md) and [AUTHENTICATION.md](AUTHENTICATION.md).
2. Run:
   - `npm run db:validate && npm run db:generate`
   - `npm run check` (typecheck, ESLint, Prettier, fast unit/integration/security tests, build)
   - `npm run test:tenancy` (requires `PG_BIN` and Docker; runs against a disposable PostgreSQL 18 cluster with **strict** `local-grants.sql` + `identity.sql` + `tenancy.sql` grants, NOT `test-roles.sql`)
   - `npm run test:auth` and `npm run test:infra` and `npm run test:server`
3. For a two-instance Linux container check:
   ```powershell
   docker build --pull -t kf08verify:local .
   node scripts/check-container.mjs kf08verify:local --auth --tenancy
   ```

## Manual isolated setup (after `AUTHENTICATION.md` steps 1–2)

In the same isolated provisioning shell (as `kf_migrator` after deploying all 3 migrations, `scripts/local-grants.sql`, and `prisma/access/identity.sql`):

```powershell
& "$env:PG_BIN\psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 55432 -U kf_migrator -d khataflow -f prisma/access/tenancy.sql
& "$env:PG_BIN\psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 55432 -U kf_migrator -d khataflow -f prisma/seed/reference.sql
Remove-Item Env:PGPASSWORD
```

- `prisma/access/tenancy.sql` grants **108 exact column/action pairs** (105 base + 3 for `invitations.invited_by_id` `SELECT`/`INSERT`/`UPDATE`) + **2 RLS-scoped `DELETE` grants** (`tenant_grants`, `role_assignments`) + **4 `EXECUTE` grants** to `kf_application` (`REVOKE ALL FROM PUBLIC`). No new database role or password is needed.
- `prisma/seed/reference.sql` seeds the **10 active Phase 08 `TENANT` permissions**, **16 `PLATFORM` permissions**, and `Super Admin` platform role.
- Optional environment variable (see `.env.example`): `TENANT_INVITE_SECONDS=604800` (7 days default, inclusive bounds `300`–`2592000`).
- Your loopback synthetic mail receiver (`127.0.0.1:8025`) will now receive `purpose: "INVITE"` in addition to `"VERIFY"` and `"RESET"`. Never log or forward `proof` values.

## Key API notes

- See [openapi.json](openapi.json) for all 35 endpoints, schemas, and headers.
- `POST /api/v1/tenants`, `POST /api/v1/tenants/{tenantId}/invitations`, and `POST /api/v1/tenants/{tenantId}/roles` require an `Idempotency-Key` header (8–128 printable ASCII chars).
- Tenant selection is stateless via the `{tenantId}` path parameter; JWTs carry no tenant or role claims and there is no Redis permission cache.
- Web mutations require exact `Origin === AUTH_WEB_ORIGIN`, `__Host-kf-state` cookie, and `X-CSRF-Token`. Native clients send `X-KF-Client: mobile` and `Authorization: Bearer <token>` with no cookies or `Origin`.
- In the full workspace, central tenancy documentation lives in `../docs/backend/tenancy/` (excluded from a standalone checkout under `D-013`).
