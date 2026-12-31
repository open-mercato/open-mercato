# `@open-mercato/enterprise-rate-limit-vercel-firewall`

Commercial Open Mercato Enterprise package providing **complementary regional request-admission rate limiting** backed by the native `@vercel/firewall` SDK (`checkRateLimit`).

> **Scope distinction:** This package is a **regional admission provider** (`OM_RATE_LIMIT_ADMISSION_PROVIDER=open-mercato/vercel-firewall`), **not** a full v1 shared counter store. It coexists alongside `RateLimiterService` (stock `memory`/`redis` and full counter stores such as `@open-mercato/enterprise-rate-limit-vercel-upstash`). It does **not** replace login resets (`delete`), `penalty`/`reward`/`block`, dynamic per-call thresholds, or `requireShared` checks.

## Licensing & Activation

Requires a commercial Open Mercato Enterprise license (non-production evaluation allowed per [`LICENSE.md`](./LICENSE.md)) and **both** activation flags:

```bash
OM_ENABLE_ENTERPRISE_MODULES=true
OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true
OM_RATE_LIMIT_ADMISSION_PROVIDER=open-mercato/vercel-firewall
OM_RATE_LIMIT_ADMISSION_NAMESPACE=prod
OM_RATE_LIMIT_ADMISSION_DIGEST_KEY=<32-byte-random-secret>
```

When `OM_RATE_LIMIT_ADMISSION_PROVIDER` is unset, no manifest, settings, or `@vercel/firewall` SDK is loaded. When either Enterprise flag is off while `open-mercato/vercel-firewall` is selected, startup fails closed with `enterprise_required`.

## Installation & Registration

1. Install the package in your app workspace:

```bash
yarn add @open-mercato/enterprise-rate-limit-vercel-firewall
```

2. Register it in `src/providers/rate-limit-admission.ts` (never in client components):

```ts
import type { RateLimitAdmissionProviderRegistration } from '@open-mercato/shared/lib/ratelimit/admission'
import { vercelFirewallRateLimitAdmissionRegistration } from '@open-mercato/enterprise-rate-limit-vercel-firewall/registration'

export const rateLimitAdmissionProviders: ReadonlyArray<RateLimitAdmissionProviderRegistration> = [
  vercelFirewallRateLimitAdmissionRegistration({
    settings: (env) => ({
      host: env.OM_RATE_LIMIT_VERCEL_FIREWALL_HOST ?? '',
      developmentHost: env.OM_RATE_LIMIT_VERCEL_FIREWALL_DEV_HOST,
      timeoutMs: Number(env.OM_RATE_LIMIT_VERCEL_FIREWALL_TIMEOUT_MS ?? 1500),
      policies: {
        'api.customers.write': {
          ruleId: 'om-customers-write',
          identityScope: 'tenant',
          routes: [{ path: '/customers/*', methods: ['POST', 'PUT', 'PATCH', 'DELETE'] }],
          failClosed: true,
        },
        'api.ai.execute': {
          ruleId: 'om-ai-execute',
          identityScope: 'api_key',
          routes: [{ path: '/ai_assistant/tools/execute', methods: ['POST'] }],
          failClosed: true,
        },
      },
    }),
  }),
]
```

3. Regenerate registries:

```bash
yarn generate
```

4. Optional custom routes outside `/api/[...slug]` can invoke the reusable guard directly (deduplicated per `Request` + `policyId` so a request never consumes twice):

```ts
import { guardRateLimitAdmission } from '@open-mercato/shared/lib/ratelimit/admission'

const blocked = await guardRateLimitAdmission(req, {
  policyId: 'api.customers.write',
  auth, // verified AuthContext only
})
if (blocked) return blocked
```

## Creating & Publishing Vercel Firewall Rules

Rate, window, algorithm, and action are **owned by the published Vercel Firewall rule** — OM settings never mutate firewall rules at runtime.

1. In the Vercel Dashboard for your project, go to **Firewall → Configure → New Rule**.
2. Choose condition **`@vercel/firewall` Rate Limit ID** and set the exact `ruleId` mapped in `policies` (for example `om-customers-write`).
3. Configure the desired rate, window, and **Rate Limit** action (`429`).
   - **Important (CLI / REST API rules & Pro plans):** Ensure the rule's rate-limit key is **`header:x-vercel-rate-limit-key`** (`"keys": ["header:x-vercel-rate-limit-key"]`). Creating a rule with `vercel firewall rules add` defaults to `"keys": ["ip"]` (and `"keys": []` counts globally) — both ignore `@vercel/firewall`'s `rateLimitKey` and collapse all tenants/users behind the same server IP into a single shared bucket. `"keys": ["rate_limit_api_key"]` is rejected on Vercel Pro (Enterprise-only), whereas `"keys": ["header:x-vercel-rate-limit-key"]` enforces strict per-bucket isolation on both Pro and Enterprise.
4. **Publish** the firewall change. An unpublished or deleted rule returns `error: "not-found"`, which OM maps to `unavailable` (`503` when `failClosed: true`), never `allowed`.
5. **Drift checks:** Verify during deployment review that every `ruleId` in `src/providers/rate-limit-admission.ts` matches a published `@vercel/firewall` rule keyed on `header:x-vercel-rate-limit-key` in the target Vercel project.

