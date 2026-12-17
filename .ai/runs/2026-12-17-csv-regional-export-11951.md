# CSV regional export supersession

Status: in-progress
Engine: om-auto-create-pr (steps: 6, --loop: no)
Claim-Run: 2f627d0c-e4eb-45b2-b1eb-45c8e7a27056
Source: #11951 at 3dda0c1840fe73574b1b3968ff28a0e906664a88
Base: main at 50a0d1f9a195d3d162d103a164d59502fd1f9499

## Goal

Account for the complete corrected CSV source and its regional spreadsheet-opening requirement, preserving current comma exports and formula protection. Deliver a credited replacement only after three substantive review/autofix and three actual native headless API/browser export QA rounds.

## Grounding and scope

The source's net runtime change adds semicolons to quote triggers (87564e582332cbe3b389fcd7b64351c97850e550), with ordinary-value regression tests restored by fdaa5d1c8641bffe0c7161a311fed55e37223032. All source commits are authored by open-mercato-maintenance[bot]; their original identity/date and source SHAs will remain in carried commits. The earlier lossy 9ab36f2f25 implementation must not return.

Fresh main already contains stronger formula neutralization from ad518654ad (#12769) and newer column disambiguation from 1d1cb5ccb4 (#12554). Retain both. The advisory GHSA-2mrw-6pr3-c2p6 describes semicolon-based formula injection, explicitly without an Excel execution. #12491 concerns WMS imports and is not an export replacement. No covering open replacement was found.

Authorized design assumption: leave existing comma-delimited defaults and signatures compatible; add an explicit semicolon option to the shared serializer and audit-log export, using existing UI primitives and translated labels. Preserve current scoping, filters, redaction, and permissions. Do not equate RFC-style dialect round trips with execution in desktop Excel.

Non-goals: changing CSV import, default export dialect, formula-neutralization policy, unrelated modules, CLI/reset behavior, pipeline config/lockfile, dependencies or design-system governance.

## Implementation plan

### Phase 1: Grounding and compatible implementation

1. Record a focused API/compatibility spec and credit the corrected source's semicolon quoting without reversing main security fixes.
2. Add opt-in semicolon serialization, audit export query/UI/locales and focused unit/integration coverage.

### Phase 2: Verification and publication

3. Run scoped unit, strict types and lint checks; use current-head GitHub checks first for review validation.
4. Provision native managed disposable services and execute three actual headless native app/API/browser QA rounds, with fixtures cleaned and screenshots posted.
5. Run three substantive om-auto-review-pr --autofix passes, post evidence, and resolve findings.
6. Mark ready and supersede #11951 only after all intended behavior is verified; publish parent artifacts, stop owned processes and release claims.

## Risks

Quoted semicolons alone cannot preserve a comma table when opened using a semicolon separator. An explicit semicolon export supplies the correct dialect; desktop Excel execution remains a separately named evidence limitation unless actually run. Native environment failures, foreign claims, unavailable review/CI or permissions are reported as exact blockers, never waived. Source ownership was acquired atomically after historical recovery 7575703826 and released successors were verified.

## Progress

PR: #12976

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Grounding and compatible implementation

- [x] 1.1 Record spec and credit corrected source quoting — 2101a7c3fa, 1e4e775c34, 2aa9287ca4
- [x] 1.2 Implement opt-in regional export and regression coverage — 2aa9287ca4

### Phase 2: Verification and publication

- [x] 2.1 Run scoped validation — 943a6d50ae; 133 units, strict types, changed-file lint, native build/generate/build/app gate
- [x] 2.2 Complete three actual native live QA rounds — 943a6d50ae; [round 1](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7808190771), [round 2](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7808252476), [round 3](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7808257008)
- [x] 2.3 Complete three review/autofix passes — [source 1](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7806996407), [source 2](https://github.com/open-mercato/open-mercato/pull/12976#issuecomment-7807419388), [source 3](https://github.com/open-mercato/open-mercato/pull/12976#pullrequestreview-6392753859)
- [x] 2.4 Publish completion and clean services/claims — native services stopped and tracker evidence published; final exact-SHA claim release follows publication, with verified release recorded in the parent final artifacts

## Completion evidence and limits

- Runtime/test head: `943a6d50aef090135122cf94fa34f96940a5291e`; final documentation checkpoint does not change runtime.
- Native rounds each execute four real API/browser cases with fresh fixtures, English/Polish desktop and 390px screenshots, actual comma/semicolon downloads, quotes/CR/LF/Unicode, undoable filter and real self-only/denied/anonymous permissions. No static/unit/collection counts as live QA.
- First browser preflight exposed a page-vs-popup request listener in the test. The BrowserContext fix retained all assertions and timeouts. One wrapper SIGTERM after success was excluded and replaced with a clean run.
- Native Next type checking exhausted its default 8 GiB heap; the supported 12 GiB build setting passed without disabling any gate. Native owner-aware teardown removed the owned app/workers/database and restored test capture side effects.
- Actual resolver/source/generated/package paths are inside this isolated worktree. No shared generated artifacts were reverted. No developer data, real secrets, production dependencies, CLI/reset behavior, lockfile, common pipeline config or DS governance changed.
- Fresh main `9fc524a3b7bff2db8a359d0f629793d9a4190f1c` adds export-audit instrumentation. A read-only merge preview retains both it and this regional mode; no base merge was performed. Native execution is pinned to base50a0, so hosted CI must still verify the current combined main.
- This run publishes source COMMENT evidence, not native approval. Human review/QA and desktop Excel execution remain explicit follow-up checks on the replacement. No CI-green or universal spreadsheet autodetection claim is made.
- Tracker closure is credited supersession, preserving the original head branch. Ownership release is the final tracker operation after this checkpoint; the final parent report records the observed terminal comments/refs rather than treating this plan as proof of release.

## Phase 3: Bounded current-base CI follow-up (91b7e812)

Authorized continuation on existing PR #12976 at `3330f47051319a9fb7c23928f062f5157a875c58`; preserve credited commits, released predecessor claims and source #11951 branch. The test-local CSV parser is already fixed in that head and must not be duplicated. Retained pkarw assignment is an acknowledged handoff; this run owns a new atomic claim.

- [ ] 3.1 Verify the live head/base, complete claim history/reset and trust, exact failing CI logs, and upstream #13002 changes and passing jobs.
- [ ] 3.2 Merge the latest actual PR base into this isolated PR branch without rewriting history, retaining formula/header hardening, default comma, opt-in semicolon/BOM, five locales, permissions, export auditing and every parser assertion.
- [ ] 3.3 Review the final combined CSV diff and inherited findings; use exact-head hosted checks first and only scoped local fallback when unavailable. Rerun four current native cases if this continuation changes fixture/parser inputs; historical three QA rounds remain at `943a6d50ae`.
- [ ] 3.4 Publish exact-head source review, honest CI/QA limits and parent artifacts; stop owned resources and release only this run's exact claim last. CI follow-up is bounded to configured 40 minutes; pending CI is never a pass or merge authorization.

This continuation does not merge the PR, reopen #11951, change defaults/dependencies/workflows/governance, waive checks, grant independent approval or claim historical QA on a new head. The older completion evidence above remains attributed to its original revisions.
