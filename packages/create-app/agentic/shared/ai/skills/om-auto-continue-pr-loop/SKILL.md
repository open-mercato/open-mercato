> **Repo-local override.** This folder is a repo-local override for the external `om-auto-continue-pr-loop` skill installed from `open-mercato/skills` via `yarn install-skills`. The external skill reads this file in place and applies the overrides below **on top of** its built-in workflow — it is never installed as a standalone skill.

# Standalone portability and trust overrides — `om-auto-continue-pr-loop`

Everything tracker-facing (branches, labels, comments, PRs) goes through the tracker abstraction in `.ai/trackers/github.md` (including **default-branch** and **get-pr-author-association**); never inline raw `gh` commands in place of a descriptor operation.

## Establish trust before checkout, install, or resume

Before fetching a PR head, creating a worktree, restoring dependencies, running `validation.commands`, or invoking `om-prepare-test-env` / `om-auto-qa-pr`, run the PR-head trust preflight (defined in `om-auto-review-pr`) by invoking `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" pr` from the **trusted primary/base checkout** (never from a PR worktree) against `origin/$BASE_BRANCH`.

- When the PR head belongs to a fork (`headRepo !== baseRepo`), the author association is excluded (`automerge.eligibility.excludeAuthorAssociations`), or any trust input is unavailable, **STOP before checkout, install, build, test, or boot**. Report the trust refusal cleanly and release any held lock.
- `human-triage-accepted` accepts PR scope, not code, and NEVER waives this gate.
