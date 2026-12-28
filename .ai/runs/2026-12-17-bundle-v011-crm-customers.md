# Execution Plan — Bundle 2 (v0.11.x): CRM & Customers

## Goal

Consolidate the 6 still-open `backport release/v0.11.x` CRM & Customers bug/security/test PRs onto current `main` in one clean bundled PR, resolving all outstanding review findings and blockers, transferring `backport release/v0.11.x`, closing superseded PRs after verification, and completing 2-3 full `om-auto-review-pr --autofix` + `om-auto-qa-pr` rounds on port `3102`.

## Scope

### Included PRs (6 of 7; #12904 skipped — already merged at `a37dee842e` with backport #12979)
1. **#12878** — Enforce deal reopen permission on generic deal updates and closure undo (`Closes #11498`, `security`).
   - Resolves `@haxiorz` blocker on `upgrade-notes/security-exceptions/2026-12-16-deal-reopen-authorization.md` (`waiver_by: "@pkarw"`, covering source PR and `release/v0.11.x` backport).
   - Preserves scope-guard-before-lookup undo fix and localized 404 from `6461468`.
   - Captures matched pre-change vs post-change SQL statement counts for generic status update and reopening.
2. **#12894** — Preserve task titles from activity composer (`Closes #11805`).
   - Preserves Unicode surrogate-boundary truncation fix (`7834971`).
3. **#12899** — Save person and deal edits in All organizations (`Closes #11000`).
   - Preserves `updatedAt` refresh on person custom-field saves and restricted-actor foreign deal test (`7870142`).
4. **#12910** — Translate CRM conflict field labels (`Closes #11596`).
   - Ports `record_locks` field label resolver, 5 customer locale catalogs, and `scripts/i18n-values-allowlist.json` entries.
5. **#12911** — Keep Polish close date filter actions visible (`Closes #11463`).
   - Resolves `changes-requested` Major finding: adds committed Playwright browser layout regression `packages/core/src/modules/customers/__integration__/TC-CRM-11463-close-date-filter-polish-layout.spec.ts` asserting Clear/Cancel/Apply containment and non-overlap in Polish at narrow and desktop widths.
6. **#12926** — Keep calendar scope regression compatible with view resets (`Refs #12726`).
   - Resolves `@haxiorz` Major finding (`6391835871`): restores the latched `agendaViewInUrl` approach (`ab06443a` + pre-switch `observeAgendaUrl()`) so `main` keeps its pre-click Agenda persistence check while `release/v0.11.x` cleanly reselects Agenda.

### Non-goals
- Do not re-port `#12904` (already merged into `main`).
- Do not modify design-system governance files, versions, or released `CHANGELOG.md` entries.
- Do not push to `main` or `release/v0.11.x`, never force-push, never merge PRs.

## Implementation Plan

### Phase 1: Plan & Draft PR
- 1.1 Commit execution plan and open bare draft PR to reserve PR number.

### Phase 2: Port PRs & Resolve Review Findings
- 2.1 Port #12878 (deal reopen permission, security exception waiver by `@pkarw`, upgrade note, spec, unit & integration tests).
- 2.2 Port #12894 (activity composer task titles + Unicode boundary tests).
- 2.3 Port #12899 (person & deal edits in All organizations + optimistic-lock & restricted-actor tests).
- 2.4 Port #12910 (CRM conflict field labels across 5 locales + allowlist + record_locks tests).
- 2.5 Port #12911 (Polish close-date filter footer layout + committed Playwright layout regression `TC-CRM-11463-close-date-filter-polish-layout.spec.ts`).
- 2.6 Port #12926 (latched calendar scope regression compatible with `main` persistence & `release/v0.11.x` view resets).

### Phase 3: Validation & PR Finalization
- 3.1 Run targeted Jest, i18n (`check-sync`, `check-values --baseline`, `check-usage`), and scoped TypeScript checks.
- 3.2 Refresh PR body, apply normalized labels (including `backport release/v0.11.x`) + label rationale comment, and close the 6 superseded PRs.

### Phase 4: Review & Headless QA Rounds (Port 3102)
- 4.1 Round 1: `om-auto-review-pr --autofix` + headless QA on port `3102` (including SQL statement-count baseline vs post-change check & UI screenshots).
- 4.2 Round 2: re-review + autofix + re-QA on updated head (plus Round 3 if Round 2 changes code or finds issues).
- 4.3 Flip PR ready, remove `in-progress`, stop all started processes, and report completion.

## Risks
- `TC-CRM-4330` and `TC-CRM-11000` rely on a live app + Postgres + seeded fixtures on port `3102`; ensure clean teardown of all test fixtures and server/browser PIDs.
- Emergency Security Exception for `#11498` requires `@pkarw` named waiver in the exception record and `security` label on the PR.

## Progress

PR: #12982

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Plan & Draft PR

- [x] 1.1 Commit execution plan and open draft PR — 4db74a4af6

### Phase 2: Port PRs & Resolve Review Findings

- [x] 2.1 Port #12878 (deal reopen authorization + security exception waiver) — a88213cb4a
- [x] 2.2 Port #12894 (preserve task titles from activity composer) — d3c8c1f173
- [x] 2.3 Port #12899 (save person and deal edits in All organizations) — ba9b0775ba
- [x] 2.4 Port #12910 (translate CRM conflict field labels) — df068eafa7
- [x] 2.5 Port #12911 (Polish close-date filter actions + browser layout regression) — 01d77eeea7
- [x] 2.6 Port #12926 (latched calendar scope regression preserving main persistence check) — d7aa428be0

### Phase 3: Validation & PR Finalization

- [x] 3.1 Run targeted Jest, i18n, and TypeScript validation — 6e2ed1e981
- [x] 3.2 Finalize PR body, labels, and close superseded PRs — 6e2ed1e981

### Phase 4: Review & Headless QA Rounds (Port 3102)

- [x] 4.1 Complete Round 1 review + autofix + headless QA on port 3102 — 886d5d323c
- [x] 4.2 Complete Round 2 (and Round 3 if needed) review + autofix + headless QA — a56527322c
- [x] 4.3 Flip PR ready, clean up processes, and report completion
