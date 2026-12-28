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
- Runner: local, selected after checking the configured Compose candidates; no running app container was found.
- The authenticated fork contributor has no upstream push/triage permissions. Maintainers must assign upstream labels and perform gated review.
- The first `yarn build:packages` attempt could not start because this isolated worktree had no Yarn install state. An immutable, scripts-disabled restore using `hardlinks-global` failed in Yarn's Windows file-link operation while cloning `ts-jest` between unrelated Enterprise workspaces. Retrying with standard `classic` copying succeeded without lockfile changes.
- The configured gate then stopped at its first command: `yarn build:packages` failed with `[build:enterprise-channel-google-calendar] No entry points found!` on Windows (67 build tasks succeeded). That package has no diff against the base. The ordered remainder (`generate`, second package build, i18n checks, workspace typecheck/tests, and app build) was not run. This is a gate failure, not a passing full validation; resolving the unrelated build belongs to separate scope or validation on another supported host.
- The required automated PR review cannot acquire its upstream claim or start before current-head triage and human external-contributor acceptance. No self-approval or review verdict is claimed; the PR remains a draft.

## Validation evidence

- `yarn workspace @open-mercato/documents test --testMatch '**/__tests__/**/*.test.ts' --runInBand chromiumExecutablePath.test.ts pdfRenderer.test.ts exportRequestPolicy.test.ts --passWithNoTests=false`: 3 suites / 38 tests passed with the restored worktree dependencies, including 13 new resolver cases. The explicit matcher avoids Windows root-path discovery issues; the `.ts` pattern also avoids a shell pipe in the glob when using `yarn.cmd`.
- `node packages/documents/build.mjs`: Documents' 238 entries and the collaboration-server entry built successfully. The sandbox denied esbuild's directory traversal on the initial attempt; the authorized run outside the sandbox passed.
- Strict TypeScript 7.0.2 check of `lib/pdfRenderer.ts` and `chromiumExecutablePath.test.ts`: passed again using the complete worktree dependencies and Node/Jest types after restoration.
- Built-package smoke: imported `@open-mercato/documents/modules/documents/lib/pdfRenderer`, verified the resolver export, and resolved a trimmed configured path successfully.
- `git diff --check`: passed.
- Existing API scenario `TC-DOCUMENTS-006` covers export artifacts, unavailable Chromium, and viewer authorization. It was inspected but not run: neither a test-app descriptor nor a running Docker daemon is available. The extraction adds no HTTP or UI paths.
- Standalone harness assessment: evidence-only/no evaluation. This additive server helper changes no routing, discovery, generated facts, extension-point contract, or harness knowledge owner. Existing `OMH-234` continues to cover reuse of the installed Documents module; no harness or template change is needed for this extraction.

## Progress

PR: #14695

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared resolver

- [x] 1.1 Export the existing resolver, use it from document export, and add focused regression coverage and usage documentation. — 9f53407cde

### Phase 2: Validation and delivery

- [ ] 2.1 Run focused tests and package checks, attempt the configured validation gate, inspect compatibility and scope, and publish the PR with accurate validation evidence.
