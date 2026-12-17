# Bundle 5 (main-only): Platform, Auth, Encryption, CLI & Vite Security Fixes

## Goal

Bundle 5 still-open maintenance PRs targeting `main` (no backport labels) into one clean, verified, reviewed PR against `main`, then close the superseded PRs and complete 2-3 rounds of `om-auto-review-pr --autofix` + `om-auto-qa-pr`.

## Scope

Included open PRs (5 of 6 listed):
1. `#12688` — `fix(auth): restore the shared fallback quota (#10195)` (Closes `#10195`)
2. `#12935` — `fix(encryption): restore HTTP 503 for post-commit write failures (#12859)` (Closes `#12859`)
3. `#12936` — `fix(security): authorize command recovery (#12858)` (Closes `#12858`)
4. `#12937` — `fix(deps): patch Vite for Dependabot alert 630` (Vite `8.2.4` -> `8.2.6`, GHSA-p4f5-76q4-ffq7 / CVE-2026-140097)
5. `#12941` — `fix(cli): support an explicit production bind address (#10926)` (Closes `#10926`)

Skipped PR (1 of 6 listed):
- `#12967` — `feat(auth): revoke staff and customer sessions in bulk` — already `MERGED` on `main` (linked issue `#12665` is `CLOSED`; design-only spec PR `#12965` left untouched).

Backport check: none of the 5 included PRs or their linked issues (`#10195`, `#12859`, `#12858`, `#10926`) carry a `backport` label.

Non-goals:
- Do not modify design-system governance files.
- Do not touch spec PR `#12965`.
- Do not port scratch run files from superseded PRs.

## Implementation Plan

### Phase 1: Port the 5 open maintenance PRs
- 1.1 Port `#12688` (auth shared fallback quota + CLI fixture readiness + SPEC-030a update)
- 1.2 Port `#12935` (encryption post-commit HTTP 503 mapping)
- 1.3 Port `#12936` (command recovery authorization, reconciling cleanly with `9fc524a3b7` `undoable` parameter on `persistLog`)
- 1.4 Port `#12937` (Vite `8.2.4` -> `8.2.6` in `package.json` & `yarn.lock`, verifying lockfile & age gate)
- 1.5 Port `#12941` (CLI explicit production bind address `OM_SERVER_HOSTNAME`, `turbo.json`, docs & tests)

### Phase 2: Targeted validation and PR finalization
- 2.1 Run targeted builds, `yarn generate`, scoped typechecks, targeted Jest suites, Vite/lockfile checks, and diff hygiene checks
- 2.2 Update PR description (`Closes #...`, `Supersedes #...`), apply normalized labels + rationale comment, and close the 5 superseded PRs

### Phase 3: Review & QA rounds (2-3 full rounds)
- 3.1 Round 1: `om-auto-review-pr --autofix` + `om-auto-qa-pr` on port `3105`
- 3.2 Round 2: Re-review + autofix + re-QA on updated head
- 3.3 Round 3 (if needed): Re-review + re-QA until 0 Critical/High/Medium findings & QA PASS, then mark PR ready

## Risks

- `#12936` conflicts with `origin/main` commit `9fc524a3b7` in `packages/shared/src/lib/commands/command-bus.ts` (`persistLog` signature and `undoable` gating of `__redoInput`). Must preserve both the GDPR non-undoable suppression and the command-recovery metadata/authorization.
- `#12937` bumps `vite` and `rolldown` in `yarn.lock`; must verify `yarn install --immutable`, `yarn why vite`, `npm-minimal-age-gate.test.mjs`, and Storybook/Vite consumers.
- Shared GitHub REST API rate limits may constrain REST endpoints; prefer GraphQL queries where needed.

## Progress
PR: #12999

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Port the 5 open maintenance PRs

- [x] 1.1 Port #12688 (auth shared fallback quota and fixture readiness) — 927fcb12e6
- [x] 1.2 Port #12935 (encryption post-commit HTTP 503 mapping) — dd96156260
- [x] 1.3 Port #12936 (command recovery authorization reconciled with main) — 3543b4e839
- [x] 1.4 Port #12937 (Vite 8.2.6 Dependabot alert 630 patch) — f3929a97c9
- [x] 1.5 Port #12941 (CLI explicit production bind address OM_SERVER_HOSTNAME) — dd4de41097

### Phase 2: Targeted validation and PR finalization

- [x] 2.1 Run targeted builds, generation, typechecks, Jest suites, and Vite checks — c07c855df2
- [x] 2.2 Finalize PR body, apply labels, and close the 5 superseded PRs — 9c0e24b7a7

### Phase 3: Review and QA rounds

- [x] 3.1 Round 1: om-auto-review-pr (--autofix) and om-auto-qa-pr on port 3105 — ed6ed0ba79
- [x] 3.2 Round 2: Re-review (--autofix) and re-QA on updated head — 8e469b5b6d
- [x] 3.3 Round 3 / finalize ready PR and release lock — complete (Round 2 converged with 0 findings and QA PASS)

## Continuation audit — 2026-12-17 (PR #12999)

Owner: run `2c557fec-0dfe-4e75-bf95-2b6d531df471`; original observed head
`b3ea8f975959f5f510784e77d59e56bf3e185431`, target `main` at
`d511691ab8dc06d9d8aa9442a3becb0ba359f75c`.

The earlier Phase 3 checkboxes describe historical reports, not three verified
native passes at this head. Later QA explicitly reported PARTIAL (49 backend
tests, missing CLI prerequisite, unavailable screenshots). Completion remains
pending until the following evidence exists. No native approval or human QA
waiver is implied by any source-review verdict.

### Phase 4: Re-establish evidence and preserve scope

- [ ] 4.1 Audit exact-head reviews, hosted failures, and all source author/date/coauthor/source trailers; preserve all five ported changes.
- [ ] 4.2 Complete three substantive source review/autofix rounds at the resulting code head, with explicit inherited-finding disposition and raw reports.
- [ ] 4.3 Prove private dependencies and actual owned CLI/source/app/generated resolver paths before managed service mutation.

### Phase 5: Native QA and handoff

- [ ] 5.1 Prepare one managed CLI environment with disposable owned database, local Node24, all build gates on, 12GiB supported build heap and Cez heavy serialization.
- [ ] 5.2 Run three actual native QA rounds with fresh fixtures, exact-head proof, raw reports and screenshots: shared/identifier no-IP auth quota and readiness budget; encryption post-commit HTTP503/Retry-After; command recovery actor/mode/command/replay-source/org and snapshots/undoable gating; Vite/Rolldown smoke; opt-in hostname startup.
- [ ] 5.3 Publish one honest outcome/evidence, preserve human QA and CI gates, stop only owned resources, release exact owned lease last, and report to parent for acceptance.

Non-goals: no new feature, dependency, base push, PR merge, source reopening,
history rewrite, QA/CI waiver or native selfapproval. Excluded files remain auth
RBAC, record-lock/read helpers, privacy routes/tests, CRM, CSV/audit export and
policy/workflow governance. Coordinate any necessary cross-scope repair.
