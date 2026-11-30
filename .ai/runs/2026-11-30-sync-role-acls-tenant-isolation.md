# Execution plan — sync-role-acls tenant isolation

Refs #10144 (Phase 0 follow-up), originating from closed #6950.

## Goal

Make `mercato auth sync-role-acls` resilient: one failing tenant must not abort the sync for the remaining tenants, and the portal half must no-op instead of throwing when `CustomerRole` is not registered in the EntityManager.

## Scope

- `packages/core/src/modules/auth/cli.ts` — `sync-role-acls` tenant loop: per-tenant try/catch, continue, failure summary, `process.exitCode = 1` when any tenant failed. Existing success output unchanged.
- `packages/core/src/modules/customer_accounts/lib/customerRoleAcls.ts` — `ensureDefaultCustomerRoleAcls` returns an empty result when `CustomerRole` metadata is not registered (reuses `isRegisteredModuleEntity`).
- Unit tests for both.

## Non-goals

- RBAC cache invalidation after the sync (open PR #11156 edits the same loop; keep this diff minimal so either rebases trivially).
- Changes to `customer_accounts sync-customer-role-acls` or `syncDefaultCustomerRoleAcls`.
- Transaction/rollback semantics per tenant beyond the existing flush behavior.

## Implementation Plan

### Phase 1: Tenant isolation and metadata guard

- 1.1 Wrap each tenant's sync in try/catch, collect failures, print a summary and set a non-zero exit code.
- 1.2 Return early from `ensureDefaultCustomerRoleAcls` when `CustomerRole` metadata is missing.
- 1.3 Unit tests: one tenant throws while another succeeds; missing metadata no-op.

## Risks

- Shared EntityManager across tenants: a failed flush may leave pending changes in the identity map. Mitigation: clear the EM after a failed tenant so the next tenant does not re-flush the broken unit of work.
- Overlap with PR #11156 in the same loop — kept to a wrapping change.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Tenant isolation and metadata guard

- [x] 1.1 Wrap each tenant's sync in try/catch, collect failures, print a summary and set a non-zero exit code — 1e4b1a6cac
- [x] 1.2 Return early from ensureDefaultCustomerRoleAcls when CustomerRole metadata is missing — 1e4b1a6cac
- [x] 1.3 Unit tests for tenant isolation and missing metadata no-op — 1e4b1a6cac
- [x] Post-review fix: report per-tenant failures through reportError — 3bc4e1733e
