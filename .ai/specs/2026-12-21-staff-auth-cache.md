# Canonical staff grants cache (#2978)

This implements P1.2 of the [performance roadmap](2026-06-03-enterprise-performance-stability-hardening.md).
Page cookies and bearer requests resolve the same staff grants repeatedly. Avoid the role link and ACL reads on a warm request while preserving immediate session revocation.

## Implementation and limits

1. Pass the verified JWT from the page and API authentication paths to the canonical resolver. Retain the live subject-bound session, email, confirmation, tenant, organization and SSO checks. Bypass caching for legacy sessions without a session ID and callers without the verified token.
2. Reuse the API key cache implementation with its own process-local secret and 1,000-entry LRU. The key fingerprints the complete signed token, including actor scope. Store only the user ID, role names and super-admin decision. Copy roles on reads and writes. Never cache failures.
3. Invalidate locally on user session purge and RBAC invalidation. Discard fills that overlap invalidation. Changes on other processes or outside these paths may leave grants, including super-admin, stale until expiry. Leave caching disabled where immediate grant changes are required.

## Compatibility and rollback

Set OM_STAFF_AUTH_TTL_MS to a positive integer in milliseconds to opt in. Values above 30 seconds are capped at 30 seconds. Zero, invalid and unset values disable reuse. Restart with the flag unset to roll back. No migrations, route, JWT or response shape changes. The independent RBAC service probe remains unchanged.

## Acceptance and integration coverage

- Run staffAuthCache.integration.test.ts with OM_PG_INTEGRATION=1 against isolated PostgreSQL. Separate managers reuse grants for one token, isolate another token, refresh after invalidation and reject revoked sessions and inactive tenants.
- Run sessionIntegrity.test.ts and server.test.ts for TTL, actor scope, email, SSO, legacy and MFA handling, cookies and bearer dispatch.
- Run `OM_STAFF_AUTH_TTL_MS=30000 yarn test:integration:ephemeral TC-AUTH-067` for POST /api/auth/login, repeated GET /api/auth/profile, POST /api/auth/logout and POST /api/auth/session/refresh. The fixture renames its role directly in PostgreSQL after the first read. The warm token must still see the original role, while a default-off run must see the new name. A revoked token must fail immediately while the second session remains valid. No UI changes.

## Changelog

- 2026-12-21 — Added the opt-in cache and revocation tests.
