# Bulk staff and customer session revocation

## TLDR

Operators can end persisted staff and customer portal sessions with `mercato auth revoke-all-sessions` after signing-key rotation or during incident response. The command requires an explicit installation-wide or tenant scope and reports committed row counts.

## Overview and problem statement

Rotating signing keys invalidates tokens signed with retired keys. Persisted session tokens have their own lifetime. In particular, customer portal refresh looks up a token hash in `customer_user_sessions` independently of the JWT signing key. Today the platform services revoke staff and customer sessions a user at a time. [Issue #12665](https://github.com/open-mercato/open-mercato/issues/12665) asks for one operator action across both stores.

## Proposed solution and CLI contract

- `mercato auth revoke-all-sessions --tenant <uuid>` targets the owning user’s tenant across its organizations.
- `mercato auth revoke-all-sessions --all` targets the installation, including staff records with no tenant.
- Exactly one scope is required. Invalid UUIDs, repeated or conflicting scopes, and unknown arguments fail before session writes. Help uses the standard CLI dispatcher.
- On success, report the number of staff rows deleted and customer rows newly soft-deleted after commit. Counts include applicable expired rows. Rows previously soft-deleted by the portal retain their deletion timestamps.
- The portal store participates when the customer accounts module is enabled. Report zero and indicate when that module is disabled. A failure in a participating store aborts the operation.

## Architecture and data model

The existing CLI module dispatcher supplies the database execution context: tenant or maintenance according to the explicit arguments. Compose the participating services in the CLI package, so staff and customer identity modules continue to own their own data. Pass both services the same transaction manager.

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

## Risks and impact review

| Scenario | Severity | Mitigation and residual risk |
| --- | --- | --- |
| Scoped command affects a second tenant | High | Tenant UUID validation, explicit owning-user predicates, existing tenant database context, and two-tenant PostgreSQL coverage. |
| One store fails after the other writes | High | One transaction and no counts until it commits. The operation has no undo after commit. |
| Concurrent use during incident cutover | High | Quiesce sign-in and refresh during the cutover. The command does not fence ongoing application traffic. |
| Portal disabled during revocation | Medium | Report the portal as disabled. If a deployment retains that store while disabled, revoke with the portal module enabled before putting portal traffic back into service. |

## Implementation plan

1. Add scoped operations to the existing session services and compose the operator command in the CLI.
2. Add CLI reference and tests for parsing, commit-only output, and a disabled portal module.
3. Exercise the service operations in a disposable PostgreSQL database with both stores: tenant isolation, installation-wide revocation, expired and previously deleted rows, customer cutoffs, and a forced failure that rolls back both stores. No HTTP or UI paths are added.

## Final compliance report

The proposed design reuses the established CLI dispatcher, service registrations, tenant/maintenance context, and session stores. The implementation PR will carry exact-head validation for the paths above.

## Changelog

- 2026-12-17 — Specify explicit-scope incident-response session revocation for #12665.
