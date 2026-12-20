# Execution Plan: Fix currencies host-contract boundary for organization scope

- **Date:** 2026-12-20
- **Slug:** `currencies-host-contract-org-scope`
- **Branch:** `fix/currencies-host-contract-org-scope`
- **Base:** `main`
- **Engine:** `om-auto-create-pr (steps: 3, --loop: no)`

## Goal

Restore the `currencies` module host-contract boundary (`no-cross-module-imports.test.ts`) broken on `main` by `#13109` by routing `GET /api/currencies/currencies` organization-scope authorization through the DI `organizationScopeService` host contract instead of importing `@open-mercato/core/modules/directory/utils/organizationScope` directly.

## Scope

- `packages/shared/src/lib/auth/principal-service.ts` — add optional additive `resolveAuthorizedOrganizationIdForRequest?` method to `OrganizationScopeService`.
- `packages/core/src/modules/directory/services/organizationScopeService.ts` — implement `resolveAuthorizedOrganizationIdForRequest` on `DefaultOrganizationScopeService`, delegating to `resolveAuthorizedOrganizationIdForRequest` in `directory/utils/organizationScope.ts`.
- `packages/core/src/modules/currencies/api/currencies/route.ts` — remove the direct `directory` import and resolve `organizationScopeService` from the request DI container (preserving exact 422 / 403 / `allowAllOrganizations` behavior).
- Unit tests in `packages/core/src/modules/directory/services/__tests__/organizationScopeService.test.ts` and `packages/core/src/modules/currencies/api/currencies/__tests__/list-pagination.test.ts` (plus `no-cross-module-imports.test.ts`).

### Non-goals

- Do not touch the `TC-CUR-13082` / `TC-SALES-13082` integration fixtures (already fixed in `#13484`) or `TC-CAT-001` (already fixed in `#13479`).
- Do not change currency authorization semantics, HTTP status codes, or `Set-Cookie` clearing behavior.

## Implementation Plan

### Phase 1: Expose host-contract method and remove direct cross-module import

- **Step 1.1:** Add optional `resolveAuthorizedOrganizationIdForRequest?` to `OrganizationScopeService` in `@open-mercato/shared` and implement it on `DefaultOrganizationScopeService` in `directory`.
- **Step 1.2:** Update `packages/core/src/modules/currencies/api/currencies/route.ts` to call `organizationScopeService.resolveAuthorizedOrganizationIdForRequest` via DI instead of importing from `directory`.
- **Step 1.3:** Add/update unit tests in `organizationScopeService.test.ts` and `currencies/api/currencies/__tests__/list-pagination.test.ts`, and verify `no-cross-module-imports.test.ts` passes.

## Risks

- Existing unit test mocks for `GET /api/currencies/currencies` (`list-pagination.test.ts`) mock `container.resolve` and must register `organizationScopeService` (matching `#11303`'s update to `exchange-rates/__tests__/list-pagination.test.ts`).
- `OrganizationScopeService` is a shared host contract (`packages/shared`); making the new method optional preserves backward compatibility for custom implementations and existing mocks.

## Progress

PR: #13485

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Expose host-contract method and remove direct cross-module import

- [x] 1.1 Add optional `resolveAuthorizedOrganizationIdForRequest` to `OrganizationScopeService` and `DefaultOrganizationScopeService` — 1082aecfcef
- [x] 1.2 Switch `GET /api/currencies/currencies` to resolve `organizationScopeService` via DI — 1082aecfcef
- [x] 1.3 Add/update unit tests and verify boundary + scoped validation — 1082aecfcef
