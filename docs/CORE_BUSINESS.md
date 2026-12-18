# Core Business APIs, Digital Khata & Accounting Engine (standalone checkout)

Phase 09 adds **47 opt-in core business and accounting operations** (`38` `API_INVENTORY.md` MVP + `9` supporting `P09-01`–`P09-09` = `21 GET` + `26` mutations) alongside the 3 operational GETs, 14 ordinary auth operations, and 18 tenancy operations (**82 operations total** across 64 unique paths when `AUTH_ENABLED=true`). Decisions `D-032`–`D-036` (including all three **Option A** choices: credit-expense supplier bills, open accounting dates, and Owner-only existing-tenant role backfill) were approved by the owner on **2026-12-18 for local development and isolated testing only**. No production deployment, statutory FBR/tax compliance, formal maker-checker approval, closed accounting periods, dedicated line-item purchase invoices, or inventory management are included.

## Prerequisites & verification

1. Follow [DEVELOPMENT.md](DEVELOPMENT.md), [AUTHENTICATION.md](AUTHENTICATION.md), and [TENANCY.md](TENANCY.md).
2. Run (with `PG_BIN` set to PostgreSQL 18 `bin/` and Docker running):
   - `npm run db:validate && npm run db:generate`
   - `npm run check` (typecheck, ESLint, Prettier, 109 fast Vitest scenarios, build)
   - `npm run test:core` (runs `tests/core-business` under strictly minimal `local-grants.sql` + `identity.sql` + `tenancy.sql` + `core-business.sql`, NOT `test-roles.sql`, plus 28 SQL checkpoints and logical restore)
   - `npm run test:tenancy`, `npm run test:auth`, `npm run test:infra`, `npm run test:server`
   - `node scripts/test-database.mjs --core --combined` (combined V8 coverage across 159 scenarios in 13 files)
3. Two-instance Linux container check:
   ```powershell
   docker build --pull -t kf09verify:local .
   node scripts/check-container.mjs kf09verify:local --auth --tenancy --core
   ```

## Manual isolated setup (after `TENANCY.md`)

As `kf_migrator`, after applying all 3 migrations (`0001`–`0003`), `scripts/local-grants.sql`, `prisma/access/identity.sql`, and `prisma/access/tenancy.sql`:

```powershell
& "$env:PG_BIN\psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 55432 -U kf_migrator -d khataflow -f prisma/access/core-business.sql
& "$env:PG_BIN\psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 55432 -U kf_migrator -d khataflow -f prisma/seed/reference.sql
# For databases upgraded from Phase 08 (Option A: Owner-only backfill, kf_migrator only):
& "$env:PG_BIN\psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 55432 -U kf_migrator -d khataflow -f prisma/seed/backfill-phase09-roles.sql
```

- `prisma/access/core-business.sql` grants **230 exact new column/action pairs** (`108 SELECT + 82 INSERT + 40 UPDATE`) across 14 tables + **2** RLS-scoped draft-only `DELETE` grants (`invoices`, `invoice_lines`). `UPDATE (id)` on `payments` exists strictly for `SELECT ... FOR UPDATE`; `immutable_history` rejects every actual `UPDATE` (`23514`).
- `prisma/seed/reference.sql` seeds **39** active `TENANT` + **16** `PLATFORM` = **55** permission rows (retaining `ledger.reverse` on repeated runs).
- `prisma/seed/backfill-phase09-roles.sql` is idempotent, enforces `current_user = 'kf_migrator'` (`42501` otherwise), uses zero `BYPASSRLS`, and grants the 29 new `TENANT` permissions **only** to existing `Business Owner` roles. Existing `Business Admin`, `Manager`, `Staff`, and custom roles are untouched. New businesses receive `39/34/19/8` via `POST /api/v1/tenants` (`API-013`).
- Legacy tenants created before Phase 09 can initialize the default Chart of Accounts (10 protected system + 5 starter expense accounts), 2 payment methods, 6 expense categories, and 1 `INVOICE` (`INV-`) series idempotently via `POST /api/v1/tenants/{tenantId}/accounting/initialize` (`P09-03`).

## Key API notes

- See [openapi.json](openapi.json) for all **82** endpoints, schemas, and headers (SHA-256 `78180C98617585C5962E7945C0DFAC577EF3B0DC0F2B267271C23133E1303915`).
- All monetary values use lossless base-10 strings (`PKR`, `DECIMAL(20,2)` money, `DECIMAL(18,4)` quantity, `DECIMAL(20,6)` unit price, `taxRate` up to `100.0000%` scale ≤ 4). Never send `total`/`lineTotal` or both `taxRate` and `tax`.
- All **22** `K`-class `POST` endpoints (`3` Phase 08 + `19` Phase 09) require `Idempotency-Key`. Recover lost responses via `GET /api/v1/tenants/{tenantId}/operations/{operation}/{key}` (`API-046`).
- All **36** exact `METHOD /path` web mutation entries (`10` inherited + `26` Phase 09) require exact `Origin === AUTH_WEB_ORIGIN`, `__Host-kf-state` cookie, and `X-CSRF-Token`. Omit `Content-Type: application/json` on empty-body `POST` routes (`/archive`, `/accounting/initialize`).
- Zero new npm packages were added (`package-lock.json` SHA-256 `583D92E57BF6E29C0C1E41CB5808A51AE392435AADD83B99314018EB3EB7F10D`, 418 entries).
- Closeout guards (2026-12-18, Phase 09 `COMPLETED` for dev & isolated testing): allocations require `bookDate >= max(payment, target)`; reversals require `bookDate >= max(original, latestExternalAllocOrUndo)`; `MANUAL` cash/bank and `TRANSFER` require `payments.record`; archived-party payments reject `amount > netPosition` even with inline allocations; dashboard `todayCollections`/`todayDisbursements` skip reversed payments only when `revDate <= today`.
- In the full workspace, central documentation and 17 rendered workflow SVGs live in `../docs/backend/core-business/` (excluded from a standalone checkout under `D-013`).
