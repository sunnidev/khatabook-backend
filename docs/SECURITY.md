# KhataFlow backend security · development review

## Phase 07 · Development boundary

Read [authentication controls](AUTHENTICATION.md). D-023 permits the kf_identity role only for isolated tests and development. Each transaction checks the reviewed privileges, clean scope and role flags. Ensure separate credentials. Never pass tokens to queues or logs. Browser mutations require exact Origin and signed state. Native bearer transport uses its own audience. Replayed refresh proofs invalidate the family. All protected actions recheck the session. No business authority follows from login.

KI-014 remains OPEN. The new sha256:ff7d187b59f666ec4276241e8fa5544c57d7c675a4efc5529d9e83d09d0ec63b image passed both-instance auth and outage checks. Offline Grype found 211 Debian matches, 114 distinct IDs, four Critical and 34 High, zero listed fixes. The native binding and bounded inputs were reviewed for development. Repeat before deployment or any dependency or surface change.

Run the [checkout setup](DEVELOPMENT.md) and inspect [openapi.json](openapi.json). Supply runtime credentials via process settings. Keep admin, migration and worker identities out of the API. Never commit .env or log connection strings. Business data and financial commands remain unavailable.

## Runtime behavior

- GET /health/live checks the process. GET /health/ready requires the restricted database and Redis and returns 503 on failed probes. Both GETs bypass rate limits. Allow cold starts to establish real readiness.
- GET /api/v1, unknown routes, valid OPTIONS, other handlers and development docs have independent fixed windows. One shared Redis client runs atomic counters by environment, group and hashed IPv4 or IPv6 /64. Default 120 requests per minute per group, unknown paths at most 30. Expect 429 with Retry-After seconds on actual excess. Failed counting returns 503 within the configured probe budget. A timeout can consume a count. Never flush shared Redis.
- Swagger /docs/ and /docs/json require healthy counters. Production disables registration. Unknown routes can also produce 429 or 503. Helmet uses strict JSON CSP, nosniff and DENY framing. Only UI HTML permits same-origin scripts and inline styles.
- No cross-origin credentials. Origin-free clients are allowed. Unlisted origins receive 403. Valid OPTIONS for GET accepts content-type and x-correlation-id and returns empty 204. Authentication and CSRF defenses are required before adding cookie routes.
- Read client identity only from Fastify's trusted resolution. Keep trust disabled without a verified ingress. Strip supplied forwarding headers at ingress, restrict direct access and qualify HTTPS before HSTS.

## Settings added to .env.example

| Variable | Default | Accepted input and purpose |
| --- | --- | --- |
| CORS_ALLOWED_ORIGINS | empty | Comma-separated HTTP(S) origins. Production requires HTTPS. Empty denies browser cross-origin access |
| TRUSTED_PROXY_CIDRS | empty | Comma-separated literal IPs or IPv4 /1–32, IPv6 /1–128. Empty disables forwarding trust |
| SECURITY_HSTS_ENABLED | false | Literal true or false. Emit one-year HSTS only for resolved HTTPS |
| RATE_LIMIT_NAMESPACE | khataflow | 1–32 lowercase ASCII letters, digits, underscore or hyphen starting with a letter. Give each deployment a unique name |
| RATE_LIMIT_MAX | 120 | 1–100000 requests per client per group per window. Unknown routes cap at 30 |
| RATE_LIMIT_WINDOW_MS | 60000 | 1000–3600000 ms from first hit |
| REQUEST_BODY_LIMIT_BYTES | 65536 | 1024–1048576 bytes parsed by Fastify |
| REQUEST_TIMEOUT_MS | 15000 | 1000–120000 ms to receive complete HTTP request, also header deadline |
| CONNECTION_TIMEOUT_MS | 10000 | 500–120000 ms of socket inactivity |
| KEEP_ALIVE_TIMEOUT_MS | 5000 | 500–60000 ms configured idle reuse period |
| PROBE_TIMEOUT_MS | 1000 | Inherited 1–10000 ms dependency probe, Redis command and protected request quota wait |

Reject invalid configuration before listening. Comma lists allow 32 entries and 4096 characters. Use literal true or false. Durations are integer milliseconds. For local testing use CORS_ALLOWED_ORIGINS=http://localhost:3001 only outside production. The Compose API uses production mode, supports the CORS and rate settings and accepts KHATAFLOW_API_IMAGE for an isolated local build tag.

