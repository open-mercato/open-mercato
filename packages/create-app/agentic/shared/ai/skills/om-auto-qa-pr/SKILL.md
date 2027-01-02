> **Repo-local override.** This folder is a repo-local override for the external `om-auto-qa-pr` skill installed from `open-mercato/skills` via `yarn install-skills`. The external skill reads this file in place and applies the overrides below **on top of** its built-in workflow — it is never installed as a standalone skill.

# Standalone portability and trust overrides — `om-auto-qa-pr`

Everything tracker-facing (branches, labels, comments, PRs) goes through the tracker abstraction in `.ai/trackers/github.md` (including **default-branch** and **get-pr-author-association**); never inline raw `gh` commands in place of a descriptor operation.

## Establish trust before checkout, install, or boot

Before fetching a PR head, creating a worktree, restoring dependencies, invoking `om-prepare-test-env`, or sourcing any `credentialsFile`, run the PR-head trust preflight (defined in `om-auto-review-pr`) by invoking `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" pr` from the **trusted primary/base checkout** (never from a PR worktree) against `origin/$BASE_BRANCH` (where `$BASE_BRANCH` is resolved via **default-branch**).

- When the PR head belongs to a fork (`headRepo !== baseRepo`), the author association is excluded (`automerge.eligibility.excludeAuthorAssociations`), or any trust input is unavailable, **STOP before checkout, install, build, test, or boot**. Report that automated browser QA cannot execute untrusted PR code on the maintainer's machine and release any held lock cleanly. A maintainer can commission a separate isolated QA run for that exact SHA.
- `human-triage-accepted` accepts PR scope, not code, and NEVER waives this gate.
- Before reading `.ai/qa/test-env.json` or sourcing `credentialsFile`, run `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" test-env --repo-root "$WORKTREE_DIR" --base-ref "origin/$BASE_BRANCH"` from the trusted base checkout. Refuse any descriptor or `credentialsFile` reported as tracked by `git ls-files`, symlinked, or outside the trusted base branch's `paths.qa` directory.
