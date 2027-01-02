# Embedded Hosting

## TLDR
**Key Points:**
- Four generic platform features let an external shell app embed the backoffice on the same origin under `/app/*` and drive a guided tour: one-time staff login tokens, hard tenant purge, an embedded layout mode, and a configurable base path.
- All four are off by default and additive. Demo-specific code stays outside this repository.

**Scope:**
- Phase 1: one-time staff login tokens (`OM_LOGIN_TOKENS_ENABLED`)
- Phase 2: hard tenant purge (CLI, plus an API behind `OM_TENANT_PURGE_API_ENABLED`)
- Phase 3: embedded layout mode in `AppShell` (per browser session)
- Phase 4: configurable base path (`OM_BASE_PATH`)

**Concerns:**
- The hard purge is deliberately not GDPR-evidence-grade. The enterprise privacy module keeps its own purge.
- Base-path coverage spans the central call sites. Some leaf call sites remain and are listed under Follow-ups.

## Overview
A public demo runs as a shell app (Cloudflare) that owns the origin root. It creates one throwaway tenant per visitor, signs the visitor in without a password, shows the backoffice in an iframe under `/app/*`, and runs a guided tour. When the visit ends, it deletes the tenant. Each capability is useful outside the demo as well: SSO-style handoff, white-label hosting, reverse-proxy deployments, and test-tenant cleanup.

> **Market Reference**: Shopify embedded apps (session token exchange, embedded chrome-less admin) and Medusa admin `basePath`. Adopted: a short-lived single-use token exchanged for a normal session, and a build-time path prefix. Rejected: long-lived signed URLs, because they can be replayed.

## Problem Statement
- No way exists to hand a staff session to a browser server-to-server. The only option is password login.
- Tenant removal is soft (`deleted_at`) or a GDPR erasure. Neither reclaims every row of a throwaway tenant.
- The backoffice always renders its global chrome (sidebar, user menu, footer), which duplicates the host UI.
- The app assumes it is served at the origin root.

## Proposed Solution

### Phase 1 — One-time staff login tokens
- `POST /api/auth/login-tokens` issues a 64-hex token. Only its HMAC-SHA256 hash is stored in `login_tokens`. Requires `auth.login_tokens.issue`, plus an API-key caller or a super administrator. A non-super-admin API key must hold the feature by name; wildcard grants (`auth.*`, `*`) do not satisfy it. The caller must also be allowed to manage the target user: a key cannot issue a token for a user with rights it does not hold.
- `GET|POST /api/auth/login-tokens/exchange` consumes the token atomically with a conditional `UPDATE … WHERE used_at IS NULL AND expires_at > now`. It creates a normal staff session, sets `auth_token` and `session_token`, optionally sets `om_embedded`, and redirects (303) to a sanitized same-origin path.

### Phase 2 — Hard tenant purge
- `runTenantHardPurge` (`directory/lib/tenantHardPurge.ts`) discovers every base table with a `tenant_id` column from the live catalog and consults registered module `privacy.tenantPurge` metadata (`@open-mercato/shared/modules/privacy`): `global` and `retained_evidence` tables are skipped, and `parent_links` / `nullable_tenant_fallback` child tables (such as `message_recipients`, `message_objects`, and `message_access_tokens`) plus blocking FK children (up to depth 4, always anchored on the tenant) are deleted before their parents. Dry-run reads counts without taking advisory or `FOR UPDATE` row locks; real purges run in one transaction under the tenant lifecycle lock, privacy purge interlock (`409` on active purge), last-tenant lock, and `SELECT … FOR UPDATE`. Every value is a bound parameter. Identifiers are validated against `^[a-z_][a-z0-9_]*$`.
- After the commit it invalidates the RBAC tenant cache, clears the tenant's cache, purges search entries per indexed entity, writes a best-effort durable `action_logs` entry on API purges, and emits `directory.tenant.purged`.
- CLI: `mercato directory purge-tenant --tenant-id <uuid> [--dry-run] [--confirm <uuid>] [--json]`.
- API: `POST /api/directory/tenants/purge`. Requires the env flag, `directory.tenants.purge` (explicit by name for API keys), super administrator, and fail-closed IP/actor rate limiting (`429`/`503`). Dry run is the default.