## Identity Scopes & Privacy

All v1 policies target **authenticated routes** and derive buckets solely from OM's verified `AuthContext`:

- `tenant`: `HMAC-SHA256(digestKey, ns + policyId + 'tenant' + tenantId)` — never mixes in `userId`.
- `user`: `HMAC-SHA256(digestKey, ns + policyId + 'user' + tenantId + userId)`.
- `api_key`: `HMAC-SHA256(digestKey, ns + policyId + 'api_key' + tenantId + keyId)`.

Outbound SDK requests pass **only** `new Headers({ host: targetHost })` sourced from validated deployment config — never the inbound `Request`, `Host`/`X-Forwarded-Host`, `Authorization`, `Cookie`, API keys, raw IPs, emails, or tenant headers.

## Deployment Environments & Preview Protection

- **Production (`NODE_ENV=production`):** Uses `settings.host` (trusted project domain).
- **Preview / Staging / Development (`NODE_ENV !== 'production'`):** `@vercel/firewall` silently returns `{ rateLimited: false }` if `firewallHostForDevelopment` is omitted. Open Mercato **refuses this silent no-op** and returns `unavailable` (`development_host_required`) unless `settings.developmentHost` is explicitly set to a validated non-production Vercel hostname.
- **Vercel Deployment Protection (Preview):** Set `VERCEL_AUTOMATION_BYPASS_SECRET` in the Vercel project environment so `@vercel/firewall` attaches `x-vercel-protection-bypass` automatically without forwarding inbound cookies.

## Execution Order, Timeouts & Regional Counters

- **API dispatcher order:** `admitRequest` (maintenance) → route match & `beforeAuth` → `resolveAuthFromRequestDetailed` → `checkAuthorization` (401/403/409 do not consume quota) → **admission guard** → `methodMetadata.rateLimit` (`RateLimiterService`) → interceptors → route handler (including login resets and `requireShared` checks).
- **Single attempt:** Each admission check makes **exactly one** `checkRateLimit` call with explicit `timeout` (`50..10000` ms, default `1500` ms). Uncertain timeouts return `unavailable` (`503` by default) with zero retries, zero fallback rules, and zero fabricated refunds.
- **No fabricated headers:** `429` responses from admission carry no synthetic `Retry-After` or `X-RateLimit-*` headers. Existing `RateLimiterService` `429` responses retain their authoritative headers.
- **Regional counters:** Vercel Firewall counters are regional per edge region. Policies requiring global cross-region atomicity, counter resets, dynamic thresholds, weighted consumption (`weight !== 1`), or `requireShared` are rejected explicitly (`unsupported_policy`) and must use a full shared store (`RateLimiterService` + Redis / Upstash / ElastiCache / Memorystore / Azure / Durable Objects).

## Live Non-Production Qualification Runbook

> **Important:** Do **not** use a real user's bucket as a readiness probe — every native `checkRateLimit` call consumes quota. Use dedicated synthetic test identities only.

Before enabling in production, qualify on an authorized non-production Vercel project:

1. Publish a test rule (e.g. `om-qual-synthetic`, limit `3 requests / 60s`, keyed by `header:x-vercel-rate-limit-key`) on the preview/staging Vercel project.
2. Configure `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true`, `OM_RATE_LIMIT_ADMISSION_PROVIDER=open-mercato/vercel-firewall`, `OM_RATE_LIMIT_ADMISSION_NAMESPACE=qual`, `OM_RATE_LIMIT_ADMISSION_DIGEST_KEY`, `OM_RATE_LIMIT_VERCEL_FIREWALL_HOST` (and `VERCEL_AUTOMATION_BYPASS_SECRET` if preview protection is active).
3. Send 3 authenticated requests with a synthetic test tenant A to the opted-in route → verify HTTP `200` (allowed).
4. Send a 4th request as synthetic tenant A within the same window → verify HTTP `429` with localized error JSON and no fabricated `Retry-After` / `X-RateLimit-*` headers, and verify the handler did not execute.
5. Immediately send a request as a distinct synthetic tenant B from the same server/IP → verify HTTP `200` (proves the published rule buckets by `x-vercel-rate-limit-key` rather than egress IP).
6. Wait for the 60s window to elapse and send 1 request as tenant A → verify recovery to HTTP `200`.
7. Point a test policy at a non-existent `ruleId` → verify HTTP `503` (`rule_not_found`), not `200` or `429`.

## Diagnostics & Instant Rollback

- **Diagnostics:** Check structured logs under logger `ratelimit` (`component: 'admission'` / `'vercel-firewall-admission'`) and telemetry error code `ratelimit.admission_unavailable` (`ratelimit.reason`: `rule_not_found`, `firewall_blocked`, `timeout`, `transport_error`, `development_host_required`, `missing_identity`, `unsupported_policy`).
- **Instant rollback:** Unset `OM_RATE_LIMIT_ADMISSION_PROVIDER` (or set it to empty) and redeploy/restart. Existing `RateLimiterService` (`memory`/`redis`) limits remain completely intact throughout.
