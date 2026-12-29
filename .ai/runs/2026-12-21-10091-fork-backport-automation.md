# Restore automatic backports for merged fork contributions

Goal: allow the existing label on merged PR #10635 to produce its normal automatic release/v0.11.x backport.
Scope: trusted backport workflow trigger, eligibility and security regression coverage. No release writes, manual backports, fork execution, new dependencies or runtime QA.

Plan: inspect failure/admission and action behavior; switch to a merged-only base-repository event with protected environment and trusted checkout; test merged fork/same-repo eligibility and negative/security cases; prepare reviewable main repair and report retrigger/release dependencies.

Risks: privileged event must never execute fork code. Keep release-automation approval, read-only workflow token, pinned backport action and metadata-only shell. Existing run approval is insufficient because its old job condition excludes forks. Local focused checks only under lean task policy. The repository API reported all permissions false, but authorized non-force publication through existing Git configuration succeeded. No credential changes were made. No full validation/app/DB allowance.

## Progress

PR: #13567

### Phase 1: Repair and validate

- [x] 1.1 Confirm fork event admission and explicit fork exclusion.
- [x] 1.2 Implement trusted merged-fork eligibility and security regression cases.
- [x] 1.3 Run focused checks and inspect release patch prerequisites statically.
- [x] 1.4 Obtain review and publish main repair if permitted; report remaining release steps.

Local runner: focused Node test command (release-workflow, fork-gated-workflows, workflow-cache-poisoning) passed 29/29. No dependency installation, app build, DB, browser or budgeted QA.

Independent review e181eba6 approved a28c2d3bcd and reproduced 29/29; parent rerun also passed. Static merge-tree of original squash5c5da926 onto release6b1786a7 exits0; required existing loaders/helpers present. Repair PR13567 is ready for normal review/CI, not merged. Actual release delivery remains pending main deployment, applicable Actions event-policy confirmation, a new exact-label event on original10635, protected-environment admission, and normal automatic backport PR review/CI/acceptance. No workflow was triggered by this task, no policy settings changed, no manual backport attempted.
