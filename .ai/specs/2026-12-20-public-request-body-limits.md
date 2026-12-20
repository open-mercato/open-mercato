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

The affected routes document the additional 413 response. Existing route paths, request media types, schemas, malformed-input handling, and in-limit response behavior are preserved. OIDC query callbacks keep their existing behavior. Integrations with affected payloads above 1 MiB must send a smaller request. The change needs no configuration, startup, or database migration.

## Verification

Run the shared reader and existing webhook-body tests for exact-byte acceptance and limit rejection. Exercise JSON and form compatibility through the customer reset and SSO tests, and verify ordering with mocked limit failures in the customer reset and checkout password routes. Run focused existing route suites for the remaining modules. Use local fixtures and service mocks.

## Changelog

- 2026-12-20 — Apply the shared streaming bound to the public handlers tracked in #13173 and document their 413 responses.
