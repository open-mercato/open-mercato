# Public request body limits

- **Status:** implemented, pending merge
- **Issue:** [#13173](https://github.com/open-mercato/open-mercato/issues/13173)

## Behavior

The affected handlers limit original request bodies to 1 MiB before parsing JSON or OIDC form data. The shared streaming reader checks both a declared length and the bytes it reads. Overflow ends handling with HTTP 413 and the machine-readable error `payload_too_large`.

| Module | POST handlers covered |
| --- | --- |
| Staff auth | Locale selection and session refresh |
| Customer accounts | Signup, login, reset request and confirmation, magic-link request and verification, invitation acceptance, and email verification |
| Checkout | Session creation, checkout-link password verification, and checkout-link submission |
| Sales | Public quote acceptance |
| SSO | Home realm discovery and OIDC form-post callback |
| Agent orchestrator | Identity token issuance and agent assertion authentication |
| Onboarding | Onboarding submission and demo feedback |

Customer signup, password-reset request, and magic-link request derive their limiter key from the bounded parse. Existing limiters that run before parsing still run first. The portal approval decision checks customer authentication, permission, and record visibility before reading the body. The identified customer account, warranty and workflow portal reads also check customer credentials before parsing.

## Migration & Backward Compatibility

The affected routes document the additional 413 response with explicit OpenAPI response schemas (`{ error: 'payload_too_large' }` or `{ ok: false, error: 'payload_too_large' }`, matching each route's runtime payload). The checkout payment page maps HTTP 413 / `payload_too_large` to a localized payer message explaining how to shorten the submission instead of rendering the raw error code. Existing route paths, request media types, schemas, malformed-input handling, and in-limit response behavior are preserved. OIDC query callbacks keep their existing behavior. Integrations with affected payloads above 1 MiB must send a smaller request. The change needs no configuration, startup, or database migration.

## Verification

- **Unit tests:** Run the shared reader, OpenAPI 413 schema, and webhook-body tests for exact-byte acceptance and limit rejection. Exercise JSON and form compatibility through the customer reset and SSO tests, verify ordering with mocked limit failures in the customer reset and checkout password routes, and verify PayPage localized HTTP 413 handling in `PayPage.payloadTooLarge.test.tsx`.
- **Integration tests (real HTTP boundary):**
  - `packages/core/src/modules/auth/__integration__/TC-AUTH-13173-public-request-body-limits.spec.ts` — verifies >1 MiB HTTP 413 rejection and accepted in-limit requests on `/api/auth/locale`, `/api/auth/session/refresh`, and `/api/customer_accounts/password/reset-request`.
  - `packages/checkout/src/modules/checkout/__integration__/TC-CHKT-13173-public-request-body-limits.spec.ts` — verifies >1 MiB HTTP 413 rejection (with zero created transactions), accepted in-limit submission on `/api/checkout/pay/[slug]/submit`, and localized PayPage error rendering in the browser.
  - `packages/enterprise/src/modules/sso/__integration__/api/TC-SSO-012-oidc-body-limits.spec.ts` — verifies >1 MiB HTTP 413 rejection and admitted in-limit `application/x-www-form-urlencoded` callback on `/api/sso/callback/oidc` and `/api/sso/hrd`.

## Changelog

- 2026-12-22 — Add concrete OpenAPI 413 response schemas across all 20 routes, map HTTP 413 to localized payer guidance on checkout `PayPage`, and add real HTTP boundary integration tests for public auth, checkout, and OIDC `form_post` routes.
- 2026-12-20 — Apply the shared streaming bound to the public handlers tracked in #13173 and document their 413 responses.