### Phase 3 — Embedded layout mode
- `AppShell` gets an optional `embedded` prop. It hides the desktop sidebar, section sidebar, collapse toggle, mobile menu and drawer, header user slot and footer. It keeps breadcrumbs, topbar actions, main content and every injection spot, including `backend:layout:footer`, where the guided-tour runtime mounts.
- The backend layout reads the `om_embedded` cookie. The proxy sets the cookie on `?embed=1`, clears it on `?embed=0`, and rewrites the forwarded cookie header so the current render already reflects the change. A login token with `embedded: true` sets the same cookie.

### Phase 4 — Configurable base path
- `@open-mercato/shared/lib/url/basePath` provides `normalizeBasePath`, `getBasePath`, `withBasePath` (idempotent) and `stripBasePath`.
- `next.config.ts` (app and template) maps `OM_BASE_PATH` to Next `basePath` and inlines `NEXT_PUBLIC_OM_BASE_PATH`.
- Central call sites routed through the helper:
  - `apiFetch`/`apiCall`, which also covers the patched global `fetch`
  - the session-refresh redirect
  - both SSE bridges
  - the `buildSafeRedirectResponse` Location (login, logout, refresh, exchange)
  - the login form post
  - the auth rate-limit cookie path
  - the login-token `exchangePath`
  - the MFA pending-path check
  - guided-tours route matching and default navigation

### Design Decisions
| Decision | Rationale |
|----------|-----------|
| Issuance requires an API key or a super administrator, not just the feature | `admin` holds `auth.*`, which matches the new feature through the wildcard. Without the extra check, any tenant admin could mint sessions for colleagues through an interactive session. |
| API keys need the feature granted by name, not through a wildcard | A tenant API key with the `admin` role (`auth.*`) would otherwise be able to mint a session for any colleague. Minting sign-in links is rare and dangerous enough to require a deliberate grant. |
| Super-admin targets are refused at issuance and at exchange | A leaked token must never become a platform-wide session. |
| Non-super-admin callers stay within their own tenant and organization scope (`assertActorCanAccessUserTarget`) | Cross-tenant issuance is reserved for super administrators. |
| Default TTL 60 s, ceiling 600 s (env-capped) | Short enough that a token in an iframe URL or log line is useless soon after. |
| The exchange accepts GET and POST | GET works for iframe `src`. POST keeps the token out of URLs and access logs. |
| Every exchange failure gives a 303 to `/login` | No oracle for token validity. |
| `sessionTtlSeconds` bounds both `sessions.expires_at` and the JWT `exp` | The demo session dies with the visit, with no reliance on cookie expiry alone. |
| Embedded mode is a presentation-only, session-scoped httpOnly cookie | It must never be a user preference (requirement) and must not affect authorization. |
| The OSS purge discovers tables from the live catalog instead of reusing the enterprise privacy purge | The enterprise purge is commercial and evidence-preserving. Throwaway tenants need everything removed, including tables added by third-party modules. |
| The purge refuses the last tenant; the API also refuses the caller's own tenant | Prevents locking the operator out. |
| Cookie paths stay `/` | A root-path cookie also covers `/app`, so session cookies need no change. Only the rate-limit cookie with a narrow path is prefixed. |
| `withBasePath` is idempotent and skips absolute URLs | Call sites that already carry the prefix, or that came from `res.url`, stay correct. |

### Alternatives Considered
| Alternative | Why Rejected |
|-------------|-------------|
| Signed JWT in the URL as a login link | Not single-use; replay window equals JWT lifetime. |
| Embedded flag stored on the user | Explicitly out of scope; the same user also signs in normally. |
| Calling the enterprise `tenantPurgeService` | Not available in OSS, and it keeps retained-evidence rows. |
| Runtime (non-build) base path | Next `basePath` is build-time; client bundles need the value inlined. |

