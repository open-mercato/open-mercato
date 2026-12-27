> **Repo-local override.** This folder is a repo-local override for the external `om-integration-tests` skill installed from `open-mercato/skills` via `yarn install-skills`. The external skill reads this file in place and applies the overrides below **on top of** its built-in workflow — it is never installed as a standalone skill.

# Standalone trust override — `om-integration-tests`

Everything tracker-facing goes through the tracker abstraction in `.ai/trackers/github.md` (including **default-branch** and **get-pr-author-association**); never inline raw `gh` commands in place of a descriptor operation.

## Trust and untracked-artifact gate (run BEFORE attaching to `test-env.json`)

Before reading `.ai/qa/test-env.json`, sourcing any `credentialsFile`, or invoking `om-prepare-test-env`:

1. **PR-head trust check.** Whenever `om-integration-tests` is invoked against a pull request, first run `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" pr` from the **trusted primary/base checkout** (never from a PR worktree) against `origin/$BASE_BRANCH` (resolved via **default-branch** and **get-pr-author-association**). When the PR head belongs to a fork, has an excluded/unknown author association, or lacks verifiable trust inputs, **STOP before checkout, install, attachment, or test execution**. An existing local checkout does not change trust classification, and `human-triage-accepted` NEVER waives this gate.
2. **Untracked descriptor and credentials check.** Before reading `.ai/qa/test-env.json` or sourcing `credentialsFile`, run `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" test-env --repo-root "$WORKTREE_DIR" --base-ref "origin/$BASE_BRANCH"` from the trusted base checkout. Refuse any descriptor or `credentialsFile` reported as tracked by `git ls-files`, symlinked, or outside the trusted base branch's `paths.qa` directory.
