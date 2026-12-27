# Execution Plan: Remove OpenCode Runtime & Legacy Command Palette Specification

- **Source doc:** `.ai/specs/2026-12-24-remove-opencode-and-legacy-command-palette.md`
- **Scope:** Spec-only PR (docs-only; zero runtime/code/migration changes).

## Goal

Deliver the reviewed, implementation-ready specification `.ai/specs/2026-12-24-remove-opencode-and-legacy-command-palette.md` as a standalone design PR against `main`, capturing the repository-wide audit, maintainer decisions, 7-phase removal plan, Frontend Architecture Contract, DB migration hazards, and breaking-change migration matrix.

## Scope & Non-goals

- **In scope:**
  - `.ai/specs/2026-12-24-remove-opencode-and-legacy-command-palette.md`
  - `.ai/runs/2026-12-24-remove-opencode-spec.md` (this tracking plan)
- **Non-goals:**
  - No source code, database migrations, compose/Docker files, CLI generators, or `upgrade-notes/` edits (deferred to implementation via `om-auto-implement-spec`).
  - No native file plane design (`in/`/`out/` sandbox, `resultKind: 'artifact'`, `files.enabled`) — tracked as a separate follow-up.

## Implementation Plan

### Phase 1: Specification delivery & docs validation

1. Commit `.ai/specs/2026-12-24-remove-opencode-and-legacy-command-palette.md` (already grounded against the codebase and revised after independent adversarial review).
2. Run docs/spec validation (`find .ai/specs ...`, `yarn agents:check-budget`, `git diff origin/main --stat` verifying docs-only scope, and path existence check against `origin/main`).

## Risks

- Low (docs-only PR; introduces no runtime, schema, or build risk). Downstream implementation carries the breaking-change and DB migration risks documented in the spec's Risk Register.

## Progress
PR: #14312

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Specification delivery & docs validation

- [x] 1.1 Commit `.ai/specs/2026-12-24-remove-opencode-and-legacy-command-palette.md` — 54af5e5af00
- [x] 1.2 Validate spec conventions, docs-only diff, and referenced repo paths — 54af5e5af00