## Adding a route after authorization

Keep the root security plugin, choose a single fixed limiter group, enforce explicit permissions and register strict Zod schemas in the appropriate child. Use server-owned filters and projected responses. Header parser cap 16 KiB, target 2048 bytes, up to 20 query pairs. The three operational GETs accept no query fields. Early 408 or 431 can precede application hooks. Keep file-specific limits separate.

Application failures return application/problem+json, code, requestId and generic details. Never log raw headers, URLs, bodies, errors, secrets or personal data. Only nonsecret references belong in x-correlation-id. Treat all IDs supplied by the client as untrusted. Use the restricted transaction callback only after verified membership and authorization. Preserve [database isolation](DATABASE.md) and never retry arbitrary writes.

## Verification and release limits

Run npm run openapi, npm run check, npm run test:security and npm run test:coverage. With Docker and PostgreSQL tools run npm run test:server and npm run test:infra. Use separate disposable Compose services to stop Redis and PostgreSQL in turn. Verify liveness, readiness and recovery. Run both npm audit views and review the scoped Effect override on changes. Keep lifecycle hooks disabled. The current controls require owner review. Production needs actual proxy, TLS, role, secret, monitoring, load, recovery and image evidence.


## Image review · KI-013

## Current assessment · 2026-12-18

**Phase 06 · COMPLETED · KI-013 RESOLVED.** Both corrected Compose runs passed. Grype found 211 remaining package matches, including four critical and 34 high, with no fix listed. No material path was identified on the three local operations. The owner approved D-019–021 for development on 2026-12-18 and D-022 with conditions. KI-014 remains open for production. Phase 07 was later authorized. The central Phase 06 report and docs/backend/security/CONTAINER_FINDINGS.md are maintained separately. Final image sha256:c645c58547469127f562606b8c5cea11fc3e4fdb1d4b43895f347aae7162ff93. Two isolated instances passed dependency failure and restart checks. KI-012 remains open.

## Historical incident · superseded assessment

**KI-013 · BLOCKED · 2026-12-17.** The tested Node 24.24.0 Debian 12 runtime (image manifest list sha256:f0319e70835ce7f7b580add2f5a10504627d243824c82e068045a8d1d8d68f20) predates the Dockerfile security correction. Docker Scout 1.28.0 indexed 528 packages and reported 107 findings in 21 packages. The summary included two high and one low finding for zlib. These are image findings, separate from npm audit. Individual Scout IDs, complete severity distribution and reachability remain unverified.

| Debian source and runtime binary | Installed | Vendor evidence | Required minimum |
| --- | --- | --- | --- |
| zlib → zlib1g | 1:1.2.13.dfsg-1 | [CVE-2026-85091](https://security-tracker.debian.org/tracker/CVE-2026-85091) and [CVE-2026-27171](https://security-tracker.debian.org/tracker/CVE-2026-27171) | 1:1.2.13.dfsg-1+deb12u1 |
| libzstd → libzstd1 | 1.5.4+dfsg2-5 | [CVE-2026-124851](https://security-tracker.debian.org/tracker/source-package/libzstd) | 1.5.4+dfsg2-5+deb12u1 |

Both libraries ship through node:24-bookworm-slim in the shared base layer. The Debian tracker did not assign urgency to these three matches. Do not infer an individual Scout severity from package totals. No HTTP exploitability was established. The Dockerfile now installs both explicitly and checks the minimum revisions with dpkg. A rebuild, fresh isolated Compose exercise and approved offline image rescan are mandatory before acceptance. Backend and security own remediation during Phase 06. Operations must separately qualify the release artifact and monitor new findings through Phases 17–18.

Keep KI-012 open. Production remains unauthorized.

## Release restriction · KI-014

Reassess before introducing authentication endpoints, expanding user-controlled processing, adding password hashing, file uploads or PDF generation, or changing native libraries, Node.js, Prisma, OS packages or the base image. Reassess when vendor fixes appear and during production preparation. For every release candidate, build afresh, record the exact digest and dependency provenance, scan it against current advisories and verify runtime behavior and isolation on that same artifact. Apply relevant fixes, reassess exposure and obtain explicit production security disposition before deployment. The prior test tags, scan archives and temporary advisory cache were removed. Historical evidence cannot qualify another image. Backend and security own reassessment. Operations must verify the deployable artifact. See the central docs/backend/security/CONTAINER_FINDINGS.md for package and advisory detail.
