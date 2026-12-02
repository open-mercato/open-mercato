# Restore the Sales order undo CI coverage

## Goal

Make the Sales order undo staleness suite pass on the same baseline that failed in the full unit and timezone checks after PR #11438. Keep the existing distinction between unordered database collections and ordered JSON values.

## Scope

Sales order undo snapshot comparison and its focused unit coverage. The catalog picker, workflows and CI job configuration are outside this change.

## Implementation plan

1. Reproduce the false conflict and identify the first divergent snapshot value.
2. Correct the smallest fixture or implementation surface and re-run related Sales undo suites in UTC and Pacific/Auckland.
3. Run the configured validation gate and publish the follow-up PR.

## Risks

Changing the comparison too broadly could accept an undo after a later edit. Keep the existing negative assertions and verify the four successful-undo cases.

## Progress

PR: #11540

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Repair and verify

- [x] 1.1 Reproduce and correct the false conflict — 3791f097e5
- [ ] 1.2 Validate Sales undo and publish the follow-up
