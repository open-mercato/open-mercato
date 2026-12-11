# Execution Plan: Split `BACKWARD_COMPATIBILITY.md` History into Fragments & Add Fast CI Guard

**Engine:** `om-auto-create-pr` (`steps: 7, --loop: no`)

## Goal

Eliminate recurring `create-app` context-budget CI breakages and merge-conflict hotspots on `BACKWARD_COMPATIBILITY.md` by making `BACKWARD_COMPATIBILITY.md` a static contract-only document (~42 KB), moving all historical dated entries and future Emergency Security Exceptions into per-PR fragment files under `upgrade-notes/security-exceptions/` (alongside `upgrade-notes/compatibility-records/`), enforcing structure and a byte ceiling in a 1-second CI check, and removing the brittle `<= 4096 B` unused-budget floor on `BACKWARD_COMPATIBILITY.md` in `packages/create-app` tests.

## Scope

### In scope
- Extract the 58 trailing dated entries (lines 391–659) from `BACKWARD_COMPATIBILITY.md` into `upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md` with preserved heading anchors and resolved relative links.
- Remove the manual bullet list under `## Change Records` in `BACKWARD_COMPATIBILITY.md` and point to `upgrade-notes/compatibility-records/` and `upgrade-notes/security-exceptions/`.
- Update `Emergency Security Exception` step 4 in `BACKWARD_COMPATIBILITY.md` to require per-PR files in `upgrade-notes/security-exceptions/{YYYY-MM-DD}-{slug}.md` instead of appending to `BACKWARD_COMPATIBILITY.md`.
- Update the 5 existing anchored references in the repository that pointed to dated headings in `BACKWARD_COMPATIBILITY.md`.
- Extend `scripts/check-upgrade-notes-fragments.mjs` (which runs early in `.github/workflows/ci.yml`) and its test suite (`scripts/__tests__/check-upgrade-notes-fragments.test.mjs`) to:
  - Validate `upgrade-notes/security-exceptions/*.md` filenames, frontmatter (`surface`, `classification` required on non-legacy records), and `## ` headings.
  - Protect `upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md` against direct edits in feature/fix PRs.
  - Reject trailing dated/issue `## ` headings or manual bullet index entries under `## Change Records` in `BACKWARD_COMPATIBILITY.md`.
  - Enforce a hard byte ceiling (`48_000` B) on `BACKWARD_COMPATIBILITY.md` in <1 second at CI start.
  - Verify all markdown links/anchors in `upgrade-notes/security-exceptions/` and `BACKWARD_COMPATIBILITY.md`.
- Recalibrate `maxTotalContextBytes` in `packages/create-app/agentic/shared/ai/harness/cases.json` for the slimmed `BACKWARD_COMPATIBILITY.md` (~23 KB smaller) and remove the tight `<= 4096 B` unused total-budget floor from `packages/create-app/src/lib/compatibility-context-budget.test.ts` and `packages/create-app/src/lib/markdown-language-context-budget.test.ts` while retaining upper ceilings and historical passkey verification coverage.
- Update repo-local docs/skills/checklists: `UPGRADE_NOTES.md`, `.ai/skills/om-pre-implement-spec/SKILL.md`, `.ai/review-checklist.md`, `.ai/skills/om-auto-update-changelog/SKILL.md`, `.ai/lessons/check-pending-compatibility-disclosures-as-a-union.md`.

### Non-goals
- No runtime code, API, DB schema, or public contract semantics changes.
- No changes to upstream `open-mercato/skills` (verified product-agnostic with 0 Open Mercato-specific `BACKWARD_COMPATIBILITY.md` append assumptions).
- No changes to `initialBytes` / `maxInitialContextBytes` caps or standalone example-root caps in `packages/create-app`.

## Implementation Plan

### Phase 1: Extract Dated Entries & Update Contract Layout
- **Step 1.1:** Extract all trailing dated sections from `BACKWARD_COMPATIBILITY.md` into `upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md` (normalizing relative links), remove the manual bullet index under `## Change Records`, and update `Emergency Security Exception` step 4 in `BACKWARD_COMPATIBILITY.md`.
- **Step 1.2:** Redirect the 5 existing anchored links in specs and upgrade notes (`2026-10-31-issue-3805-direct-tool-mutation-approval.md`, `2026-11-14-mcp-http-session-required-no-fallback.md`, `2026-06-26-agent-attachments-and-artifacts.md`, `upgrade-notes/unreleased/0000-bootstrap-from-0.10.0.md`, `upgrade-notes/versions/0.9.0-to-0.10.0.md`) to `upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md`.

