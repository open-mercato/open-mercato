# Portal login: service-unavailable text on a busy password hasher

## Goal

When the bounded Argon2 queue is full, the customer-portal login must tell the user the service is temporarily unavailable instead of "Invalid email or password".

## Scope

- `packages/core/src/modules/customer_accounts/api/login.ts` — the `PasswordHasherBusyError` branch passes `api.errors.serviceUnavailable` to `passwordHasherBusyResponse`.
- Unit tests: `customer_accounts/api/__tests__/login.route.test.ts`, `portal/__tests__/loginPage.test.tsx`.

## Non-goals

- No change to `passwordHasherBusyResponse`, the 503 status, `Retry-After`, the `{ ok: false, error }` shape, or `packages/shared/src/lib/auth/passwordHasher.ts`.
- The second-factor gate 503 (`customer_accounts.errors.secondFactorUnavailable`) already uses an availability message; left as is.
- No client-side 503 mapping in the portal page: it would override the second-factor gate's own 503 text.
- No new translations: `api.errors.serviceUnavailable` exists in the app and create-app template locales (en, pl, de, es, ko); the English fallback covers apps without it.

## Implementation Plan

### Phase 1: Fix and tests

- 1.1 Use the service-unavailable message for the portal login busy 503.
- 1.2 Update the route tests and add a portal page test for a 503.

## Risks

- Busy state is process-wide, not per account, and the 503 status already reveals it, so the new text adds no enumeration signal.

## Progress

PR: #12570

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix and tests

- [x] 1.1 Use the service-unavailable message for the portal login busy 503 — e3ced473cec
- [x] 1.2 Update the route tests and add a portal page test for a 503 — d95c3c71641
