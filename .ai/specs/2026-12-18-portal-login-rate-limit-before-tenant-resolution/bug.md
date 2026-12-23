# Customer portal login answers tenant/organization lookups without any rate limit

Source: Striga finding 14fa4324-9d30-442f-b5dd-967a4627d99d (MEDIUM, CWE-204/CWE-203).

## Reproduction
`packages/core/src/modules/customer_accounts/api/__tests__/login.route.test.ts`, describe block
"rate limit precedes tenant resolution". Recorded with:

`cd packages/core && npx jest src/modules/customer_accounts/api/__tests__/login.route.test.ts -t 'rate limit precedes'`

What happens: with the auth rate limiter returning 429, `POST /api/customer_accounts/login` still calls
`resolveTenantContext` (one or two DB lookups) and answers its `TenantResolutionError` ("Organization not
found" 400, tenant mismatch 400, "This domain is not configured for any active organization" 404, ...)
before the limiter is ever consulted. An unauthenticated client can therefore probe organizations and
custom domains, and drive DB work, at unlimited rate. What should happen: the limiter runs first, exactly
as on `signup`, `password/reset-request` and `magic-link/request`, so a throttled caller gets 429 and no
lookup happens.

## Root cause
`packages/core/src/modules/customer_accounts/api/login.ts:77-96` — `resolveTenantContext` runs, and its
error branch returns, before `checkAuthRateLimit`. The limiter keys only on client IP and the hashed
e-mail, not on the resolved tenant, so nothing requires the resolution to come first; the order is an
accident of how the handler was written.

The distinct 400/404 messages themselves are specified (`2026-04-08-portal-custom-domain-routing.md`)
and the same organization/tenant existence data is published by the rate-limited public lookups
(`directory/api/get/organizations/lookup.ts`, `directory/api/get/tenants/lookup.ts`). Changing the
messages would change behavior callers rely on, so this fix only puts the limiter in front of them.

## Blast radius
Searched: `grep -rn -e "resolveTenantContext(" -e "checkAuthRateLimit(" packages --include='*.ts'`
(excluding tests), plus every unauthenticated `lookup.ts` route.

- `customer_accounts/api/login.ts` — affected: resolution before the limiter. Fixed here (AC-1).
- `customer_accounts/api/signup.ts` — not affected: `checkAuthRateLimit` (line 60) precedes `resolveTenantContext` (line 85).
- `customer_accounts/api/password/reset-request.ts` — not affected: limiter line 25, resolution line 49.
- `customer_accounts/api/magic-link/request.ts` — not affected: limiter line 25, resolution line 49.
- `directory/api/get/organizations/lookup.ts`, `directory/api/get/tenants/lookup.ts` — not affected: IP rate limit runs first.
- No other caller of `resolveTenantContext` exists.

Unbounded body reads on this route are covered separately by #13173 / PR #13174 and are not touched here.

##### AC-1: the portal login rate limit runs before tenant/organization resolution
- WHEN an unauthenticated caller posts to `/api/customer_accounts/login` and the auth rate limiter refuses the request
- THEN the route answers with the limiter's 429 and never calls `resolveTenantContext`
- AND WHEN the limiter admits the request and the organization is unknown, the existing `TenantResolutionError` response is returned only after the limiter was consulted

## Follow-ups
- None
