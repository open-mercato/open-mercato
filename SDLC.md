# Development and review workflow

This overview describes the repository's agent-assisted development flow.
[PR workflow](.ai/docs/pr-workflow.md) is the authoritative policy;
[agent configuration](.ai/agentic.config.json) supplies machine-readable settings.
If this overview and policy differ, follow the policy and update the overview.

## From request to pull request

1. Establish the smallest safe scope. Check existing specifications under
   `.ai/specs/` and `.ai/specs/enterprise/`, and follow the task router in `AGENTS.md`.
   New features need a specification and integration coverage; small fixes can
   proceed with focused regression coverage.
2. Implement in an isolated worktree. Autonomous PR runs commit their execution
   plan before implementation, open a progress draft, and push incremental commits.
3. Validate the change, review correctness, security and compatibility, then
   publish the result. Follow `BACKWARD_COMPATIBILITY.md` for public surfaces.
4. Complete applicable QA. The implementing run promotes its draft when complete;
   a ready PR is a request for review, not permission to merge.
5. Merge when the ready-to-merge rule holds on the current head (CI, approval, no
   changes requested, no conflicts, Enterprise guard); QA follows on the batch. Release and
   deployment follow `CONTRIBUTING.md`; they are separate maintainer actions.

## Labels and ownership

Pipeline labels are mutually exclusive: `review`, `changes-requested`, `qa`,
`qa-failed`, `merge-queue`, `blocked`, `do-not-merge`. Review approval routes to
`merge-queue`, which is optional routing and does not satisfy CI. Only a QA reviewer
sets `qa` to indicate manual testing is underway.

Every ready PR needs a category, one priority and one risk label, using the
configuration's taxonomy. Priority measures urgency; risk measures blast radius.
`needs-qa` and `needs-human-qa` route a PR to QA on the next on-demand batch; they do not
hold the merge, and a missing `qa-approved` never blocks it. Never combine `skip-qa` with
`needs-qa`, `needs-human-qa` or `qa-approved`. QA sign-off describes evidence and the tested head;
changed scope needs fresh verification. Self-QA follows the exception and evidence
requirements in the PR workflow, including both approval and self-verification labels.

QA evidence records `QA head: <sha>` and identifies the scenario, environment,
test data, result and negative cases. For UI changes, exercise default, empty,
loading, error, no-permission, long-content and narrow-viewport states, and check
the design contract when `.uxproof/` exists. Automated self-QA sign-off applies to
`needs-qa` regardless of `risk-*` (never on a narrower `qaGateLabel` such as
`needs-human-qa`); in Batch QA, agent-applied `qa-approved` + `qa-self-verified`
never counts as human QA.

Use `om-prepare-test-env` to start or reuse the test environment, `om-auto-qa-pr`
to exercise the change and capture evidence, and `om-integration-tests` to retain
regression coverage. User-facing changes can use `om-ux-shape` or `om-ux-design`
before implementation and the advisory `om-ux-review-pr` during review.

Automations acquire the tracker’s atomic claim before mutation, then record
assignment when supported, `in-progress`, and a timestamped claim comment.
Foreign ownership blocks work. Release only the claim owned by the run.
`ci-monitoring` describes an owed CI follow-up; it never reserves the PR.

## Unattended processing

The human-controlled `automerge` label opts a PR into queue processing; removing
it stops that processing. It grants no code-review, QA, legal or CI approval.
Configured human-only labels/authors and `blocked`, `do-not-merge`, `qa-failed`
and active manual QA remain gates.

`automerge-now` also enrolls a PR and asks either fixer (`om-auto-fix-issue`,
`om-auto-fix-pr`) to hand off to `om-auto-merge-buddy` for one immediate visit;
on an issue, the fixer copies the label to the implementation PR. The buddy owns
every automated merge. `automerge-force` grants nothing alone: only together
with `automerge-now` does it select the automation-only approval policy, and
the buddy then posts a PR notice that human QA and the protected-area check were
skipped. QA for every merged PR still happens on the batch. Removing either label restores the
ordinary rules; `automerge-prepare` limits the buddy to preparation.

`automerge-signal-3-passes-local-ci-checks` is the alternative CI signal: every
configured validation command and the selected integration suite passed locally
on the current head ([local integration tests](.ai/docs/automerge-local-integration.md)),
no host check failed and there are no conflicts. Pending host checks are never
reported as green, and a current host failure invalidates the signal.

The configured mode is `prepare-and-merge`, with independent review required.
The worker may prepare and squash-merge only after all applicable gates pass on
the reviewed head. The tracker merge operation matches that commit SHA and keeps
GitHub's branch rules enforced. Neither a replacement PR nor a fresh commit
attests to a contributor's CLA: the CLA service must evaluate the new head.

The configuration records the collection's default triage eligibility and QA
gate keys explicitly. `qaGate` is `false` (QA runs on the batch, not before merge);
`qaGateLabel` is `needs-human-qa`, the human-tester lane triage sets (it gates nothing while
`qaGate` is `false`); `qaReadyLabel` is unset.
`humanQaPolicy` holds the triage rules and `qaBatch` the batch QA settings
([PR workflow](.ai/docs/pr-workflow.md#batch-qa)); `qaBatch.testers` lists
the tester logins trusted to give a batch verdict or `--retest`.
The `claim-reset`, `automerge-signal-*` and `automerge-blocked` labels are additive
audit and queue markers. `claim-reset` is human-owned; automation only reads its
audit history. A local-CI signal does not waive this repository's required host
checks, independent review or branch rules.

Inspect workflow runs as well as individual checks. Pending workflows can exist
before jobs appear; partial check lists cannot establish success. Report completed
work without waiting for CI, disclose pending checks, and let the merge gates hold
merging. The configured CI follow-up budget is 40 minutes.

## Validation

Runner selection follows `.ai/docs/agent-instructions.md`. The configured gate is:

1. `yarn build:packages`
2. `yarn generate`
3. `yarn build:packages`
4. `yarn i18n:check-sync`
5. `yarn i18n:check-usage`
6. `yarn typecheck`
7. `yarn test`
8. `yarn build:app`

Record actual results and limits; never present pending checks as passes.
Docs-only runs use relevant documentation/configuration checks and a manual diff
review, as allowed by the authoring skill. PR reviews use GitHub checks first
under the repository review skill. Keep this list synchronized with configuration.

## Maintaining the pipeline

Update configuration and this overview together when policy changes. Repository
skill overrides extend their installed counterparts without relaxing safety
boundaries. Keep credentials, scheduler state and local QA artifacts out of git.
The `om-auto-continue-pr` skill resumes interrupted runs from their committed plan;
consult `om-auto-create-pr` for the initial execution workflow.
