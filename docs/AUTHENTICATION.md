# Authentication for a standalone backend checkout

Phase 07 provides opt-in ordinary account authentication for isolated development (**COMPLETED · owner-approved 2026-12-18 for local development and isolated testing only**). The owner retained `D-023` (53 exact column/action pairs on `kf_identity`) for development and disposable tests only, and approved 15 named development-only defaults: 15–256 NFC code-point password length, Argon2id 32768 KiB / 3 iterations / 1 lane / 2 concurrent operations, 5-minute access token lifetime, 7-day refresh idle lifetime, 30-day absolute refresh lifetime, 24-hour verification lifetime, 15-minute reset lifetime, 5-minute recent authentication requirement, single-use refresh rotation, family revocation on confirmed reuse, separate web/mobile profiles and local synthetic email delivery. Other policies (including rate-limit budgets and pre-counting successful logins vs `NFR-SEC-003`, `API-001` natural-key registration idempotency, cookie/CSRF details and local key-file custody) remain proposed defaults pending separate confirmation. No tenant permissions, platform login, outbound provider, unrestricted database privileges or production clearance.

## First verification

Use [prerequisites](DEVELOPMENT.md), npm ci --ignore-scripts, npm run db:generate and npm run check. With PG_BIN and Docker available, npm run test:auth provisions synthetic identities, independent restricted roles, a private Redis instance, disposable keys and an in-memory mailbox. No existing database is needed. Run npm run test:infra separately. Run npm run openapi and compare [the exported contract](openapi.json). The export uses temporary keys without connecting to a real database.

For a full Linux check, build a new local tag with docker build --pull -t NAME:TAG . and run node scripts/check-container.mjs NAME:TAG --auth. This creates its own Compose project and loopback catcher and exercises two instances. Do not reuse owner data. Only the harness's own resources are torn down.

## Manual isolated setup

1. Pick a new Compose project name and unused loopback ports. Follow [first local setup](DEVELOPMENT.md) with a fifth independent random hex secret IDENTITY_PASSWORD set **before first PostgreSQL initialization**. The initializer runs once. Never reinitialize a populated volume. Deploy the existing migrations and apply local-grants.sql as documented.
2. In that same isolated provisioning shell, with PGPASSWORD set to the migration secret, apply the [approved columns](../prisma/access/identity.sql) once. Use the selected host port. Clear privileged settings and switch to a separate application shell.

```powershell
& "$env:PG_BIN\psql.exe" -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 55432 -U kf_migrator -d khataflow -f prisma/access/identity.sql
Remove-Item Env:PGPASSWORD
```

3. Create an empty directory outside the checkout and workspace readable only by the developer. Set its ACL before use on Windows. Run node scripts/provision-auth-keys.mjs ABSOLUTE_PRIVATE_DIRECTORY once. It refuses an existing keys.json. Point AUTH_KEYS_PATH to this file. Keep it across restarts. In containers mount it read-only for UID 1000. Never print it.
4. Use [.env.example](../.env.example) as a field reference without replacing a private environment file. In addition to ordinary DATABASE_URL and REDIS_URL supply IDENTITY_DATABASE_URL using the kf_identity login, AUTH_ENABLED=true, canonical HTTPS AUTH_ISSUER and AUTH_WEB_ORIGIN, exactly the trusted browser origin in CORS_ALLOWED_ORIGINS and distinct AUTH_WEB_AUDIENCE, AUTH_MOBILE_AUDIENCE and AUTH_PLATFORM_AUDIENCE. See [bounds](../src/config/auth.ts). No migrator or bootstrap secrets in the API process.
5. Run a trusted ephemeral receiver in the same network namespace on 127.0.0.1 port AUTH_LOCAL_MAIL_PORT (8025 by default). Accept POST /messages JSON with email, purpose VERIFY or RESET and proof. Keep it in memory only, never log or forward. The [verification harness](../scripts/check-container.mjs) demonstrates this in a disposable container. A regular image ships no receiver. Delivery failures log a generic warning. Request a replacement after cooldown.
6. Use npm run dev or npm run build then npm start. Check /health/ready before use. For an isolated Compose API add -f compose.yaml -f compose.auth.yaml with the same project and mounted keys. Local development Swagger is at /docs/ and disabled under NODE_ENV=production.

## Client sequence

All POSTs are strict JSON. Under /api/v1/auth use registrations with email and password, verifications with proof, then sessions with email and password. Use resend-verification or recovery with email and resets with proof and password. Acknowledgment does not establish account existence. New passwords use 15–256 NFC code points and bounded Argon2id (32768 KiB, three passes, one lane, two active operations per process). The small local denylist is incomplete.

- Browser clients use a same-origin HTTPS ingress. GET /api/v1/auth/csrf with trusted Origin or same-origin fetch metadata. Send the returned X-CSRF-Token value and exact Origin with every mutation, including login. Use the new csrfToken after login or refresh. Secure HttpOnly host-only Lax access and state cookies use /. Refresh uses /api/v1/auth. Never use browser storage for tokens.
- Native clients send X-KF-Client with value mobile, without cookies, Origin or browser fetch metadata. Keep accessToken in memory, send as Authorization Bearer. SecureStore holds only refreshToken. Profile mixing is denied. Future clients must clear local state on revocation.
- Read GET /api/v1/me and /api/v1/me/sessions with access. DELETE /api/v1/me/sessions/{id} revokes an owned session. POST refresh or logout with {} for web or refreshToken for mobile, without bearer. POST logout-all with {} within five minutes of login. POST change-password with currentPassword and newPassword. Reset or change ends all ordinary sessions.
- Access lasts 300 seconds with three seconds skew. Idle expiry is seven days capped at 30 days absolute. Verification lasts 24 hours and reset 15 minutes. Serialize refresh across callers. Reuse revokes the family. Never retry an uncertain rotation. Clear credentials and sign in again. Honor Retry-After on 429. Dependency failure returns 503.

## Operations and trust

The identity pool checks exact column privileges each transaction. Its role can read credentials across global identities. Keep it private and distinct from kf_application. Identity never conveys tenant access. Do not include proof data in queues, URLs, audit or logs. See [security](SECURITY.md).

The JSON bundle contains active, privateKey (Ed25519 PKCS8), keys (kid and public SPKI pem) and an independent binding secret. For planned rotation distribute both public keys, restart all verifiers, change the active pair, restart and retire the old kid after access lifetime plus skew. Preserve binding across routine rotation. On compromise stop issuance, withdraw the key everywhere, revoke affected sessions and rotate compromised binding material before re-enabling. No hot reload or automated production custody.
