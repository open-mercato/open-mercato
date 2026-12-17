# Canonical #12740 privacy selector maintenance

User commissions maintenance autofix despite the original PR author. Canonical PR stays #12740, branch `fix/issue-12732-privacy-inbox-scope`, starting head `0a01625dfb976fe72f07f6e89308d761a79a2747`. Preserve all source commits, human review attribution, haxiorz assignment and personal QA flags. No base merges, forced pushes, replacement PRs or out-of-scope sources.

Claim: run `698e5b88-788a-461d-88a1-4f2841b54a39`, actor `pkarw`, ref `refs/om-locks/pr-12740`, SHA `ac63c670013ee9d553336b455972cfad3f8795b5`. Released reviewer candidate 7806982937 and maintenance handback 7807176339 verified; all candidates/reset/head/trust freshly inspected before acquisition. Same-repository contributor head, trusted maintenance author.

## Plan

1. Restore published explicit `organizationId: null` tenant-wide selector with existing authorization; retain concrete selected organization and refuse implicit All default. Add route units and actual HTTP/RBAC/UI cases; update existing spec compatibility text.
2. Validate through exact-head GitHub checks and narrow local regression commands. Own isolated disposable native CLI environment only; verify app/source resolution before provisioning. All browsers headless and heavy builds serialized through cockpit.
3. Three substantive `om-auto-review-pr --autofix` source reviews and three real API/browser QA rounds on resulting code, publish exact-head evidence/screenshots to same PR. Preserve human-only approval and QA state.
4. Reconcile body, trusted current-head triage, priority/risk and QA labels, record hosted CI honestly, release owned claim/assignment and stop owned processes/containers. Deliver parent artifacts with before/after heads, credits, review/QA links and cleanup.

## Known external blocker

Hosted run 50057669727 / job154326216797 fails `scripts/__tests__/ci-documents-multi-instance.test.mjs:30`: calendar/provider suite step's `!cancelled()` expression lacks checkout-success gating. This requires a workflow gating change, excluded by this order. Do not waive CI or weaken the assertion. Report to parent.

## Evidence

Pending implementation and verification. Existing historical QA is provenance, not a new round. Native approvals and personally pinned human Privacy QA remain independent.
