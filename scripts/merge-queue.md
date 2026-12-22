# Oldest merge-queue preparation

Run from the trusted repository checkout, with the existing configured `gh` identity:

```sh
timeout 900 node scripts/merge-queue.mjs --dry-run --output /absolute/path/merge-queue.dry-run.json
timeout 900 node scripts/merge-queue.mjs --state-dir /absolute/shared/state --output /absolute/shared/state/report.json
```

Both modes make only GitHub GET requests. Normal mode also persists the last-run checkpoint. Dry-run saves a report without creating work/task state or dispatching tasks. Node, git, gh and POSIX flock are required. The exact maintenance App login is `open-mercato-maintenance[bot]`, as recorded in `.ai/agentic.config.json` `prTriage.trustedBots`; it cannot supply the qualifying approval. The script never switches credentials, publishes reviews, repairs branches or merges. The scheduled agent consumes its explicit actions using the installed review/fix skills. Missing capability is a blocker in that agent report.

The report is an evidence snapshot, not an authorization to merge. `queued-for-manager-evaluation` means OM still has to evaluate current host rules, completeness/required checks, review freshness, policy gates and the exact head. Only OM calls its supported `cez-manager merge` service. Its user-selected merge semantics may re-pin to the freshly read head; the absence of an expected-head CLI flag is not a blocker. Before a deliberate manager request, read the live head, target, checks, reviews and claims and revalidate changed code where necessary. A changed head invalidates the old preparation snapshot, without introducing an additional user-approval gate. A documented unrelated failure can be handed to the manager, but never overrides host CI requirements. Save decision evidence before sending the live ready notification. No ready notification is sent during a dry-run.

Triage trust is loaded from the pinned target revision’s core-team and agentic configuration using the repository trust parsers. Require the canonical (or legacy) triage header and a final full-SHA marker outside quoted/code/comment context; incidental markers do not count. Any qualifying trusted canonical comment counts, without inventing a latest-only policy. Matching comment IDs/authors and the policy SHA are saved as evidence.

Selection paginates **all open PRs**, filters the exact label, orders by creation timestamp and number, then takes ten. Drafts occupy a slot and are explicitly reported. No replacement candidates are substituted. Each visit resolves the actual target branch afresh; moved head/target/queue state invalidates its actions. Rerun after each upstream merge or branch update. Errors are per PR; pagination failure aborts selection rather than using a partial queue.

The script uses the primary worktree shared merge-buddy OS transaction lock; contention exits 75. It never rewrites the existing scheduler. The authoritative exact `refs/om-locks/pr-N` claim is read before preparation and again before handoff; held, malformed or unreadable ownership defers the PR, including the claim-before-label window. Prefix-only matches are excluded. An existing reservation, assignee or `in-progress` claim also defers the PR. Hard-block and active-QA labels suppress all preparation actions. Before actual preparation, the automation agent must acquire the existing merge-buddy fenced reservation and tracker claim, verify it before/after each mutation and release only its own completed work. This is necessary because the script lock covers the snapshot, not the subsequent agent work. Unknown/dead reservations are never stolen based on age.

Reuse existing review/fix task handles from the scheduler, task inventory and persisted receipts. Immediately after dispatch, record the returned handle:

```sh
node scripts/merge-queue.mjs --state-dir /absolute/shared/state --record-task 123:review:actual-run-id
node scripts/merge-queue.mjs --state-dir /absolute/shared/state --record-task 123:fix:actual-run-id
```

Receipts are immutable across passes: resume/reuse the same task; never create a second repair because its state is unknown. A crash between task creation and receipt requires reconciling task inventory first. Never send new parallel repair/review tasks for the same PR. An unwritable fork gets author action. Continue preparing other selected PRs while reviewer/CI blockers wait.

Optional `--proofs /absolute/path/proofs.json` supplies an array of manually investigated CI evidence: `head`, `target`, `name`, `headUrl`, `targetUrl`, `diagnostic`, `rootCause`, `sameContext: true`, `unchangedDependencies: true`, `diffReviewed: true`, `attribution: "unrelated"`, `evidenceUrl`. These are assertions requiring the manager to inspect the referenced supporting evidence; they cannot authorize a merge. The script matches exact current SHAs and job URLs, and flags documented cases for manager host-rule evaluation. Do not put credentials or raw logs in this file. A missing/mismatched proof keeps the failure blocked.

Normal runs retain an immutable timestamped report under `runs/` as well as the latest report; the next pass reconciles previously selected PRs that left the oldest ten, distinguishing confirmed merges, closures and changed queue membership.

Reports and task receipts default to the primary worktree `.ai/meta/oldest-merge-queue/`; use one absolute shared state directory across automation runs. Keep it outside version control. The outer lock child has a 900-second timeout, API calls have 30-second timeouts and the scan has a 840-second deadline. Reports checkpoint after each PR with `complete: false`, then record `traversalComplete` and `evidenceComplete` separately: `complete` (equal to `evidenceComplete`) becomes `true` only when every selected PR was visited within the deadline with no `read-error` rows and no `reconciliation-unknown` entries. Manager handoffs are emitted only for verified `queued-for-manager-evaluation` rows (or rows whose sole remaining gate is documented-unrelated `CI: manager-host-rules-required`), never on stale, claimed, blocked or preparation-blocked rows. Review actions are deferred until current-head trusted triage and (for external PRs) human core acceptance hold. Trusted-bot PRs are exempt from external acceptance but still require a human core-team approval. Enterprise Contribution Guard evidence is bound to the `.github/workflows/enterprise-contribution-guard.yml` workflow run, not job name alone. Interrupted or incomplete evidence never grants readiness. Rerun to reconcile live state before resuming actions.

Tests (local Node runner; no application/server needed):

```sh
timeout 60 node --test scripts/__tests__/merge-queue.test.mjs
```
