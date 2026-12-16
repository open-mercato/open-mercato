# Operator-reset maintenance basket

Status: in-progress
Source doc: .ai/specs/2026-12-15-destructive-database-reset-confirmation.md
Source PR: #12629 at a3d3590a81d26d1462bd3875ec997690a2a3d80c
Source author: open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com>
Source author date: 2026-12-15T01:11:42+01:00
Claim-Run: fd05b1c4-3ff5-4a90-acec-6c22b6e8bba2

## Goal and scope

Consolidate #12629 into a current-main draft, preserve source authorship and #11154 relationship, repair inherited Redis-selection and locale-order defects, and perform three scoped review/autofix and real CLI QA rounds. Preserve newer initialization/encryption/provider safeguards. Only source CLI/launcher/template/docs/tests and this run plan are in scope. #12712 remains excluded pending parent ownership decision. No parent regression/security changes.

## Implementation plan

1. Port the source implementation with author/date and source-SHA provenance, excluding the identical already-merged spec.
2. Repair confirmed data-loss/confirmation defects and add focused regression coverage.
3. Run three review/autofix and bounded live CLI QA cycles with temporary fixtures. Document exact CI, runtime and human gates.

## Risks and retained decisions

- Unattended reinstall now requires --yes. Existing spec/upgrade note documents this, but an explicit core-team compatibility/security-exception route remains unresolved. No waiver is invented. Draft must not be made ready by this run.
- Human QA remains requested for destructive operations. Disposable fixtures/services only; no developer DB, shared Compose data or environment changes.
- Full-repository builds/types/tests prohibited by lean task order; scoped tests/types and exact-head GitHub checks only. Parent resources are busy.
- Per-app infrastructure defaults are explicitly deferred by source spec. #12712 work is neither absorbed nor completed. Source issue #11154 and original #12629 remain open for parent's final decisions.

## Progress

PR: #12866

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Credited port

- [x] 1.1 Port current source onto fresh main preserving credits and safeguards — 19e6eba120

### Phase 2: Defect repair

- [ ] 2.1 Verify Redis database selection before cleanup and sort CLI locales

### Phase 3: Review and runtime evidence

- [ ] 3.1 Review/autofix and live CLI QA round one
- [ ] 3.2 Review/autofix and live CLI QA round two
- [ ] 3.3 Review/autofix and live CLI QA round three
- [ ] 3.4 Publish exact evidence and retain draft for parent validation
