# Execution plan — currencies host-contract decoupling

Refs #10144 (Phase 0 exit gate: "currencies shown working against host contracts with no core imports"), Refs #9678.

## Goal

`packages/core/src/modules/currencies` runtime source imports nothing from other core modules; it reaches the directory boundary only through the DI host contracts already declared in `@open-mercato/shared/lib/auth/principal-service`.

## Scope

- `commands/currencies.ts` — the non-superadmin create guard reads the `Organization` entity to prove the target organization exists (not soft-deleted) in the target tenant. Replace with `organizationHierarchyService.resolveAncestorIds({ tenantId, organizationId })` (returns `null` exactly when no live organization with that id exists in that tenant). Same 403, same ordering (before any write).
- `api/exchange-rates/route.ts` — `resolveOrganizationScopeForRequest` + `resolveOrganizationScopeFilter` from directory. Replace with `organizationScopeService.resolveForRequest({ auth, request })` (the Directory-owned DI seam; precedent `progress/api/requestScope.ts`) and a module-local pure helper that maps the scope to organization ids with identical semantics.
- Backend pages importing `@open-mercato/core/modules/currencies/extension-points` are self-imports, used the same way by other modules; leave them.
- Contract test `currencies/__tests__/no-cross-module-imports.test.ts` scanning non-test source for `@open-mercato/core/modules/<other>` and relative `../<other-module>` imports.

## Non-goals

- No new shared contract, no change to directory, no change to `module-decoupling.test.ts` (it covers disabled optional modules; currencies has no such scenario).
- No change to tests/integration helpers importing `core/__integration__` (test-only).
- Not touching open PRs #10015 / #11070.

## Implementation Plan

### Phase 1: Replace cross-module imports

- 1.1 Create guard via `organizationHierarchyService`; update command test mocks + add assertion.
- 1.2 Exchange-rates list scope via `organizationScopeService`; update route test container.

### Phase 2: Contract test and gates

- 2.1 Add no-cross-module-imports contract test.
- 2.2 Run `yarn check:module-coupling --fail` and confirm no new pairs.

## Risks

- DI seam missing (directory disabled) → `container.resolve` throws → request fails closed (before, the static import also required directory).
- Local Node is v26 (CI uses 24).

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Replace cross-module imports

- [x] 1.1 Create guard via organizationHierarchyService — 37f0758e77
- [x] 1.2 Exchange-rates list scope via organizationScopeService — 620ae1994f

### Phase 2: Contract test and gates

- [x] 2.1 Add no-cross-module-imports contract test — aa2798cd52
- [x] 2.2 Run module-coupling check — aa2798cd52 (no currencies pairs before or after; only the 3 unrelated pairs fixed by #11293)

- [x] Post-review fix: integration evidence TC-CUR-021 for the risk-high scoping paths — dc5047a99a
