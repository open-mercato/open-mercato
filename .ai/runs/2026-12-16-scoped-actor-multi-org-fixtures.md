# Execution Plan: Scoped Actor & Minimal Role Integration Fixtures

## Goal
Provide a shared integration test fixture (`scopedActorFixtures.ts`) for non-superadmin multi-organization actors and minimal-role users, an example integration test proving selected-org scoping, and additive QA/review rules preventing superadmin-only multi-org test blind spots.

## Scope
- `packages/core/src/helpers/integration/scopedActorFixtures.ts` (additive, no signature changes to existing helpers)
- `packages/core/src/helpers/integration/__tests__/scopedActorFixtures.test.ts`
- `packages/core/src/modules/customers/__integration__/TC-CRM-SCOPED-ACTOR-001.spec.ts`
- `.ai/qa/AGENTS.md`
- `.ai/skills/om-integration-tests/SKILL.md`
- `.ai/review-checklist.md`

## Non-goals
- Mass conversion of the 77 existing specs using `setUserAclVisibility`.
- Production code changes or bug fixes (#12730, #12736, #12739, #12740).
- Changes to pipeline labels, CI, or QA lanes.

## Risks
- Sentinel `POST /api/auth/feature-check` call must use `selectedOrgHeaders` and verify `ok: false` for a feature outside the granted list (`directory.organizations.manage`).
- Cleanup must be idempotent (`*IfExists`) and safe on partial setup failures.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

PR: #12749

### Phase 1: Scoped Actor & Minimal Role Fixtures

- [x] 1.1 Implement scopedActorFixtures.ts with createMinimalRoleUser, createMultiOrgAdmin, sentinel assertions, and cleanup — 54ac3c71611
- [x] 1.2 Add unit tests for scopedActorFixtures.ts — fac68cde656

### Phase 2: Reference Integration Test

- [x] 2.1 Add TC-CRM-SCOPED-ACTOR-001.spec.ts and verify locally — b5c146f5f70

### Phase 3: QA & Review Rules

- [x] 3.1 Update .ai/qa/AGENTS.md, .ai/skills/om-integration-tests/SKILL.md, and .ai/review-checklist.md, and run yarn agents:check-budget — d0f0bec253d
