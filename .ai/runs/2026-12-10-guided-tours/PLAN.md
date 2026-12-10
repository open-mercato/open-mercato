# Execution plan — guided-tours

- **Date:** 2026-12-10
- **Branch:** `feat/guided-tours`
- **Source spec:** `.ai/specs/2026-12-10-guided-tours-module.md`
- **Prototype:** `.ai/prototypes/guided-tours/`
- **Engine:** om-auto-create-pr-loop (steps: 23, --loop: no — routed by step threshold 20)
PR: #12162
- **Mode:** Spec-implementation run

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Shared guided-tours anchor convention in @open-mercato/shared | dispatch | done | f6242f0ac2 |
| 1 | 1.2 | Generator discovery for tour-anchors.ts and guided-tours.ts | dispatch:capable | done | 609ea08694 |
| 1 | 1.3 | DataTable tourAnchor prop | dispatch | done | de256c0940 |
| 1 | 1.4 | Scaffold @open-mercato/guided-tours package and register module | dispatch:capable | done | f4ba30151b |
| 1 | 1.5 | Anchors in planner, workflows and customers | dispatch | done | 78e559a3da |
| 1 | 1.6 | Anchor coverage gate test | dispatch | done | 95d73f809a |
| 2 | 2.1 | Runtime config lib and GET /api/guided_tours/config | dispatch | done | 5ea0fa9ec0 |
| 2 | 2.2 | frame-ancestors wiring in next.config with template sync | dispatch | done | f0797a5617 |
| 2 | 2.3 | DOM anchor resolver and position tracker | group:A | done | 09b61ad97e |
| 2 | 2.4 | Spotlight overlay and tour popover | group:A | done | 76c208269c |
| 2 | 2.5 | Bootstrap injection widget with lazy runtime chunks | dispatch:capable | done | f862adad79 |
| 2 | 2.6 | om-guided-tour v1 protocol schemas and contract test | group:B | done | 4dfc8d1521 |
| 2 | 2.7 | Embedded postMessage driver | group:B | done | ecfebfacc1 |
| 2 | 2.8 | Embedded host fixture and Playwright integration tests | dispatch | done | 9f53fb17c0 |
| 2 | 2.9 | Embedded mode documentation | dispatch:cheap | done | eefdb40c11 |
| 3 | 3.1 | GuidedTourState entity and migration | dispatch | done | 279a9f4da4 |
| 3 | 3.2 | Tour state command, events, tours/states API and privacy | dispatch:capable | done | 3ac2dd58b3 |
| 3 | 3.3 | Setup: role features and standalone toggle seed | dispatch:cheap | done | c2b2192426 |
| 3 | 3.4 | Standalone tour engine and launchers | dispatch:capable | done | e2f28b2cb3 |
| 3 | 3.4-review-fix | Await guarded mutation bridge instead of unguarded saves | inline | done | fcb372c2ac |
| 3 | 3.5 | Help menu item and guided tours dialog | dispatch | done | 5c36710e2e |
| 3 | 3.6 | Reference tour workflows.first-run and coverage rule 4 | dispatch | done | c73ed336c6 |
| 3 | 3.7 | Standalone integration tests | dispatch | done | b5aa22e232 |
| 3 | 3.7-review-fix | Resume in-progress tour on page load | inline | done | 2a3c983845 |
| 3 | 3.8 | Standalone docs, UPGRADE_NOTES and spec changelog | dispatch:cheap | done | a484125ce5 |
| 2 | 2.2-review-fix | Allow guided-tours frame-ancestors dependency in create-app CSP test | inline | done | 6582efaf7f |
| 3 | 3.8-review-fix | Address om-auto-review-pr findings | inline | done | cb7488d26d |
| 3 | 3.8-ci-fix | Fix CI: module coupling, Dockerfile package manifest, explicit sort comparator | inline | done | see-git-log |
| 3 | 3.8-ci-fix-2 | Register anchor coverage gate as a repo-wide guard | inline | done | see-git-log |

