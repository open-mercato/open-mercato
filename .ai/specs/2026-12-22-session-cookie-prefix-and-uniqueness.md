# Session cookie prefixes and unambiguous authentication

Date: 2026-12-22. Status: implemented pending CI validation. PR: #14049.

## Behavior

`OM_SESSION_COOKIE_PREFIX` accepts empty (default), `__Host-`, or `__Secure-`. Shared cookie helpers name and issue staff and customer-portal access and refresh cookies. Prefixes always require Secure; `__Host-` forces Path=/ and has no Domain. Auth, refresh, logout, dispatcher clearing and onboarding use the same helpers. Bearer authentication remains available.

Authentication rejects duplicate active access-cookie names before parsing credentials. Raw request Cookie headers are checked in both API and server-page paths because Next.js RequestCookies collapses same-name entries; its getAll result cannot prove uniqueness. Duplicate refresh cookies are never selected for refresh or revocation.

## Migration & Backward Compatibility

The shared `lib/auth/cookies` entry point and configuration are additive. Existing exported cookie constants keep their values. Empty prefix preserves existing names and normal single-cookie behavior. No route, schema, ACL, event, or response field is removed. Ambiguous credentials have no stable authentication semantics and are rejected consistently.

Operators enabling a prefix must first configure HTTPS and deploy the setting consistently to every application instance. Existing browser sessions use the old names and require sign-in again; no fallback to unprefixed credentials is accepted after enabling a prefix. Reverting the setting also requires fresh sign-in. Clear old domain/path cookies when diagnosing a duplicate-cookie rejection. Clients should send exactly one active access/refresh cookie and update custom cookie readers to the configured names, or continue using bearer tokens.

## Coverage

Unit regressions cover prefix options and clearing, header uniqueness, active-name matching, staff/portal issuance, refresh and logout, and actual Next RequestCookies deduplication before server-page authentication.

`TC-AUTH-SESSION-COOKIE-UNIQUENESS.spec.ts` creates its own user and role, obtains a real session, verifies single-cookie API and backend profile access, rejects both duplicate orderings on those boundaries, and cleans up fixtures. The test discovers the issued active name and also runs on prefixed HTTPS environments. Portal issuance and real-parser rejection have focused consuming unit coverage; full portal/MFA/SSO scenarios remain in the human QA checklist and hosted regression suite.

## Changelog

- 2026-12-22: Documented additive cookie naming, raw-header uniqueness and rollout behavior; added staff boundary integration regression.
