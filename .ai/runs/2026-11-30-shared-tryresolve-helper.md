# Execution plan — shared `tryResolve` helper

Refs #10144

## Goal

Add one shared, typed `tryResolve` in `@open-mercato/shared/lib/di/tryResolve` and turn the 12 per-module `lib/tryResolve.ts` copies into thin bridges to it.

## Scope

- New `packages/shared/src/lib/di/tryResolve.ts` and unit tests.
- Bridge the 12 `lib/tryResolve.ts` copies (availability, catalog, entities, eudr, inbox_ops, staff, translations, warranty_claims, wms, workflows, search, webhooks). Keep the files and their exported signatures.
- Update `packages/core/AGENTS.md` (Cross-Module Coupling) and `packages/shared/AGENTS.md` (lib table).

## Non-goals

- The ~43 inline `tryResolve*` definitions (listed in the PR body as follow-ups).
- Call-site rewrites; files under open PRs #11304, #11301, #11300, #9382, currencies.

## Semantics

Two families on main: 9 copies swallow every error (incl. construction errors); 3 (entities, workflows, webhooks) use `allowUnregistered: true` and let construction errors propagate. The shared helper uses the safer family: `allowUnregistered: true`, and swallows only an `AwilixResolutionError` for the requested name itself (custom resolvers that ignore the option). Construction errors and missing nested dependencies propagate. Outcome: only entities, workflows and webhooks are bridged. The 8 swallow-all core copies (availability, catalog, eudr, inbox_ops, staff, translations, warranty_claims, wms) and search (swallow-all, returns `null`) are kept unchanged: bridging them made ~30 existing tests fail because their mocks/resolvers throw generic errors to mean "absent", so their semantics genuinely differ. Migrating them needs a per-module decision (follow-up).

## Risks

- Swallow-all modules now surface construction errors of present peers (intended); tests with mocks that throw generic errors may need adjusting.

## Implementation Plan

### Phase 1: Shared helper
- 1.1 Add `lib/di/tryResolve.ts` with unit tests

### Phase 2: Bridges
- 2.1 Re-export the shared helper from the 12 module copies
- 2.2 Run affected module tests and typecheck

### Phase 3: Docs
- 3.1 Update core and shared AGENTS.md within budget

## Progress

PR: #11312

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared helper

- [x] 1.1 Add lib/di/tryResolve.ts with unit tests — 43bee11254

### Phase 2: Bridges

- [x] 2.1 Re-export the shared helper from the 12 module copies — c5bcadf313
- [x] 2.2 Run affected module tests and typecheck — c5bcadf313

### Phase 3: Docs

- [x] 3.1 Update core and shared AGENTS.md within budget — 942b50b24a
