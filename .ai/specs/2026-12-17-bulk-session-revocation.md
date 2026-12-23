# Bulk staff and customer session revocation

## TLDR

Operators can end persisted staff and customer portal sessions with `mercato auth revoke-all-sessions` after signing-key rotation or during incident response. The command requires an explicit installation-wide or tenant scope and reports committed row counts. [Implementation PR #12967](https://github.com/open-mercato/open-mercato/pull/12967) shipped this command on 2026-12-17; this document records that design.

## Overview and problem statement

Rotating signing keys invalidates tokens signed with retired keys. Persisted session tokens have their own lifetime. In particular, customer portal refresh looks up a token hash in `customer_user_sessions` independently of the JWT signing key. Before #12967, platform services revoked staff and customer sessions a user at a time. The shipped command provides the cross-store operator action requested by [issue #12665](https://github.com/open-mercato/open-mercato/issues/12665).

## Shipped solution and CLI contract

- `mercato auth revoke-all-sessions --tenant <uuid>` targets the owning user’s tenant across its organizations.
- `mercato auth revoke-all-sessions --all` targets the installation, including staff records with no tenant.
- Exactly one scope is required. Invalid UUIDs, repeated or conflicting scopes, and unknown arguments fail before session writes. Help uses the standard CLI dispatcher.
- On success, report the number of staff rows deleted and customer rows newly soft-deleted after commit. Counts include applicable expired rows. Rows previously soft-deleted by the portal retain their deletion timestamps.
- The portal store participates when the customer accounts module is enabled. Report zero and indicate when that module is disabled. A failure in a participating store aborts the operation.

## Architecture and data model

Explicit owning-user predicates in the staff and customer session services enforce scoped writes as the baseline isolation boundary. When a database runtime adapter is enabled, the existing CLI module dispatcher ([`runDatabaseCliCommand`](../../packages/shared/src/lib/db/cli.ts)) adds a tenant or maintenance database execution context according to the explicit arguments; otherwise it invokes the command directly. Compose the participating services in the CLI package, so staff and customer identity modules continue to own their own data. Pass both services the same transaction manager.

| Store | Existing per-user rule and matching bulk operation |
| --- | --- |
| `sessions` | `AuthService.deleteAllUserSessions` hard-deletes staff sessions. Bulk scope follows the owning `users.tenant_id`. |
| `customer_user_sessions` | `CustomerSessionService.revokeAllUserSessions` soft-deletes undeleted session rows. Bulk scope follows the owning `customer_users.tenant_id`. |
| `customer_users` | Advance `sessions_revoked_at` for current users in scope, including users without a session row, using the same timestamp as session soft-deletion. Existing JWT validation enforces this cutoff. |

Write in one transaction. No schemas, keys, settings, token formats, HTTP endpoints, UI, or startup commands change. Existing per-user commands and service contracts remain compatible.

## Resolved assumptions (autonomous defaults)

| Decision | Default | Rationale |
| --- | --- | --- |
| Scope with no arguments | Reject | Avoid an accidental installation-wide logout. |
| Concurrent sign-ins | The operation revokes the existing store contents it updates. For rotation cutovers, pause new sign-ins and refreshes through the deployment’s normal maintenance procedure. | Preserve the existing authentication lifecycle. |
| Other credentials | Cover the two interactive session stores from the issue. | Standalone API keys, SSO provider sessions, and secret rotation have their own operator procedures. |

Legacy staff JWTs issued without a session ID can remain accepted during the configured grace period while their signing key is trusted. Deleting persisted session rows does not invalidate those tokens. Retire that signing key through the deployment's rotation procedure during a cutover, as documented in the [operator reference](../../apps/docs/docs/cli/auth-revoke-all-sessions.mdx).

## Risks and impact review

| Scenario | Severity | Mitigation and residual risk |
| --- | --- | --- |
| Scoped command affects a second tenant | High | Tenant UUID validation and explicit owning-user predicates enforce scoped writes as the baseline, with tenant database context as an additional safeguard where a database runtime adapter is enabled, plus two-tenant PostgreSQL coverage. |
| One store fails after the other writes | High | One transaction and no counts until it commits. The operation has no undo after commit. |
| Concurrent use during incident cutover | High | Quiesce sign-in and refresh during the cutover. The command does not fence ongoing application traffic. |
| Legacy staff JWT has no session ID | High | Session-row deletion cannot revoke the token. Retire its trusted signing key during cutover; configured legacy grace may otherwise continue to admit it. |
| Portal disabled during revocation | Medium | Report the portal as disabled. If a deployment retains that store while disabled, revoke with the portal module enabled before putting portal traffic back into service. |

## Shipped implementation and coverage

Implementation #12967 merged as `6d3d00119143de05fcadbfc30cb97ea98d7aefb5` and includes:

1. Scoped bulk operations in the existing [staff](../../packages/core/src/modules/auth/services/authService.ts) and [customer](../../packages/core/src/modules/customer_accounts/services/customerSessionService.ts) services, composed by the [CLI command](../../packages/cli/src/lib/revoke-all-sessions.ts).
2. The [operator reference](../../apps/docs/docs/cli/auth-revoke-all-sessions.mdx) and [CLI tests](../../packages/cli/src/lib/__tests__/revoke-all-sessions.test.ts) for parsing, commit-only output, and a disabled portal module.
3. [PostgreSQL integration coverage](../../packages/core/src/__tests__/bulk-session-revocation.integration.test.ts) for tenant isolation, installation-wide revocation, expired and previously deleted rows, customer cutoffs, and rollback across both stores. No HTTP or UI paths were added.

These are references to shipped implementation and tests, not a claim that validation was rerun for this documentation correction.

## Final compliance report

The shipped implementation reuses the established CLI dispatcher, service registrations, owning-user tenant predicates (with tenant/maintenance database context as an additional safeguard where a database runtime adapter is enabled), and session stores. Implementation #12967 records its validation evidence. This specification correction changes no runtime, public contract, migration or deployment state and does not repeat the shipped implementation plan.

## Changelog

- 2026-12-17 — Specify explicit-scope incident-response session revocation for #12665.
- 2026-12-20 — Record shipped implementation #12967, link command/reference/coverage, and document the legacy staff JWT cutover limitation.
- 2026-12-23 — Qualify database execution context as conditional on an enabled database runtime adapter, with explicit owning-user predicates as the baseline isolation boundary.