## User Stories / Use Cases
- **The demo shell** wants to **sign a visitor into a fresh tenant without a password** so that **the tour starts immediately**.
- **The demo shell** wants to **show only page content in its iframe** so that **its own chrome is not duplicated**.
- **An operator** wants to **remove every row of an expired demo tenant** so that **the database does not grow without bound**.
- **An operator** wants to **serve the backoffice under `/app`** so that **another app can own the origin root**.

## Architecture

```
Shell server ──POST /app/api/auth/login-tokens (API key)──▶ OM  ─▶ login_tokens (hash only)
     │                                     ◀── { token, exchangePath } ──┘
     ▼
Browser iframe ──GET/POST /app/api/auth/login-tokens/exchange──▶ OM
     ◀── 303 /app/backend + auth_token, session_token, om_embedded ──┘
     ▼
/app/backend ── proxy (om_embedded) ─▶ backend layout ─▶ AppShell embedded ─▶ guided-tour runtime
Shell server ──mercato directory purge-tenant / POST /app/api/directory/tenants/purge──▶ one transaction
```

### Commands & Events
- **Event**: `auth.login_token.issued` (no token in payload)
- **Event**: `auth.login_token.exchanged`
- **Event**: `directory.tenant.purged`
- Login also emits the existing `auth.login.success`.

## Data Models
### LoginToken (`login_tokens`)
- `id` uuid PK
- `user_id` uuid FK → `users`
- `tenant_id` uuid
- `organization_id` uuid null
- `token` text unique (HMAC-SHA256 hash)
- `expires_at` timestamptz
- `used_at` timestamptz null
- `session_expires_at` timestamptz null
- `embedded` boolean default false
- `redirect_path` text null
- `issued_by` text null (`api_key:<id>` or `user:<id>`)
- `created_at` timestamptz
- Indexes: `login_tokens_expires_at_idx`, `login_tokens_tenant_id_idx`, `login_tokens_user_id_idx`
- Lifecycle: stale used/expired rows are pruned in bounded batches by the daily `auth:retention-prune` worker (`OM_AUTH_LOGIN_TOKENS_RETENTION_DAYS`, default `1` day, `0` opts out). The table is classified `identity` in the RLS inventory, belongs to the `auth.users` privacy data class, and is excluded from data exit.
- Append-only token row, so no `updated_at` and no optimistic locking (exempt per `core` → Database Entities).

## API Contracts
### Issue login token
- `POST /api/auth/login-tokens` — `requireFeatures: ['auth.login_tokens.issue']`
- Body (strict): `{ userId: uuid, tenantId?: uuid, ttlSeconds?: 1..3600 (capped), sessionTtlSeconds?: 1..86400 (capped 8h), embedded?: boolean, redirect?: string ≤ 2048 }`
- 201 `{ ok, token, expiresAt, sessionExpiresAt, exchangePath }` with `Cache-Control: no-store`
- 403 caller not allowed, super-admin target, or a target user with rights the caller does not hold
- 404 flag off, user or tenant not found, cross-tenant, or unconfirmed user
- 422 invalid body or redirect
- 429 rate limited

### Exchange login token
- `GET /api/auth/login-tokens/exchange?token=…[&redirect=…]` and `POST` (form `token`, `redirect`, `confirmSwitch`)
- 303 to the redirect with session cookies, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`
- 303 to `/login/switch-account#token=…&confirm=1` without consuming the token when the browser already holds a session for a different user; only a same-origin `POST` with `confirmSwitch=1` (sent by that page) replaces it
- 303 to `/login/switch-account#token=…` for a cross-site `POST`: `SameSite=Lax` session cookies are not sent on it, so the page re-posts the token from the app origin where the session check can run (needs JavaScript; a manual Continue button is the fallback)
- 303 to `/login` on any failure, including an issuer that may no longer manage the target user when the token is exchanged
- 404 when the flag is off

