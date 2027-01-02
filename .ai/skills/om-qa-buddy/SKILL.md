---
name: om-qa-buddy
description: Open Mercato repo-local extension of the shared `om-qa-buddy` skill (installed from open-mercato/skills into .agents/skills/). Enforces the PR-head trust preflight and untracked test-env artifact guard before checking out, booting, or sourcing credentials for a pull request.
---

# QA Buddy — Open Mercato extension

This file extends the shared `om-qa-buddy` skill from [open-mercato/skills](https://github.com/open-mercato/skills). Every shared rule, gate, and safety rule still applies.

## Establish trust before checkout, install, or boot

Before fetching `pull/{n}/head`, checking out a PR worktree, restoring dependencies, invoking `om-prepare-test-env`, or sourcing any `credentialsFile`, run [the repository's PR-head trust preflight](../om-auto-review-pr/SKILL.md#establish-trust-before-checkout-or-validation) by invoking `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" pr` from the **trusted primary/base checkout** (never from a PR worktree) against `origin/$BASE_BRANCH`.

- When the PR head belongs to a fork (`headRepo !== baseRepo`), the author association is excluded (`automerge.eligibility.excludeAuthorAssociations`), or any trust input is unavailable, **STOP before checkout, install, build, test, or boot**. Report the trust refusal cleanly without executing PR code.
- `human-triage-accepted` accepts PR scope, not code, and NEVER waives this gate.
- Before reading `.ai/qa/test-env.json` or sourcing `credentialsFile`, run `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" test-env --repo-root "$WORKTREE_DIR" --base-ref "origin/$BASE_BRANCH"` from the trusted base checkout and refuse any descriptor or `credentialsFile` reported as tracked by `git ls-files`, symlinked, or outside trusted `paths.qa`.