### 3.4-review-fix Await guarded mutation bridge instead of unguarded saves
- Standalone saves must never bypass useGuardedMutation: replace the unguarded fallback with a deferred runner that waits for the StandaloneMutationBridge.

### 3.7-review-fix Resume in-progress tour on page load
- US-S3 requires a reload to resume at the saved step: the page-load launcher now resumes the most recently updated in-progress tour before considering auto-start; UI integration spec updated.

### 2.2-review-fix Allow guided-tours frame-ancestors dependency in create-app CSP test
- Final gate: packages/create-app/src/lib/application-csp.test.ts loads both next.config.ts files with an explicit dependency allowlist; add the new shared frame-ancestors import.

### 3.8-review-fix Address om-auto-review-pr findings
- CodeQL host fixture URL source, PUT requiredFeatures + malformed id, auto-resume without navigation, deferred mutation timeout, config org resolution, docs on build-time frame headers.

### 3.8-ci-fix Fix CI: module coupling, Dockerfile package manifest, explicit sort comparator
- check:module-coupling R1 (setup.ts imported the feature_toggles entity) → resolve the entity class from ORM metadata and skip when absent; Dockerfile copies packages/guided-tours/package.json in both install stages; serializeTourParams sort gets an explicit comparator (#3620 rule).

### 3.8-ci-fix-2 Register anchor coverage gate as a repo-wide guard
- The coverage gate reads other packages, so it must run unfiltered: add it to REPO_WIDE_GUARDS in scripts/repo-wide-guards.mjs.

## Goal

Ship the `guided_tours` module from the spec: a registered anchor contract, a lazy highlight runtime, the `om-guided-tour` v1 embedded protocol (same-site iframe), and standalone onboarding tours with per-user progress.

## Scope

- `packages/shared/src/lib/guided-tours/*` (anchor convention, route pattern, frame-ancestors helper)
- `packages/cli` generators (two new convention files)
- `packages/ui` `DataTable` (`tourAnchor` prop, additive)
- New package `packages/guided-tours` (module `guided_tours`)
- `packages/core` modules `planner`, `workflows`, `customers` (anchor attributes and `tour-anchors.ts` only; plus `guided-tours.ts` in `workflows`)
- `apps/mercato` (`modules.ts`, `next.config.ts`, `.env.example`) mirrored into `packages/create-app` template
- Docs under `apps/docs/docs/framework/guided-tours/`

## Non-goals

- Cross-site embedding (`SameSite=None` cookies) — follow-up spec.
- Portal (customer-facing) tours.
- No-code tour editor, analytics, session recording.
- New props on `Button`/other primitives (only `tourAnchorProps()` helper + `DataTable` prop).
- More than one reference tour.

## Risks

- No Docker/Postgres access in this environment: `yarn db:generate` and Playwright integration suites may not run locally; migrations are hand-written per AGENTS.md coding-agent exception, and integration tests are authored but may only run in CI. Recorded per checkpoint.
- No runnable browser (missing `libnspr4.so`, Playwright MCP denied): UI screenshots skipped; reason logged.
- Contract surfaces (anchor ids, protocol schemas, convention files, `DataTable` prop, ACL feature, events, API routes, DB table) are ADDITIVE-ONLY per `BACKWARD_COMPATIBILITY.md`.
- 23 Steps exceed the ~20-Step safety checkpoint: the run pauses for user review after ~20 consecutive Steps.

## External References

None (`--skill-url` not passed).

## Implementation Plan

Spec anchors: section names refer to `.ai/specs/2026-12-10-guided-tours-module.md`.

### Phase 1 — Anchor contract (no runtime)

#### 1.1 Shared guided-tours anchor convention in @open-mercato/shared
- Add `packages/shared/src/lib/guided-tours/{anchor,registry,tour-definition,route-pattern,frame-ancestors}.ts` (+ index export if the package uses one) per spec §Package layout and §Anchors in v1.
- `anchor.ts`: `TourAnchorId`, `TourAnchorParams` (flat `string|number`), `anchorIdSchema` (`^[a-z][a-z0-9_]*(\.[a-z0-9-]+){2,}$`), `tourAnchorProps(id, params?)` returning `{ 'data-tour', 'data-tour-params'? }` with stable sorted-key JSON, `parseTourParams`, `paramsMatch(requested, actual)` (subset).
- `registry.ts`: `defineTourAnchors([...])` with zod-validated `{ id, description, routes: string[], params?: Record<string,'string'|'number'>, deprecated?: { replacedBy, earliestRemoval } }`.
- `tour-definition.ts`: `defineGuidedTours([...])`, step schema (`key`, `anchor`, `route?`, `titleKey`, `bodyKey?`, `placement?`, `advanceOn: click|next|route{route}|event{event}`), tour schema (`id`, `version`, `titleKey`, `requiredFeatures`, `autoStart`, `steps`).
- `route-pattern.ts`: `matchRoutePattern(pattern, pathname)` with `:param` segments, `substituteRouteParams`.
- `frame-ancestors.ts`: `parseOriginList`, `resolveGuidedTourFrameAncestors(env)` per spec §Configuration (both flags true, exact origins, https required in production, wildcards rejected → throw `[internal]` error).
- Unit tests for all.

#### 1.2 Generator discovery for tour-anchors.ts and guided-tours.ts
- In `packages/cli/src/lib/generators`, discover `tour-anchors.ts` and `guided-tours.ts` per module following the `ai-tools` `resolveConventionFile` pattern; emit ephemeral `tour-anchors.generated.ts` and `guided-tours.generated.ts` (module id + imported definitions).
- Generator unit tests; update `packages/cli/AGENTS.md` convention list if it enumerates convention files.

#### 1.3 DataTable tourAnchor prop
- Add optional `tourAnchor?: { anchor: string; params?: (row: T) => Record<string, string|number> }` to `packages/ui/src/backend/DataTable.tsx`; spread `tourAnchorProps` on each body `TableRow` (incl. virtualised rows); default params `{ id: resolveDataTableRowId(row) }`.
- Unit test asserting attributes; note in `packages/ui/AGENTS.md` DataTable section.

#### 1.4 Scaffold @open-mercato/guided-tours package and register module
- Create `packages/guided-tours` mirroring an existing package module (e.g. `packages/webhooks` / `packages/scheduler`): `package.json`, build config, tsconfig, jest config, `src/modules/guided_tours/{index.ts,acl.ts}` (`guided_tours.view`), i18n stubs (`en`, `pl`, `de`, `es`), `AGENTS.md`/README.
- Register in `apps/mercato/src/modules.ts` and the create-app template module list; workspace wiring; `yarn generate` stays green.

#### 1.5 Anchors in planner, workflows and customers
- Add `tour-anchors.ts` to `planner`, `workflows`, `customers` with the spec §Anchors in v1 table (verify routes against the backend route manifest; adjust ids/routes to real pages).
- Add `data-tour`/`tourAnchorProps` attributes in the pages/components; use `DataTable` `tourAnchor` on `planner.rulesets.row`, `workflows.instances.row`, `workflows.definitions.row`, `customers.people.row`.

#### 1.6 Anchor coverage gate test
- `packages/guided-tours/src/modules/guided_tours/__tests__/anchor-coverage.test.ts` implementing rules 1–3 and 5 from spec §Coverage gate (rule 4 lands in 3.6).

### Phase 2 — Runtime core + embedded driver

#### 2.1 Runtime config lib and GET /api/guided_tours/config
- `lib/config.ts` (env parse/clamp, memoised, startup info log of effective frame-ancestors via `createLogger`), `api/config/route.ts` with `openApi`, `requireAuth`, `Cache-Control: private, no-store`, standalone flag = toggle (`featureTogglesService`, soft-resolved) AND `guided_tours.view` (wildcard-aware). Unit tests.

#### 2.2 frame-ancestors wiring in next.config with template sync
- Refactor `buildSecurityHeaders` per spec §Configuration; extend `apps/mercato/src/__tests__/frame-security-headers.test.ts`; add env keys to `.env.example`; `yarn template:sync:fix`.

#### 2.3 DOM anchor resolver and position tracker
- `runtime/core/resolver.ts` + `tracker.ts` per spec §Anchor resolution; jsdom tests (delayed element, params subset, invisible-only, timeout, cleanup).

#### 2.4 Spotlight overlay and tour popover
- `runtime/core/overlay.tsx` + `popover.tsx` + restricted markdown renderer per spec §Rendering (DS tokens, blocking modes, pulse, reduced motion, a11y, no focus steal). Component tests incl. listener cleanup.

#### 2.5 Bootstrap injection widget with lazy runtime chunks
- `widgets/injection-table.ts` → `backend:layout:footer`; `widgets/injection/guided-tours-bootstrap/widget.client.tsx` (renders null, fetches config via `apiCall`, dynamic `import()` of embedded/standalone runtime). Tests.

#### 2.6 om-guided-tour v1 protocol schemas and contract test
- `lib/protocol.ts` envelope + inbound/outbound strict schemas, error codes incl. `blocking_timeout`; package export `./protocol`; outbound PII contract test (acceptance #7).

#### 2.7 Embedded postMessage driver
- `runtime/embedded/{channel,router}.ts`: handshake/origin binding, all message types, routeChanged (pathname only), advanceOn click after default action, nav allowlist, 60 s blocking safety timeout, GT-E7 route-change rule, warn log for foreign origins. Unit tests with mocked `postMessage`.

#### 2.8 Embedded host fixture and Playwright integration tests
- Host fixture page + Playwright tests for acceptance 1–7 and 9 under the module `__integration__` per `.ai/qa/AGENTS.md`.

#### 2.9 Embedded mode documentation
- `apps/docs/docs/framework/guided-tours/embedded.mdx` (+ sidebar entry): protocol reference, config, same-site requirement, threat note.

### Phase 3 — Standalone tours

#### 3.1 GuidedTourState entity and migration
- `data/entities.ts` `GuidedTourState` (table `guided_tour_states`, columns + partial unique index per spec §Data Models), `data/validators.ts`, migration + snapshot (hand-written if `db:generate` cannot run).

#### 3.2 Tour state command, events, tours/states API and privacy
- `events.ts` (`createModuleEvents`), `commands/tour-state.ts` (`guided_tours.tour_state.save`, `undoable: false`, buildLog), `api/tours/route.ts`, `api/states/[tourId]/route.ts` with mutation guards + optimistic lock, `privacy.ts`/data-exit. Unit tests.

#### 3.3 Setup: role features and standalone toggle seed
- `setup.ts` `defaultRoleFeatures` (`guided_tours.view` for admin/employee) and idempotent global toggle `guided_tours.standalone` (default false). Test.

#### 3.4 Standalone tour engine and launchers
- `runtime/standalone/{engine,launchers}.tsx`: steps, advance conditions (click/next/route/event via `useAppEvent`), persistence via `useGuardedMutation` + lock header + most-advanced-wins 409 merge, `?tour=` and auto-start launchers, missing-anchor recovery state, mutual exclusion with embedded. Tests.

#### 3.5 Help menu item and guided tours dialog
- `menu:topbar:profile-dropdown` item, lazy `GuidedToursDialog` (status badges, Continue/Start/Restart, EmptyState, Esc + Cmd/Ctrl+Enter), i18n. Tests.

#### 3.6 Reference tour workflows.first-run and coverage rule 4
- `packages/core/src/modules/workflows/guided-tours.ts` reference tour + i18n keys; enable coverage rule 4 (clientBroadcast check).

#### 3.7 Standalone integration tests
- API + UI integration tests per spec §Integration test coverage (toggle off/on, list/feature filtering, upsert/409/422, cross-user, resume after reload).

#### 3.8 Standalone docs, UPGRADE_NOTES and spec changelog
- `standalone.mdx` + authoring guide, `UPGRADE_NOTES.md` entry, spec changelog entry.
