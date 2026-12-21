# Enterprise Native Vercel Firewall SDK Rate-Limit Admission Provider

Extends: `.ai/specs/enterprise/2026-12-11-enterprise-rate-limit-providers.md` (PR #12310)
Related foundation: `.ai/specs/2026-12-07-distributed-rate-limit-providers.md` (PR #11890)

## TLDR

Add an optional commercial Enterprise package, `@open-mercato/enterprise-rate-limit-vercel-firewall`, backed by the native `@vercel/firewall` SDK (`checkRateLimit`), implemented as a **complementary regional request-admission provider** behind a distinct selector (`OM_RATE_LIMIT_ADMISSION_PROVIDER`, provider ID `open-mercato/vercel-firewall`). It coexists alongside — and never replaces — `RateLimiterService`, stock `memory`/`redis` stores, or the full counter-store Vercel Marketplace Upstash Redis package (`@open-mercato/enterprise-rate-limit-vercel-upstash`) specified in PR #12310.

## Why a Separate Admission Capability (Not a Full Counter Store)

The native `@vercel/firewall` SDK evaluates an operator-published Vercel Firewall rule over HTTPS against Vercel's regional edge infrastructure and returns only `{ rateLimited: boolean; error?: 'not-found' | 'blocked' }`.

| Capability | Full Counter Store (`RateLimiterService` / Upstash Redis in #12310) | Native Vercel Firewall SDK (`@open-mercato/enterprise-rate-limit-vercel-firewall`) |
| --- | --- | --- |
| Selector env var | `RATE_LIMIT_STRATEGY` / `OM_RATE_LIMIT_PROVIDER` (planned in #11890) | **`OM_RATE_LIMIT_ADMISSION_PROVIDER`** (**NEW**) |
| Consistency | Shared / atomic per bucket | Regional per Vercel edge region |
| Supported operations | `consume`, `get`, `delete`, `penalty`, `reward`, `block` | Single-event admission check (`check`) only |
| `remainingPoints` / `msBeforeNext` | Authoritative (`Retry-After`, `X-RateLimit-*`) | Not returned — **never fabricated** |
| Dynamic per-call rate / window | Yes | No — owned by the operator-published Vercel Firewall rule |
| Successful-login counter reset (`delete`) | Yes | Unsupported — rejected if requested |
| `requireShared` enforcement | Yes | Unsupported — never satisfies `requireShared` |
| Best fit | Auth brute-force limits + reset, cart/coupon fail-closed quotas, global atomic budgets | Low-latency regional edge admission for opted-in authenticated API routes on Vercel |

Because simulating missing operations with no-ops, process-local fallbacks, rotating keys, or repeated SDK calls would silently weaken security guarantees, native Vercel Firewall support is modeled as a narrow, explicit **admission provider contract** (`packages/shared/src/lib/ratelimit/admission.ts`).

## New Public Contracts & Configuration (All Marked NEW)

### New Environment Variables

| Env var | Status | Default | Purpose |
| --- | --- | --- | --- |
| `OM_RATE_LIMIT_ADMISSION_PROVIDER` | **NEW** | unset (disabled) | Selects a registered admission provider by ID (e.g. `open-mercato/vercel-firewall`). Unset disables admission with zero SDK imports, zero settings evaluation, and zero network calls. |
| `OM_RATE_LIMIT_ADMISSION_NAMESPACE` | **NEW** | `'default'` | Deployment namespace mixed into HMAC-SHA256 bucket digests so staging/preview/prod buckets never collide. |
| `OM_RATE_LIMIT_ADMISSION_DIGEST_KEY` | **NEW** | unset (falls back to `OM_RATE_LIMIT_DIGEST_KEY`) | Shared secret (min 16 chars) for host-side keyed HMAC-SHA256 bucket-key derivation. Required when an admission provider is active. |
| `OM_ENABLE_ENTERPRISE_MODULES` | Existing | `false` | Master Enterprise gate — must be enabled alongside the rate-limit providers flag. |
| `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS` | **NEW** (from #12310) | `false` | Sub-gate required alongside `OM_ENABLE_ENTERPRISE_MODULES=true` to activate any Enterprise rate-limit package. |
| `VERCEL_AUTOMATION_BYPASS_SECRET` | Vercel platform env | unset | Read natively by `@vercel/firewall` for preview deployments protected by Vercel Deployment Protection (never echoed or logged). |

### Host Admission Contract (`@open-mercato/shared/lib/ratelimit/admission`)

- **Typed decision (`RateLimitAdmissionDecision`)** — intentionally separate from `RateLimitResult`:
  - `{ status: 'allowed', providerId, policyId }`
  - `{ status: 'limited', providerId, policyId }`
  - `{ status: 'unavailable', providerId, policyId, reason }` where `reason` is a sanitized enum (`rule_not_found`, `firewall_blocked`, `timeout`, `transport_error`, `unexpected_response`, `development_host_required`, `missing_runtime_context`, `missing_identity`, `unsupported_policy`, `enterprise_required`, etc.).
- **Identity scopes (v1: authenticated routes only):**
  - `tenant`: `tenantId` ONLY (never includes `userId`).
  - `user`: `tenantId` + verified `userId` (`auth.userId ?? auth.sub`; rejects API-key-only sessions lacking a user ID).
  - `api_key`: `tenantId` + verified `auth.keyId` (`auth.isApiKey === true`; never raw credential or `keyName`).
- **Keyed digest derivation (`deriveAdmissionBucketKey`):**
  - Canonical length-prefixed HMAC-SHA256 over `(namespace, policyId, identityScope, scopedSubjectIds)` keyed with `OM_RATE_LIMIT_ADMISSION_DIGEST_KEY` (or `OM_RATE_LIMIT_DIGEST_KEY`).
  - Raw tenant IDs, user IDs, API key IDs, emails, IPs, cookies, and credentials never leave the host.
- **Unsupported policy requirements:**
  - Any policy or call requesting `globalConsistency: true`, `dynamicThreshold: true`, `weight !== 1`, `requiresReset: true`, or `requireShared: true` is rejected explicitly (`status: 'unavailable'`, `reason: 'unsupported_policy'`) without invoking the SDK.
- **Registration & Bootstrap:**
  - App manifest: `<app>/src/providers/rate-limit-admission.ts` → generated `.mercato/generated/rate-limit-admission-providers.generated.ts` via `yarn generate`.
  - Both `bootstrap(container)` and `bootstrapProcessRoot(root)` in `packages/core/src/bootstrap.ts`, plus Next.js `instrumentation.ts` (outside `phase-production-build`), prepare and validate the selected provider when `OM_RATE_LIMIT_ADMISSION_PROVIDER` is set, failing startup on invalid or gated selections.

## Request Execution Order & Deduplication

In the API dispatcher (`apps/mercato/src/app/api/[...slug]/route.ts`):

1. `admitRequest` (instance maintenance gate)
2. Route manifest match & `beforeAuth`
3. `resolveAuthFromRequestDetailed` (verified `AuthContext`)
4. `checkAuthorization` (RBAC / organization scope / tenant selection — 401/403/409 rejected before consuming admission quota)
5. **Opt-in Rate-Limit Admission Guard (`guardRateLimitAdmission`)** — runs only when `OM_RATE_LIMIT_ADMISSION_PROVIDER` is active, `readRateLimitEnabled()` is `true`, the path is not excluded by the host (health probes) or the selected provider (its own infrastructure endpoints), and an opted-in policy matches the route/method (or `metadata.rateLimitAdmissionPolicy`).
   - `limited` → `429` JSON using localized `RATE_LIMIT_ERROR_KEY` with **no fabricated `Retry-After` or `X-RateLimit-*` headers**.
   - `unavailable` → sanitized telemetry report + `503` JSON using localized `RATE_LIMIT_UNAVAILABLE_KEY` when `failClosed !== false` (default `true`).
   - Actual `limited` denials never become allows.
6. Existing `methodMetadata.rateLimit` (`RateLimiterService` unchanged, with authoritative store headers)
7. Request interceptors & route handler (including auth login reset, cart `requireShared`, and custom store limiters — unaffected by admission).

For custom Next.js routes outside the dispatcher, `guardRateLimitAdmission(req, { policyId, auth })` provides the same guard and tracks `(Request, policyId)` in a request-local `WeakMap` so a single request never consumes twice across dispatcher and route-level calls.

## Native `@vercel/firewall` SDK Isolation & Hardening

Inspected against pinned `@vercel/firewall@1.2.6` (`packages/firewall/src/rate-limit.ts`; passes Yarn's supply-chain minimum-age gate and includes native `timeout` support):

- **Exact single attempt:** One `checkRateLimit(ruleId, options)` call with explicit bounded `timeout` (`50..10000` ms, default `1500` ms). Zero retries after timeout or transport failure, zero fallback rules, zero provider switching.
- **Minimal allowlisted `Headers`:** Pass `new Headers({ host: targetHost })` sourced strictly from validated deployment config — never pass the inbound `Request`, inbound `Host`/`X-Forwarded-Host`, `Authorization`, `Cookie`, API keys, raw IPs, or tenant headers. `@vercel/firewall` copies passed headers to `x-rr-*`, so restricting the map ensures only `x-rr-host` (the configured hostname) is sent.
- **Explicit non-production handling:** `@vercel/firewall` silently returns `{ rateLimited: false }` when `NODE_ENV !== 'production'` and `firewallHostForDevelopment` is omitted. Our provider checks `NODE_ENV !== 'production'` BEFORE calling the SDK and returns `{ status: 'unavailable', reason: 'development_host_required' }` unless an explicit validated `developmentHost` (rejecting `'ignore-for-testing'`) is configured.
- **Outcome normalization:**
  - `{ rateLimited: false }` (no `error`) → `allowed`
  - `{ rateLimited: true }` (no `error`) → `limited`
  - `{ error: 'not-found' }` → `unavailable` (`rule_not_found`) even though `rateLimited` is `false`
  - `{ error: 'blocked' }` → `unavailable` (`firewall_blocked`) — infrastructure denial, never misreported as user quota exhaustion (`429`)
  - `TimeoutError` / `AbortError` → `unavailable` (`timeout`)
  - Other thrown errors / malformed responses → `unavailable` (`transport_error` / `unexpected_response`)

## Enterprise Packaging & Isolation

- Package: `packages/enterprise-rate-limit-vercel-firewall` (`@open-mercato/enterprise-rate-limit-vercel-firewall`)
- `"private": true`, `"license": "SEE LICENSE IN LICENSE.md"`, `"publishConfig": { "access": "restricted" }`, `LICENSE.md`, `README.md`.
- Exports ONLY `./registration` (zero `@vercel/firewall` import) and `.` (gated factory re-checking both Enterprise flags).
- The Enterprise adapter owns the `/.well-known/vercel/rate-limit-api` recursion exclusion, including prefixed paths. The shared admission host delegates provider exclusions without importing Vercel code.
- Zero `@open-mercato/enterprise-rate-limit-vercel-firewall` or `@vercel/firewall` dependency in OSS packages, `apps/mercato` defaults, `packages/create-app/template`, or browser bundles.

## Verification & Live Qualification

- Deterministic unit + integration suites cover all 10 areas: disabled/unselected no-op, Enterprise dual-flag gate & invalid config across both bootstrap paths, all SDK outcome normalizations, single-attempt timeout with no handler side effect, tenant/user/api_key/policy/namespace isolation under interleaved concurrent requests, host-header injection & outbound header/key/log inspection, unsupported policy & dev no-op refusal, real API dispatcher + custom-route deduplication + non-recursion, existing auth reset / Redis / cart fail-closed / disabled-mode regressions, and standalone packaging isolation.
- Live qualification on an authorized non-production Vercel project (published rule, allowed calls, threshold 429, window recovery, and `VERCEL_AUTOMATION_BYPASS_SECRET` preview-protection verification) is documented in `packages/enterprise-rate-limit-vercel-firewall/README.md` and remains required before declaring production readiness.
