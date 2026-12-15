# Execution plan for business rule endpoint restrictions (adopted from PR #11105)

**Origin** • `om-auto-continue-pr` reconstructed this plan from the merged design amendment and the work already on PR #11105.

**Source doc** • .ai/specs/2026-06-18-call-openmercato-business-rule-action.md  
**PR** • #11105 against `main`  
**Author** • @open-mercato-maintenance

## Goal

Apply the same endpoint exclusions to discovery, rule saves and execution for `CALL_OPEN_MERCATO`. Rule authors can disable an affected rule or select a supported endpoint.

## Scope

The endpoint policy and regression coverage in `business_rules`, including the existing editor's endpoint picker.

## Non-goals

Additional endpoint categories and configuration changes belong to follow-up work.

## Evidence

| Conclusion | Source |
|---|---|
| The target policy covers discovery, save and runtime across both metadata sources. | Merged design amendment in #11104 |
| The existing implementation checks all three paths and extends the HTTP integration test. | Commit `4cf2781571` on #11105 |
| GitHub runs its validation jobs after the PR leaves draft. | `test` check on the original draft |

## Assumptions

Validate with current `main` because it has changes in the same module. Use a standard merge into the PR branch to preserve its history.

## Risks

Stored rules with newly excluded actions fail closed. Authors can use the existing disable path or update the action.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Implementation on the PR

- [x] 1.1 Apply the shared endpoint policy and add regression coverage for discovery, saves and execution — 4cf2781571

### Phase 2: Validation

- [ ] 2.1 Integrate current main and validate the endpoint policy and remediation flows