### Phase 2: Fast 1-Second CI Guard & Unit Tests
- **Step 2.1:** Extend `scripts/check-upgrade-notes-fragments.mjs` with `upgrade-notes/security-exceptions/` validation, `0000-legacy-security-exceptions.md` edit protection, bootstrap detection (`upgrade-notes/security-exceptions` absent on base), and `BACKWARD_COMPATIBILITY.md` structural + 48 KB byte-ceiling checks.
- **Step 2.2:** Expand `scripts/__tests__/check-upgrade-notes-fragments.test.mjs` (and check `scripts/__tests__/resolve-ci-scope.test.ts`) to cover every new validation rule, bootstrap vs post-bootstrap diff protection, and markdown link/anchor resolution across `upgrade-notes/security-exceptions/` and `BACKWARD_COMPATIBILITY.md`.

### Phase 3: Standalone Harness Budgets & Repo-Local Docs/Skills
- **Step 3.1:** Recalibrate `maxTotalContextBytes` in `packages/create-app/agentic/shared/ai/harness/cases.json` for affected compatibility cases, remove the tight `<= 4096 B` unused-total-budget floor from `compatibility-context-budget.test.ts` and `markdown-language-context-budget.test.ts` (keeping upper ceilings), and point the historical passkey integrity test in `markdown-language-context-budget.test.ts` to `upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md`.
- **Step 3.2:** Update `UPGRADE_NOTES.md`, `.ai/skills/om-pre-implement-spec/SKILL.md`, `.ai/review-checklist.md`, `.ai/skills/om-auto-update-changelog/SKILL.md`, and `.ai/lessons/check-pending-compatibility-disclosures-as-a-union.md`.
- **Step 3.3:** Run validation gate (`node scripts/check-upgrade-notes-fragments.mjs`, `node --test scripts/__tests__/check-upgrade-notes-fragments.test.mjs`, `yarn agents:check-budget`, `yarn workspace create-mercato-app test`, and full configured validation commands).

## Risks
- **Bootstrap guard on `UPGRADE_NOTES.md` and `upgrade-notes/versions/0.9.0-to-0.10.0.md`:** `check-upgrade-notes-fragments.mjs` currently blocks direct edits to those files when `upgrade-notes/versions/` exists on base. Mitigated cleanly by mirroring the existing `hasFragmentLayoutAtBase` bootstrap check for `upgrade-notes/security-exceptions` so this migration PR passes while all subsequent PRs enforce strict protection on every archive file.
- **Standalone harness tests coupling:** Other tests in `packages/create-app` might check `cases.json` caps or `BACKWARD_COMPATIBILITY.md` snapshots. Mitigated by running the full `create-mercato-app` test suite before committing Phase 3.

## Progress

PR: #12316

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Extract Dated Entries & Update Contract Layout

- [x] 1.1 Extract dated entries from BACKWARD_COMPATIBILITY.md into upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md and update Change Records / Emergency Security Exception — 77acfb1715
- [x] 1.2 Redirect anchored links in specs and upgrade notes to 0000-legacy-security-exceptions.md — 414653efbd

### Phase 2: Fast 1-Second CI Guard & Unit Tests

- [x] 2.1 Extend scripts/check-upgrade-notes-fragments.mjs with security-exceptions validation and BACKWARD_COMPATIBILITY.md structure/budget guards — f6bc12aa05
- [x] 2.2 Add unit tests and link/anchor checks in scripts/__tests__/check-upgrade-notes-fragments.test.mjs — 6c994d8ed6

### Phase 3: Standalone Harness Budgets & Repo-Local Docs/Skills

- [x] 3.1 Recalibrate create-app context budgets and remove tight unused-total-budget floor — 77f0603c16
- [x] 3.2 Update UPGRADE_NOTES.md, repo-local skills, review checklist, and lessons — 9bacf7c4f9, 17c57282e4
- [x] 3.3 Run full validation gate — 040b017a88
- [x] Post-review fix: harden frontmatter parsing, heading/bullet guards, and passkey link regex — 34eab17f81
