# Readable view-only form design reconciliation

## Goal

Preserve the unique #11240 design and its original authorship, resolve its inherited multiline-readability finding, and reconcile the proposal with current shared form contracts.

Source doc: .ai/specs/2026-11-30-readable-view-only-forms.md
Source PR: #11240 at cd1c8c497974cc6cb652411882aa1c6c000da2ee
Engine: om-auto-create-pr (steps: 4, --loop: no)

## Scope

One existing design specification, this execution plan, and one focused existing scope lesson/catalog update required after independent review corrected an acceptance oracle. The design must distinguish current overlay/fields modes from the proposed fully readable field presentation and preserve editing and authorization boundaries. This is a one-source topical basket, below the fifteen-source ceiling.

## Non-goals

No runtime implementation, UI component edits, API/ACL/schema changes, dependency installation, #11241 claim takeover, feature-issue closure, base merge or production rollout. No claim that future integration scenarios have executed.

## Implementation Plan

### Phase 1: Preserve and reconcile

1.1 Preserve the source design commit with exact author/date and source trailer.
1.2 Reconcile multiline reading and current read-only contracts, including compatibility and self-contained acceptance scenarios.

### Phase 2: Review and documentary QA

2.1 Complete three substantive specification-review/autofix and documentary-QA rounds, including independent scope review.
2.2 Publish final evidence, ready the replacement, close the credited superseded design source and release owned claims.

## Risks

- The inherited major review 6110274950 requires actual multiline access: relocating a notice with pointer/focus guards alone cannot solve clipped textareas.
- Current main already supports readOnlyDisplay fields/overlay and record-access-driven fields mode. Preserve the overlay default and authorization semantics; do not describe existing work as new implementation.
- Source #11241 remains separately claimed. This design does not assert its behavior passes or authorize modifying it.
- Original assignee zielivia is retained. The assignee-only signal was older than24 hours with no newer owner activity and no atomic/live candidate; transparent handback notice preceded a fresh create-only source claim.
- Independent review R1: Customer Groups are tenant-wide (orgField: null). Preserve same-tenant visibility; cross-tenant and feature-denied writes are separate negative oracles. Update the existing focused scope lesson/catalog rather than adding an unrelated rule.
- Docs-only gate: Markdown AST/schema/local references, source-grounding, compatibility and diff review. No configured docs lint command exists; no runtime checks are substituted for pending hosted CI.

## Review and validation evidence

- Round 1: five-lens source review and two documentary clarifications in 4609a2e178; 35 documentary checks passed. Formal COMMENT 6392341391.
- Round 2: independent fresh-context cohesion review found one tenant-wide acceptance contradiction R1; fixed in 34f4db2372. Documentary QA passed 41 checks; lesson validator passed through the exact Node24 script after a yarn/mise launcher recursion. Formal COMMENT 6392429855.
- Round 3: independent reviewer 42431dac found R1 resolved and no new actionable findings at exact 34f4db23723fee161cdf095553dd54cbdd095e5d, spec blob ab2b3b85b52f0510b20f866ce0abb614c232d9d0. Its four-document AST/215-target reference audit, source-credit checks and lesson validation passed. Parent documentary QA passed 41 checks at that same head.
- Product tests/build/typecheck/browser/API QA did not run: this PR is documentation only. Runtime acceptance scenarios are future work. No native self-approval, deployment, human QA or CI-green assertion.

## Final handoff

- Source #11240 closed as credited design-only supersession; original branch and zielivia assignment retained. No feature issue or runtime PR closure.
- Three formal author-account COMMENT reviews and documentary QA evidence: https://github.com/open-mercato/open-mercato/pull/12987#issuecomment-7808029406. These are not native approvals or implementation passes.
- Ready promotion and exact owned claim release are final tracker housekeeping in the same completion transaction; failure must leave this run in-progress rather than claiming delivery. No hosted CI or reviewer gate is waived. Future implementation: om-auto-implement-spec .ai/specs/2026-11-30-readable-view-only-forms.md, reconciling separately owned #11241 first.

## Progress

PR: #12987

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Preserve and reconcile

- [x] 1.1 Preserve the source design commit with exact author/date and source trailer. — ad8410c903585ce30143c1e0bfbd036ef368f9c8
- [x] 1.2 Reconcile multiline reading and current read-only contracts, including compatibility and self-contained acceptance scenarios. — b8d153a078db3292f9ff59c73f11da43a7d68a2d

### Phase 2: Review and documentary QA

- [x] 2.1 Complete three substantive specification-review/autofix and documentary-QA rounds, including independent scope review. — 34f4db23723fee161cdf095553dd54cbdd095e5d
- [x] 2.2 Publish final evidence, ready the replacement, close the credited superseded design source and release owned claims. — 8c77477a12ce77ed6b228211bf1b86f8774af9e8
