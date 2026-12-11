# Execution Plan: Upgrade Notes Fragments and Version Archive

Source doc: .ai/specs/2026-12-08-upgrade-notes-fragments-and-version-archive.md

## Goal

Replace direct per-PR edits to `UPGRADE_NOTES.md` with per-PR fragment files under `upgrade-notes/unreleased/` and `upgrade-notes/compatibility-records/`, archive all 11 shipped release windows into `upgrade-notes/versions/`, update release/guard/skill tooling, and enforce the workflow in CI.

## Scope

- Archive `UPGRADE_NOTES.md` shipped windows (`0.4.10`–`0.10.0`), move compatibility records to `upgrade-notes/compatibility-records/0000-legacy-records.md`, move unreleased entries (`1–1818` + `7966–8158`) to `upgrade-notes/unreleased/0000-bootstrap-from-0.10.0.md`, slim root `UPGRADE_NOTES.md` to an index, and update `BACKWARD_COMPATIBILITY.md` links.
- Update `scripts/lib/release-line.mts`, `scripts/release-line.mts`, `scripts/__tests__/release-line.test.mts`, `.ai/skills/om-auto-update-changelog/SKILL.md`, `packages/create-app/src/lib/release-upgrade-skill-contract.test.ts`, and `packages/cli/src/lib/__tests__/release-notes-retired.test.ts`.
- Add `scripts/check-upgrade-notes-fragments.mjs` + tests + `.github/workflows/ci.yml` step, and update `AGENTS.md`, `.ai/review-checklist.md`, `CONTRIBUTING.md`, `apps/docs/docs/**`, `.env.example`, `resolve-ci-scope.test.ts`, and all repo-local skills referencing `UPGRADE_NOTES.md`.

**Non-goals:** Modifying external shared skills in `open-mercato/skills` (`.agents/skills/`), splitting `BACKWARD_COMPATIBILITY.md` contract rules, or changing runtime application code.

## Risks

- Splitting `UPGRADE_NOTES.md` without updating `release-notes-retired.test.ts` and `release-upgrade-skill-contract.test.ts` in the same phase breaks CI — mitigated by shipping them together in Phase 1.
- Missing lines `7966–8158` or `1819–1839` during split — mitigated by automated parity verification.

## Progress

PR: #12005

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Core Split, Release Tooling & Contract Tests

- [x] 1.1 Extract shipped windows, compatibility records, and unreleased bootstrap — 5561ed6e3a
- [x] 1.2 Slim UPGRADE_NOTES.md to index and update BACKWARD_COMPATIBILITY.md links — 5561ed6e3a
- [x] 1.3 Update release-line.mts and release-line.test.mts — 5561ed6e3a
- [x] 1.4 Update om-auto-update-changelog and contract/guard tests — 5561ed6e3a

### Phase 2: CI Fragment Guard & Full Skill/Doc Audit

- [x] 2.1 Add check-upgrade-notes-fragments.mjs, tests, and CI workflow step — 0c547c53c2
- [x] 2.2 Audit and update local skills, docs, AGENTS.md, and .env.example — 0c547c53c2
- [x] 2.3 Run full validation gate and verify all checks pass — 0c547c53c2
