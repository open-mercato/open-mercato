# Execution plan: staff guards for optional dictionaries and planner (#9382, partial)

Refs #9382, Refs #10144

## Goal

Make every staff code path that touches the `dictionaries` or `planner` modules degrade gracefully when that peer module is disabled, so a later decision on relaxing `staff/index.ts` `requires` (maintainer question Q1 on #9382) is safe. Behavior with all modules enabled stays identical.

## Scope

- New `staff/lib/optionalModules.ts` helper: `isStaffOptionalPeerEnabled('planner' | 'dictionaries')` built on `hasEnabledModulesRegistry()` / `isModuleEnabled()` (treats peers as enabled when no registry is bootstrapped, matching existing callers such as `customers/search.ts`).
- Dictionaries: `seedSupportTicketCategories`, `seedStaffAddressTypes`, `seedStaffActivityTypes` no-op when disabled (guards the `setup.ts` seedDefaults/seedExamples paths); `findSupportCategoryDictionary` returns `null`, so ticket filing answers the existing translated 422 `categoryUnavailable` and routing-rule writes answer the existing 422 `support_category_not_found`.
- Planner: the module-scope `E.planner.planner_availability_rule` read in `commands/leave-requests.ts` moves to call time; leave-request accept skips creating planner unavailability rules and their side effects, and undo skips rule lookup/soft-delete when planner is disabled.

## Non-goals

- Changing `staff/index.ts` `requires` — waits for Q1.
- Moving the `PlannerAvailabilityRule` entity import out of staff (ownership finding B07).
- `staff/setup.ts` dashboards import (#9384, claimed elsewhere). `setup.ts` itself is untouched; the guards live in the seed functions it calls.
- Client-side dictionary UI in staff pages (backend pages call `/api/dictionaries`, which fails soft).

## Implementation Plan

### Phase 1: Guards and tests

- 1.1 Add the optional-peer helper and dictionaries guards.
- 1.2 Move the planner entity-id read to call time and guard planner side effects.
- 1.3 Unit tests for enabled/disabled behavior.

## Risks

- A leave request approved while planner is disabled has no availability rules; re-enabling planner does not backfill them (documented, acceptable for a disabled peer).
- Undo of an approval made while planner was enabled, run after planner is disabled, leaves the rules in place (they are unreachable while planner is off).

## Progress

PR: #11305

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Guards and tests

- [x] 1.1 Add the optional-peer helper and dictionaries guards — 0b899e23f2
- [x] 1.2 Move the planner entity-id read to call time and guard planner side effects — e0197e83d5
- [x] 1.3 Unit tests for enabled/disabled behavior — 816679cd8b