### Purge tenant
- `POST /api/directory/tenants/purge` — `requireFeatures: ['directory.tenants.purge']`, super administrator only; API keys must hold `directory.tenants.purge` explicitly by name (wildcards do not count); fail-closed rate limit (`TENANT_PURGE`)
- Body (strict): `{ tenantId: uuid, dryRun?: boolean = true, confirm?: uuid }`
- 200 `{ tenantId, dryRun, tables: [{ table, strategy, rows }], totalRows, externalCleanup }`
- 403 not a super administrator or API key lacks explicit grant
- 404 flag off or tenant not found
- 409 own tenant, last tenant, active privacy purge interlock, or blocked by foreign keys
- 422 validation or confirmation failure
- 429 rate limited
- 503 rate limiter unavailable (fail-closed)

## Security Considerations
- Tokens: 256-bit random; only the HMAC hash is stored; single use enforced in SQL; TTL 60 s by default and at most 600 s.
- Rate limits: issue 60/min; exchange 20/min per client.
- Logs and events: never include the token. The audit log records the issuer, target user and tenant.
- Exchange responses: no-store and no-referrer.
- Redirects: sanitized to same-origin relative paths at issuance and exchange; off-origin overrides are ignored.
- Login CSRF: an attacker holding a valid token could otherwise sign a victim's browser into the attacker's chosen account. A browser that is already signed in as someone else is never switched silently: the exchange shows `/login/switch-account` and only a same-origin confirmation replaces the session. Cross-site posts are relayed through that page so the existing session is visible. The token stays in the URL fragment on that page and is removed from the address bar on load. Residual risk: a browser with no session can still be signed in by a link; the short TTL, single use and server-only issuance bound it.
- Embedded mode cannot elevate or reduce permissions. It is httpOnly, `SameSite=Lax` and secure in production.
- Purge safety:
  - parameterized values; identifier allowlist regex; every predicate anchored on the tenant id
  - one transaction; no other tenant's rows can match
  - a cross-tenant FK reference aborts the whole purge (integration-tested)
  - the API is double-gated (env flag + feature + super admin) and needs explicit confirmation
- All flags default off. No production behavior changes until an operator opts in.

## Risks & Impact Review

#### Wildcard grant reaches the issue feature
- **Scenario**: a tenant admin with `auth.*` calls the issue route from the browser.
- **Severity**: High
- **Affected area**: auth sessions
- **Mitigation**: interactive non-super-admin callers get a 403, and non-super-admin API keys must hold `auth.login_tokens.issue` explicitly by name in the target user's scope (wildcard grants such as `auth.*` or `*` do not satisfy it). A key can only sign in users it could manage itself, and the exchange checks this again.
- **Residual risk**: operators still need to guard API keys that carry an explicit `auth.login_tokens.issue` grant or super-admin access.

#### Purge deletes shared data referenced across tenants
- **Scenario**: a row in another tenant references a purged row.
- **Severity**: High
- **Affected area**: data integrity
- **Mitigation**: such an FK blocks the delete. The transaction rolls back and the purge reports `foreign_key_blocked`.
- **Residual risk**: tables without a `tenant_id` column and without an FK to tenant rows are not purged (orphans such as global caches).

#### Missed base-path call site
- **Scenario**: a leaf component builds `window.location.href = '/backend/...'`.
- **Severity**: Medium
- **Affected area**: navigation under `/app`
- **Mitigation**: central helpers, idempotent `withBasePath`, and the follow-up list below.
- **Residual risk**: individual broken links until the follow-ups are done.

#### Queue jobs for a purged tenant
- **Scenario**: queued jobs still reference the purged tenant.
- **Severity**: Low
- **Affected area**: workers
- **Mitigation**: workers already tolerate missing rows.
- **Residual risk**: noise in worker logs; queue cleanup is not implemented.

