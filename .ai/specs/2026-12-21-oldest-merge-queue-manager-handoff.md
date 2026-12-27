# Oldest merge-queue manager handoff

Date: 2026-12-21. Status: implemented locally; rollout pending OM review.

## Goal and scope

Prepare at most ten open PRs bearing the exact `merge-queue` label, ordered by PR creation time then number. Final merges belong exclusively to OM through `cez-manager merge`. Existing automations remain unchanged. This adds an optional script and a separately reviewed two-hour automation definition, with no workflow/protection changes.

## Implementation

`scripts/merge-queue.mjs` paginates open PRs before selecting, includes drafts in the ten slots, and visits sequentially. Every visit reads current head, actual target tip, current reviews and reviewer permissions, checks, workflow completeness, triage and claims. It rereads head/target/queue state before saving a decision. A moved target invalidates the snapshot even when the head is unchanged. The script runs only GitHub GET operations, including outside dry-run. Review and repair actions are consumed by the automation agent using existing installed review/fix skills, with actual diff review, real publishing identity verification and fenced claims before any write.

Use the existing primary worktree `.ai/meta/merge-buddy.lock` OS flock during the bounded snapshot. Respect all existing reservations and assignees conservatively. Do not retain that transaction lock during delegated work: workers must follow merge-buddy reservation and tracker claim protocols. Read-only dry-run saves an evidence report but does not update task/work state. State/report writes use atomic replacement; malformed/foreign state fails closed. Task receipts permit one review and one fix task per PR, reused on future heads. Unknown dispatch outcomes require reconciliation, never speculative redispatch.

Missing approval emits a review action; maintenance-bot, author, stale-head and non-write approvals cannot qualify. External authors require a human approval and verified core-team acceptance event. Failed CI needs exact head/target job URLs, matching context/diagnostic/root cause, unchanged dependencies and reviewed diff evidence; a display-name match grants nothing. Documented unrelated failures still require supported manager host-rule evaluation. Unknown attribution blocks.

## Manager and automation contract

The JSON report includes project, PR, observed/reviewed SHA, actual target SHA/branch, evidence, blockers and next action. `queued-for-manager-evaluation` never means merged. The manager must re-read all gates and use its supported merge path with the user-selected head re-pinning semantics; read the live head and revalidate changed code where necessary. The worker cannot add unsupported SHA flags or use another merge endpoint. No additional approval gate is inferred from a missing CLI flag. After any branch update/upstream merge rerun the snapshot. Save concrete decision evidence before `cez task notify --kind ready-for-merge --pr N --head SHA`. The next pass reconciles merged/closed PRs from GitHub.

No new dependencies, database changes, public APIs, app/UI paths or generated registries. No installation or credential creation. An unavailable eligible publishing identity is a recorded blocker, not permission to change authentication.

## Validation and coverage

`timeout 60 node --test scripts/__tests__/merge-queue.test.mjs` covers full pagination/ten limit/ties, draft slots, approval identity and current commit, unrelated/unknown/PR-caused CI, head and target races, conflicts and fork ownership, reservation overlap, receipt idempotency, bounded scans and GET-only CLI dry-run under real OS lock contention. A live read-only dry-run is saved as a task asset. No affected product API or UI paths require integration coverage.

## Migration & Backward Compatibility

Additive opt-in tooling only. Existing merge-buddy scheduler is read, never rewritten; its lock convention is reused. OM creates the new definition paused and proposes activation after review. Enabling or running existing automation is outside this implementation.

## Changelog

2026-12-22: Gated `managerHandoff` on final disposition and claim evidence; deferred `review` actions until current-head triage and external acceptance hold; required human core approval on trusted-bot PRs independently of acceptance exemption; bound Enterprise Contribution Guard verification to `.github/workflows/enterprise-contribution-guard.yml`; exposed `traversalComplete` / `evidenceComplete` and kept `complete: false` on per-PR read errors and failed reconciliations; added regression tests.
2026-12-21: Addressed review findings with hard-block/QA action suppression, authoritative claim reads, persisted deadline completeness and canonical target-policy triage validation; added regressions. Added queue evidence script and focused tests; prepared paused definition and capability evidence for OM.
