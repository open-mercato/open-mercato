# Unauthenticated password-reset endpoints read request bodies of any size

Source: Striga finding df8e1ec6-e6e5-4ec0-96d6-d0c24f06be63 (HIGH, CWE-770 / CWE-400).

## Reproduction
Test: `packages/core/src/modules/auth/api/__tests__/reset-body-limit.test.ts`.
Recorded with `node .ai/sdd/sdd.mjs repro --command "cd packages/core && npx jest src/modules/auth/api/__tests__/reset-body-limit.test.ts"`.

For each of `POST /api/auth/reset`, `/api/auth/reset/confirm`, `/api/auth/reset/validate` (all `requireAuth: false`):
- a request declaring `Content-Length` above 16 KiB is parsed and processed (200/400/422) instead of being refused with 413;
- a streamed body without a usable `Content-Length` is read to the end (256 KiB in the test) instead of being cancelled at the limit;
- the rate-limit check runs only after the whole body has been buffered.

All 6 cases fail on origin/main.

## Root cause
`packages/core/src/modules/auth/api/reset.ts:42`, `reset/confirm.ts:25` and `reset/validate.ts:16` call `await req.formData()` on the raw request. `Request.formData()` buffers the complete body with no byte cap, before the handler reaches `checkAuthRateLimit`. The sibling `login.ts` already bounds the same operation with `readBoundedRequestBytes(req, { maxBytes: 16 * 1024 })` and answers 413; the reset handlers were never given the same bound. The catch-all dispatcher's bounded body peek (`apps/mercato/src/app/api/[...slug]/route.ts`, `extractBodyTenantCandidate`) only applies to tenant-candidate extraction and does not limit what the handler reads.

## Blast radius
Searched: `grep -rln "requireAuth: false" packages/*/src/modules --include='*.ts' | xargs grep -ln "req\(uest\)\?\.formData()"` and the same with `\.\(json\|text\)()`.

- `auth/api/reset.ts`, `auth/api/reset/confirm.ts`, `auth/api/reset/validate.ts`: affected, same cause, fixed here (AC-1..AC-3).
- `auth/api/login.ts`: not affected, already bounded.
- `enterprise/sso/api/callback/oidc/route.ts` (`req.formData()` on unauthenticated POST callback): possibly affected; different module, follow-up.
- `staff/api/portal/support-tickets/[id]/attachments/route.ts`: not the same cause; it checks size (413) before `formData()` and serves an upload path with its own limit policy.
- Unauthenticated `req.json()` handlers (customer_accounts `password/reset-request`, `password/reset-confirm`, `signup`, `login`, `magic-link/*`, `invitations/accept`, `email/verify`; checkout `pay/[slug]/verify-password`; sales `quotes/accept`; sso `hrd`; onboarding `onboarding`, `demo-feedback`; auth `locale`, `session/refresh`): possibly affected, same class (unbounded JSON body) but a different parse path and several modules; follow-up.

##### AC-1: `POST /api/auth/reset` bounds its body
- WHEN an unauthenticated client sends a body larger than 16 KiB (declared or streamed)
- THEN the handler answers 413, stops reading the stream at the limit, and does not run the rate-limit check or any account work

##### AC-2: `POST /api/auth/reset/confirm` bounds its body
- WHEN an unauthenticated client sends a body larger than 16 KiB (declared or streamed)
- THEN the handler answers 413, stops reading the stream at the limit, and does not run the rate-limit check or any account work

##### AC-3: `POST /api/auth/reset/validate` bounds its body
- WHEN an unauthenticated client sends a body larger than 16 KiB (declared or streamed)
- THEN the handler answers 413, stops reading the stream at the limit, and does not run the rate-limit check or any token lookup

## Follow-ups
- Bound request bodies on the remaining unauthenticated handlers listed under Blast radius (SSO OIDC form callback, customer_accounts / checkout / sales / sso / onboarding JSON handlers): https://github.com/open-mercato/open-mercato/issues/13173
