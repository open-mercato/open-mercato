# Customer portal logout leaves the backing session live when the client sends only the JWT

## Reproduction
Test: `packages/core/src/modules/customer_accounts/api/portal/__tests__/logout.route.test.ts`
Command (recorded with `repro`): `yarn workspace @open-mercato/core jest src/modules/customer_accounts/api/portal/__tests__/logout.route.test.ts`

`POST /api/customer_accounts/portal/logout` sent with only `Authorization: Bearer <customer JWT>` (or only the `customer_auth_token` cookie) returns `200 { ok: true }` and clears cookies, but `revokeSession` is never called. The `CustomerUserSession` named by the JWT's `sid` stays live, so `readCustomerAuthFromRequest` keeps accepting the same JWT (its liveness check `findActiveSessionForClaims` still finds the row) until the JWT expires (8 h). Expected: the session the caller authenticated with is revoked.

## Root cause
`packages/core/src/modules/customer_accounts/api/portal/logout.ts` derives the session to revoke only from the `customer_session_token` cookie. It never reads the access JWT, so its `sid` claim is ignored. The staff logout (`packages/core/src/modules/auth/api/logout.ts`) already revokes the JWT's `sid` in addition to the session cookie; the portal route never got the same treatment.

## Blast radius
Searched `grep -rn "revokeSession(" packages/*/src` and every route named `logout.ts` under `packages/*/src/modules`.
- `customer_accounts/api/portal/logout.ts`: affected (this fix).
- `auth/api/logout.ts` (staff): not affected, revokes `accessClaims.sessionId` from the bearer/cookie JWT.
- `customer_accounts/api/portal/sessions/[id].ts`: not affected, authenticates via `getCustomerAuthFromRequest` and revokes an explicit session id.
- `customer_accounts/api/admin/users/[id]/sessions/[sessionId].ts`: not affected, admin revokes an explicit session id.

##### AC-1: Logout revokes the session named by the caller's customer JWT
- WHEN a customer calls portal logout authenticated by a bearer JWT or the `customer_auth_token` cookie, without the `customer_session_token` cookie
- THEN the session whose id is the JWT's `sid` is revoked, so the JWT no longer authenticates

##### AC-2: Existing logout behavior is preserved
- WHEN logout is called with the `customer_session_token` cookie, or with no credential at all
- THEN the cookie's session is revoked as before (or nothing when there is none), the response is `200 { ok: true }`, and both auth cookies are cleared

## Follow-ups
- None
