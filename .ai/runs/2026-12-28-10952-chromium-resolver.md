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

## Progress

PR: #14695

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared resolver

- [x] 1.1 Export the existing resolver, use it from document export, and add focused regression coverage and usage documentation. — 9f53407cde

### Phase 2: Validation and delivery

- [ ] 2.1 Run focused tests and package checks, attempt the configured validation gate, inspect compatibility and scope, and publish the PR with accurate validation evidence.
