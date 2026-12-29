# Export the shared Chromium executable resolver

Source issue: https://github.com/open-mercato/open-mercato/issues/10952#issuecomment-8151505400

## Goal

Let other modules resolve Chromium through the same public PDF-renderer helper used by document export.

## Scope

Move the existing executable resolver and private common-path list into `documents/lib/pdfRenderer.ts`, import the resolver in the existing export route, and cover environment precedence, whitespace, path probing, and unavailable runtimes with focused tests. Document the additive export for module authors.

Non-goals: changing renderer arguments, runtime detection, supported paths, PDF limits, permissions, dependencies, storage, privacy classifications, or export responses. The existing Documents spec already defines PDF export; this small extraction does not require a separate architectural spec. Existing `privacy.ts` and `data-exit.ts` declarations remain applicable because the helper reads runtime configuration and introduces no stored or subject data.

## Implementation Plan

### Phase 1: Shared resolver

1.1 Export the existing resolver, use it from document export, and add focused regression coverage and usage documentation.

### Phase 2: Validation and delivery

2.1 Run focused tests and package checks, attempt the configured validation gate, inspect compatibility and scope, and publish the PR with accurate validation evidence.

## Risks

- Preserve environment-variable precedence, trimming, common-path order, and the route's existing 503 response when Chromium is unavailable.
- Runner: Docker / Linux for resumed validation, with immutable dependencies and an isolated workspace at code revision `871ac5942cbde7f3265e6ae3a333150ccc9d7a72`.
- The authenticated fork contributor has no upstream push/triage permissions. Maintainers must assign upstream labels and perform gated review.
- The earlier Windows-only Google Calendar build blocker is resolved by Linux validation: both full package builds passed.
- The global typecheck remains incomplete: the unchanged `core` package reached the isolated runner's 6 GiB RAM limit. Limiting compiler parallelism did not resolve that resource constraint; no passing workspace typecheck is claimed.
- The full workspace test command failed its unchanged CLI module-facts CPU budget (148 seconds against a 90-second limit), after 50 successful tasks. The isolated CLI guard passed all 430 tests. This does not turn the failed full run into a passing gate.
- The default application build was interrupted after sustained memory pressure exhausted RAM and swap. The additional CI-style build (`OM_SKIP_NEXT_BUILD_TYPECHECK=1 yarn build:app`, as in the repository's CI workflow) then exited 129 after the kernel OOM-killed its process at 6.5 GiB RAM plus 2 GiB swap. This is a confirmed runner resource failure, not a passing app build or typecheck.
- The required automated PR review cannot acquire its upstream claim or start before current-head triage and human external-contributor acceptance. No self-approval or review verdict is claimed; the PR remains a draft.

## Validation evidence

- `yarn workspace @open-mercato/documents test`: 171 suites / 1,326 tests passed; 3 suites / 10 tests skipped under their existing environment gates. The 3 focused Chromium/export suites also passed separately (38 tests, including 13 new resolver cases).
- Configured gate stages 1-6 passed in order: `build:packages` (135/135 tasks), `generate`, second `build:packages` (135/135 tasks), `i18n:check-sync`, `i18n:check-values --baseline`, and `i18n:check-usage`. Generation left tracked source unchanged.
- Strict TypeScript 7.0.2 check of `lib/pdfRenderer.ts` and `chromiumExecutablePath.test.ts`: passed during the earlier focused validation.
- Built-package smoke: imported `@open-mercato/documents/modules/documents/lib/pdfRenderer`, resolved system Chromium, and rendered a valid 9,197-byte PDF through the real shared renderer with the browser sandbox enabled.
- `yarn workspace @open-mercato/cli test --runInBand src/lib/generators/__tests__/module-facts.bc-guard.test.ts`: 430 tests passed in isolation after the full-run CPU-budget failure.
- `git diff --check`: passed.
- Existing API scenario `TC-DOCUMENTS-006` covers export artifacts, unavailable Chromium, and viewer authorization. It was not run: the required application build failed under the available memory budget, so there are no prebuilt artifacts for the managed ephemeral runner. The extraction adds no HTTP or UI paths; the real-renderer PDF smoke is separate from an HTTP integration pass.
- Standalone harness assessment: evidence-only/no evaluation. This additive server helper changes no routing, discovery, generated facts, extension-point contract, or harness knowledge owner. Existing `OMH-234` continues to cover reuse of the installed Documents module; no harness or template change is needed for this extraction.

## Progress

PR: #14695

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared resolver

- [x] 1.1 Export the existing resolver, use it from document export, and add focused regression coverage and usage documentation. — 9f53407cde

### Phase 2: Validation and delivery

- [ ] 2.1 Run focused tests and package checks, attempt the configured validation gate, inspect compatibility and scope, and publish the PR with accurate validation evidence.

Author implementation and focused validation are complete. Remaining completion gates: rerun the full workspace gate and managed export integration on a runner with sufficient memory, then obtain current-head triage, human external-contributor acceptance, and the required independent review. The PR remains a draft with `Status: in-progress`; no global green gate, HTTP integration pass, or review approval is claimed.
