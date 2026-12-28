# Execution Plan: Run guided-tours integration specs on an isolated app instance

- **Branch:** `fix/guided-tours-isolated-integration`
- **Base:** `main`
- **Engine:** `om-auto-create-pr` (steps: 7, `--loop`: no)
- **Related issues / PRs:** #12731 (allowlisted host could not load People in iframe; fixed by #12644, merged), #12748 (merged; added `TC-GUIDED-TOURS-STANDALONE-003.spec.ts`)

## Goal

Run the guided-tours Playwright integration specs (`TC-GUIDED-TOURS-STANDALONE-001`, `TC-GUIDED-TOURS-STANDALONE-002`, `TC-GUIDED-TOURS-EMBED-001`) in CI against their own isolated app instance (`startIsolatedAppInstance`) with guided-tours env flags enabled, while keeping the shared CI instance and all other tests without guided tours enabled.

## Scope

- `packages/guided-tours/src/modules/guided_tours/__integration__/helpers/standaloneToggle.ts`: support an optional `baseUrl` parameter without changing behavior for callers that omit it.
- `packages/guided-tours/src/modules/guided_tours/__integration__/TC-GUIDED-TOURS-STANDALONE-001.spec.ts`: start/stop one isolated app instance with `GUIDED_TOUR_ENABLED=true`, route guided-tours/toggle API calls to `instance.baseUrl`, skip only when `isolatedAppInstanceUnavailableReason()` is non-null, and restore tenant toggle in `afterAll`.
- `packages/guided-tours/src/modules/guided_tours/__integration__/TC-GUIDED-TOURS-STANDALONE-002.spec.ts`: start/stop one isolated app instance with `GUIDED_TOUR_ENABLED=true`, route page navigation and API calls to `instance.baseUrl`, skip only when `isolatedAppInstanceUnavailableReason()` is non-null, and restore tenant toggle in `afterAll`.
- `packages/guided-tours/src/modules/guided_tours/__integration__/TC-GUIDED-TOURS-STANDALONE-003.spec.ts`: same isolated-instance wiring (spec arrived from #12748).
- `packages/guided-tours/src/modules/guided_tours/__integration__/TC-GUIDED-TOURS-EMBED-001.spec.ts`: start/stop one isolated app instance with `GUIDED_TOUR_ENABLED=true`, `GUIDED_TOUR_EMBEDDED_ENABLED=true`, `GUIDED_TOUR_ALLOWED_ORIGINS=<allowlisted host server origin>`, `GUIDED_TOUR_ANCHOR_TIMEOUT_MS=1000`; serve the host fixture from real loopback HTTP servers (allowlisted + foreign) because Chromium Local Network Access blocks `page.route` hosts from framing loopback; no `test.fail()` (scope change: wait for #12644 instead); assert a non-allowlisted origin cannot frame the app.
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

- Resolved: `EMBED-001` waited for #12644 (no `test.fail()`). After it landed the frame was still blocked by Chromium Local Network Access (`net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS`) because the host page came from `page.route`; fixed in the fixture only, per owner decision.
- Resolved: #12748 merged; `STANDALONE-003` wired.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Isolate guided-tours integration specs

- [x] 1.1 Add optional baseUrl support to standaloneToggle.ts — 2b2d58b
- [x] 1.2 Wire TC-GUIDED-TOURS-STANDALONE-001 and TC-GUIDED-TOURS-STANDALONE-002 to startIsolatedAppInstance — 7056d63, a2d4357, 5ffc2c7
- [x] 1.3 Wire TC-GUIDED-TOURS-EMBED-001 to startIsolatedAppInstance and run ephemeral integration specs — 9fe7ef2, 06be9c1

### Phase 2: Documentation and verification

- [x] 2.1 Document startIsolatedAppInstance guidance in .ai/qa/AGENTS.md and run yarn agents:check-budget — fd872d7
- [x] 2.2 Run guided-tours unit tests and validation checks — 224/224 unit, typecheck, eslint, TC-GUIDED-TOURS 22/22
- [x] 2.3 Run om-auto-review-pr pass and finalize PR — review findings fixed in the follow-up commit
