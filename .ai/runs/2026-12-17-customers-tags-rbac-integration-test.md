# Execution Plan: Customers TagsSection RBAC Browser Integration Test

## Goal

Add a browser-level Playwright integration test in `packages/core/src/modules/customers/__integration__/` verifying `TagsSection` RBAC gating on legacy `/backend/customers/people/{id}` and `/backend/customers/companies/{id}` detail pages (follow-up to #12876 / #12871).

## Scope

- Add `packages/core/src/modules/customers/__integration__/TC-CRM-12871-tags-section-rbac-gating.spec.ts`.
- Create self-contained fixtures (tagged person, tagged company, existing assignable tag, and four narrow non-superadmin roles via `createMinimalRoleUser`: no activities permissions, `customers.activities.view`-only, `customers.activities.manage`-only, and `customers.activities.view` + `customers.activities.manage`).
- Assert for the three restricted roles on both person and company detail pages: assigned tags render read-only, no tag input or edit affordances appear, and zero `GET /api/customers/tags` network requests are made.
- Assert for the permitted role (`customers.activities.view` + `customers.activities.manage`) on both pages: tag options load (`200`), assigning an existing tag, creating a new tag, and removing a tag all persist across page reloads.
- Delete every created fixture (tags, person, company, users, roles) in `finally`.

## Non-goals

- Do not modify application source code (`TagsSection.tsx` or API routes).
- Do not rely on seeded/demo roles or records.

## Implementation Plan

### Phase 1: Browser integration test implementation

- Write `packages/core/src/modules/customers/__integration__/TC-CRM-12871-tags-section-rbac-gating.spec.ts` using shared integration helpers (`createMinimalRoleUser`, `crmFixtures`, `apiRequest`, `getAuthToken`).
- Verify the spec with Playwright against a local ephemeral test app and ensure clean teardown.

### Phase 2: Validation and PR finalization

- Run the validation gate and `om-auto-review-pr --autofix`.
- Finalize PR labels, summary comment, mark ready, and post a reference comment on PR #12876.

## Risks

- Running Playwright requires a running app environment (ephemeral Docker or local dev/prod server).

## Progress

PR: #12954

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Browser integration test implementation

- [x] 1.1 Write `TC-CRM-12871-tags-section-rbac-gating.spec.ts` covering restricted and permitted RBAC roles on person and company detail pages — `75dbfdaa144`
- [x] 1.2 Run the Playwright spec against a live app instance and verify zero leaked fixtures — `75dbfdaa144`

### Phase 2: Validation and PR finalization

- [x] 2.1 Run validation gate and code review pass (`om-auto-review-pr`) — `75dbfdaa144`
