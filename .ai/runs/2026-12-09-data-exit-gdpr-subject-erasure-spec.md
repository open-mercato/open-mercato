# Align Enterprise Data Exit privacy specifications

**Origin** — Adopted from PR #11961 on 2026-12-09 using the maintainer's requested documentation update.
**PR** — #11961, branch `spec/data-exit-gdpr-subject-erasure`, base `main`.

## Goal

Define one implementation-ready contract for module-owned subject export and erasure, one Enterprise Data Exit caller, and required coverage across all modules.

## Scope

- Update the existing erasure, export, program, shared contract, coverage, audit, and deployment specifications where their guidance differs.
- Define commercial package distribution and activation, phased module rollout, and the standalone app, module guide, and module-facts work required during implementation.
- Reconcile PR descriptions with the current design where necessary. Product code, package extraction and publishing, and implementation PRs are separate delivery work.

## Evidence

| Decision | Source |
|---|---|
| One Enterprise runner and module-owned drivers | #10107, #11885, #11961 and the maintainer's instructions |
| Private Enterprise distribution, with public owner logic | Maintainer's instructions for the future private repositories and registry |
| Erasure, export and coverage for all modules | #10107 program closure and the maintainer's all-module implementation request |
| Scaffolding, author guides and generated facts are implementation deliverables | Maintainer's follow-up |

## Progress

### Phase 1: Existing specification

- [x] 1.1 Define subject erasure and per-module cleanup in Data Exit — fdf398e38a

### Phase 2: Align specifications

- [x] 2.1 Update the subject design, program carriers, and all-module implementation plan — 729d584c84
- [x] 2.2 Verify specification consistency and update PR metadata — 77dc4f0da8
