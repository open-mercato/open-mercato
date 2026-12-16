# Execution Plan: Run guided-tours integration specs on an isolated app instance

- **Branch:** `fix/guided-tours-isolated-integration`
- **Base:** `main`
- **Engine:** `om-auto-create-pr` (steps: 7, `--loop`: no)
- **Related issues / PRs:** #12731 (open bug: allowlisted host cannot load People in iframe), #12748 (open PR adding `TC-GUIDED-TOURS-STANDALONE-003.spec.ts`)

## Goal

Run the guided-tours Playwright integration specs (`TC-GUIDED-TOURS-STANDALONE-001`, `TC-GUIDED-TOURS-STANDALONE-002`, `TC-GUIDED-TOURS-EMBED-001`) in CI against their own isolated app instance (`startIsolatedAppInstance`) with guided-tours env flags enabled, while keeping the shared CI instance and all other tests without guided tours enabled.

## Scope

- `packages/guided-tours/src/modules/guided_tours/__integration__/helpers/standaloneToggle.ts`: support an optional `baseUrl` parameter without changing behavior for callers that omit it.
- `packages/guided-tours/src/modules/guided_tours/__integration__/TC-GUIDED-TOURS-STANDALONE-001.spec.ts`: start/stop one isolated app instance with `GUIDED_TOUR_ENABLED=true`, route guided-tours/toggle API calls to `instance.baseUrl`, skip only when `isolatedAppInstanceUnavailableReason()` is non-null, and restore tenant toggle in `afterAll`.
- `packages/guided-tours/src/modules/guided_tours/__integration__/TC-GUIDED-TOURS-STANDALONE-002.spec.ts`: start/stop one isolated app instance with `GUIDED_TOUR_ENABLED=true`, route page navigation and API calls to `instance.baseUrl`, skip only when `isolatedAppInstanceUnavailableReason()` is non-null, and restore tenant toggle in `afterAll`.
- `packages/guided-tours/src/modules/guided_tours/__integration__/TC-GUIDED-TOURS-EMBED-001.spec.ts`: start/stop one isolated app instance with `GUIDED_TOUR_ENABLED=true`, `GUIDED_TOUR_EMBEDDED_ENABLED=true`, `GUIDED_TOUR_ALLOWED_ORIGINS=http://127.0.0.1:4173`, `GUIDED_TOUR_ANCHOR_TIMEOUT_MS=1000`, route page/API calls to `instance.baseUrl`, and mark only `#12731`-matching failures with `test.fail()`.
- `.ai/qa/AGENTS.md`: document that env-gated feature tests must use `startIsolatedAppInstance` instead of env-dependent `test.skip` and must not alter the shared CI instance's env.

## Non-goals

- No changes to `.github/workflows/ci.yml` or shared CI instance env.
- No fix for `#12731`.
- No changes to guided-tours production code.

## Implementation Plan

### Phase 1: Isolate guided-tours integration specs

- 1.1 Add optional `baseUrl` support to `standaloneToggle.ts`
- 1.2 Wire `TC-GUIDED-TOURS-STANDALONE-001` and `TC-GUIDED-TOURS-STANDALONE-002` to `startIsolatedAppInstance`
- 1.3 Wire `TC-GUIDED-TOURS-EMBED-001` to `startIsolatedAppInstance` and run ephemeral integration specs

### Phase 2: Documentation and verification

- 2.1 Document `startIsolatedAppInstance` guidance in `.ai/qa/AGENTS.md` and run `yarn agents:check-budget`
- 2.2 Run guided-tours unit tests and validation checks
- 2.3 Run `om-auto-review-pr` pass and finalize PR

## Risks

- `EMBED-001` may fail on cases affected by `#12731` (`frame-ancestors 'self'` blocking `/backend/customers/people` in iframe) or reveal new issues; only `#12731` symptoms may be marked `test.fail()`, any other failure must be reported without masking.
- `#12748` (`TC-GUIDED-TOURS-STANDALONE-003.spec.ts`) is currently open and unmerged; if merged before this PR lands, it will need to be wired as well.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Isolate guided-tours integration specs

- [ ] 1.1 Add optional baseUrl support to standaloneToggle.ts
- [ ] 1.2 Wire TC-GUIDED-TOURS-STANDALONE-001 and TC-GUIDED-TOURS-STANDALONE-002 to startIsolatedAppInstance
- [ ] 1.3 Wire TC-GUIDED-TOURS-EMBED-001 to startIsolatedAppInstance and run ephemeral integration specs

### Phase 2: Documentation and verification

- [ ] 2.1 Document startIsolatedAppInstance guidance in .ai/qa/AGENTS.md and run yarn agents:check-budget
- [ ] 2.2 Run guided-tours unit tests and validation checks
- [ ] 2.3 Run om-auto-review-pr pass and finalize PR
