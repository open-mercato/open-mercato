# Customer role assignment and deletion locking

## Problem

Issue #8736 identifies an authorization-state integrity race: staff role deletion counts active user-role links without serializing with assignment. A concurrent assignment can commit after that check, leaving a portal user holding a deleted role. Current RBAC excludes deleted roles, so this is an integrity and access-availability correction; no privilege escalation is claimed.

## Implementation

Reuse the existing staff-auth row-lock pattern inside `customer_accounts`. Every role assignment reads fresh live role rows with `PESSIMISTIC_WRITE` inside the transaction that persists the links. Multi-role lookups lock by ascending role ID. Deletion reads the same role under the same lock, then checks the default-role guard, optimistic version, and active holders before atomically soft-deleting the role and its ACL. Metadata and ACL writes also hold the lock through persistence, so a concurrent write checks the latest version before changing the aggregate.

Writers covered:

- Admin user creation and role updates.
- Company portal user role assignment.
- Invitation acceptance.
- Public signup's default role assignment.
- Example-account seeding (one transaction per account).

If assignment wins, deletion retains its existing assigned-user `400`. If deletion wins, a later explicit assignment retains its existing missing-role `400`. Invitation, signup and seeding continue to skip missing roles. An admin user update commits its profile changes and role links together once role validation succeeds. Events and cache invalidation happen after the transaction commits. Customer ACL cache reads and writes use their validated tenant explicitly, so public portal requests and staff mutations share the same tenant namespace. User and role invalidation accept an optional tenant override and otherwise inherit the ambient tenant. A versioned private cache key prevents pre-fix stale grants from surviving rollout.

## Migration & Backward Compatibility

No schema, migrations, dependencies, exported signatures, routes, startup commands or configuration change. Role creation now initializes its existing nullable updated_at version and returns the additive updatedAt field. List/detail and edit/delete/ACL guards consistently use created_at for historical null-version rows; successful writes replace that fallback with a normal updated_at version. Existing headerless callers remain supported. This enforces existing sequential guards when requests overlap. Seeding keeps its fixtures and inputs; only its persistence transaction is serialized with runtime role deletion. No operator or client migration is required.

## Validation

- Existing role-delete/default/optimistic-lock and tenant/organization-denial tests remain regression coverage.
- Unit regression pauses an assignment while deletion runs: deletion must wait and then refuse to delete the now-held role.
- `TC-PORTAL-011-role-deletion-race.spec.ts` uses a real PostgreSQL row lock and queues the admin assignment and deletion HTTP requests in both orders. It checks each `400`, the persisted role and links, and that a rejected assignment leaves the user's status and version intact. It creates and cleans its own role and user fixtures.
- Relevant admin-create/update, portal-role, invitation and signup unit suites verify preserved behavior and transaction rollback/error paths.

## Risks

Same-role writers now wait for each other. Multi-role locks use ID order; example seeding holds only one role per transaction. The change does not repair historical links to already-deleted roles. A PostgreSQL-backed integration environment is needed to execute the deterministic HTTP concurrency test.

## Changelog

- 2026-11-05: Implemented transaction-scoped fresh role locking across deletion and all assignment writers; added race regression coverage for #8736.

- 2026-11-07: Addressed QA follow-up #8846: initialize role versions and guard historical null versions consistently; added legacy guard units and self-contained two-actor browser/API stale-first-save, ACL/delete refusal and reload/retry coverage in TC-CACC-ROLE-INITIAL-VERSION-001.

- 2026-11-07: QA found that editing a role with no description sent a null rejected by the existing string-only API validator before optimistic locking ran. The role form now sends an empty string; the first-version browser suite also covers blank descriptions. API validation and persisted response shapes stay unchanged.

- 2026-11-07: Complex QA exposed a portal/staff cache-tenant mismatch that retained previous role grants after committed reassignment. Scoped ACL cache reads and invalidations explicitly, preserved ambient-context callers, and added real-cache unit plus cross-request integration coverage.

- 2026-12-13: Reconciled the lock with current signup, invitation, seeding, and role error-handling behavior on `main`. Role and ACL writes now serialize on the same row. Rejected admin assignments leave profile data intact, and portal assignment checks the target organization alongside its company link. The blank-description browser case exercises the current nullable API contract.

- 2026-12-17: Backported to `release/v0.10.x` onto its auth-org scoping (no selected-organization admin scope, portal role guard, or invitation ownership on that line). The blank-description browser variant is omitted there because the branch role validator still rejects a null description.