## Integration Coverage
| Path | Test |
|------|------|
| `POST /api/auth/login-tokens` disabled (404), admin interactive caller (403), super-admin target (403), super admin issues (201) | `packages/core/src/modules/auth/__integration__/TC-AUTH-LOGIN-TOKEN-001.spec.ts` |
| `GET /api/auth/login-tokens/exchange` signs in, lands on `/backend`, embedded layout on, replay → `/login` | same |
| Exchange in a browser signed in as another user → `/login/switch-account`, session kept until confirmed, confirmation signs the token user in | same |
| `/backend?embed=1` / `?embed=0` layout toggle, persistence across navigation | `packages/core/src/modules/auth/__integration__/TC-AUTH-EMBEDDED-001.spec.ts` |
| `POST /api/directory/tenants/purge` disabled (404), dry run, unconfirmed and mismatched (422), purge, not found after purge (404), admin (403) | `packages/core/src/modules/directory/__integration__/TC-DIR-TENANT-PURGE-001.spec.ts` |
| Purge SQL against real Postgres: dry run, mismatch, isolation, atomic abort on cross-tenant FK, last tenant, not found | `packages/core/src/modules/directory/lib/__tests__/tenantHardPurge.integration.test.ts` (`OM_PG_INTEGRATION=1`) |
| Base-path smoke (login, backend page, API call under `/app`) | Needs a dedicated `OM_BASE_PATH=/app` build; see Follow-ups |

Unit coverage:
- `loginTokens.test.ts`, `login-tokens.route.test.ts`, `requestRedirect.test.ts`
- `tenantHardPurge.test.ts`, `purge.route.test.ts`
- `AppShell.test.tsx`, `mode.test.ts`, `proxy-request-gate.test.ts`, `basePath.test.ts`

## Follow-ups (remaining base-path spots)
- Raw `window.location` assignments with app-relative literals:
  - `packages/core/src/modules/auth/backend/users/create/page.tsx`
  - `packages/core/src/modules/push_notifications/backend/push_notifications/page.tsx`
  - `apps/mercato/src/components/StartPageContent.tsx`
- Raw `<a href="/backend|/api|/login…">` anchors:
  - `customers/components/CustomerAddressDraftRecovery.tsx`
  - `workflows/frontend/checkout-demo/page.tsx`
  - `apps/mercato/src/modules/example/widgets/injection/catalog-seo-report/widget.client.tsx`
- API handlers that compare `new URL(req.url).pathname` against literal paths (only the shared auth MFA check is converted).
- Absolute URLs built from `APP_URL` in emails and notifications: operators set `APP_URL` including the prefix.
- Automated base-path smoke: add a CI lane that builds with `OM_BASE_PATH=/app` and runs login → backend page → API call.
- Optional: queue job cleanup for purged tenants.

## Migration & Backward Compatibility
- Additive only:
  - new table, routes, ACL features, events and env vars
  - optional `AppShell` prop
  - new shared helper module
- The directory `cli.ts` default export changes from a single command array to two commands. The existing command is unchanged.
- No existing route, event ID, cookie name or spot ID changes.
- With all flags unset, behavior is byte-identical except for the `login_tokens` migration.
- Upgrade note: `upgrade-notes/unreleased/2026-12-21-embedded-hosting.md`.

## Final Compliance Report
- Tenant isolation:
  - issuance checks tenant and organization scope
  - exchange reloads the user with the tenant scope
  - every purge predicate is tenant-anchored
- `findOneWithDecryption` is used for user reads. Purge SQL is parameterized.
- i18n: every user-facing error uses `auth.loginTokens.errors.*` or `directory.tenantPurge.errors.*` in en/pl/de/es/ko. ACL feature labels are translated.
- Design system: the embedded layout only removes chrome; no new colors or arbitrary values.
- Mutation guards run on both write routes. Both export `openApi`.
- `yarn template:sync` passes (proxy, layout, next.config and `.env.example` are mirrored).
- No `any`; zod validators live in `data/validators.ts`.

## Changelog
- 2026-12-21: Initial spec and implementation of Phases 1–4.
- 2026-12-23: API keys need `auth.login_tokens.issue` granted by name (wildcards no longer count). The exchange no longer silently replaces a different user's session: it asks for confirmation on `/login/switch-account`, and cross-site posts are relayed through that page.
- 2027-01-02: Issuing and exchanging a token require the issuer to be allowed to manage the target user (same rule as editing that user).
