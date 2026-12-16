# Maintenance PR consolidation

Goal: Replace the maintenance GitHub App backlog with topic-related PR baskets of at most 15 originals, oldest first, preserving original authors and requiring three review/autofix and QA rounds before originals close.

## Scope

Inventory snapshot: 31 open PRs by `app/open-mercato-maintenance`, captured 2026-12-16. Proposed lanes, subject to changed-file, dependency and duplicate analysis:

- UI, CRM and commerce: #9616, #9656, #9685, #9815, #10043, #10263, #10305, #11241, #11951, #12739, #12778, #12812, #12825 (13).
- Platform, security and regression tooling: #11429, #11980, #12088, #12501, #12629, #12654, #12677, #12688, #12712, #12715, #12740, #12785, #12824, #12838 (14).
- Design documents: #10536, #11240, #12516, #12779 (4). Specifications stay design-only.

The platform lane uses this branch; other deliverables use separate branches. Baskets may split when dependency or scope analysis shows a tighter boundary is required. Each basket remains at most 15 originals. Inventory artifacts are kept outside the published source tree.

Non-goals: merging into main, changing release/pipeline policy, changing production data, inventing unimplemented work for plan-only PRs, waiving review or QA, overwriting live workers, or claiming old approvals apply to new heads.

## Implementation Plan

### Phase 1: Verify the backlog

1.1 Inspect original diffs, existing reviews, commit authors, duplicate/merged behavior and claim ownership; finalize compatible baskets.

### Phase 2: Consolidate

2.1 Preserve each admitted source change and author on a current-main basket branch; publish watchable draft PRs with source mappings.

### Phase 3: Verify and repair

3.1 Run three rounds of om-auto-review-pr --autofix followed by om-auto-qa-pr for every basket, fixing observed defects and recording exact-head evidence.

### Phase 4: Hand off

4.1 Mark fully verified baskets ready, credit all source authors, and close only the originals whose complete changes are accounted for in a verified replacement or current main.

## Risks

- Foreign assignees and active atomic claims require the documented ownership resolution before mutation; no --force has been authorized. Several sources are actively changing.
- #9616 and #9656 contain only tracking plans; #12654 currently has zero changed files. They cannot be described as implemented fixes.
- Some older carry-forward PRs may duplicate behavior already merged; compare actual source and history before import.
- Source branches contain inherited/main merge history; do not transplant unrelated changes or revert newer main behavior.
- Preserve design/implementation separation, original issue relationships and Co-authored-by trailers.
- Validation follows the operator lean settings: relevant tests and scoped typechecks only; no full-repository test/typecheck gate without explicit authorization. Browser QA is headless and provisioned through om-prepare-test-env.
- Incomplete QA or blocked claims leave the affected originals open and the replacement draft; report the exact blocker instead of fabricating readiness.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Verify the backlog

- [ ] 1.1 Inspect original diffs, existing reviews, commit authors, duplicate/merged behavior and claim ownership; finalize compatible baskets.

### Phase 2: Consolidate

- [ ] 2.1 Preserve each admitted source change and author on a current-main basket branch; publish watchable draft PRs with source mappings.

### Phase 3: Verify and repair

- [ ] 3.1 Run three rounds of om-auto-review-pr --autofix followed by om-auto-qa-pr for every basket, fixing observed defects and recording exact-head evidence.

### Phase 4: Hand off

- [ ] 4.1 Mark fully verified baskets ready, credit all source authors, and close only the originals whose complete changes are accounted for in a verified replacement or current main.
