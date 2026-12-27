---
name: om-auto-merge-buddy
description: Open Mercato repo-local extension of the shared `om-auto-merge-buddy` skill (installed from open-mercato/skills into .agents/skills/). Enforces the PR-head trust preflight before checking out, installing, validating, or booting any pull request.
---

# Auto Merge Buddy — Open Mercato extension

This file extends the shared `om-auto-merge-buddy` skill from [open-mercato/skills](https://github.com/open-mercato/skills). Every shared rule, gate, and safety rule still applies.

## Establish trust before checkout, install, or local CI

Before checking out a PR head (`checkout-pr` / `pull/{n}/head`), creating a worktree, restoring dependencies, running `validation.commands`, or invoking `om-prepare-test-env` / `om-auto-qa-pr`, run [the repository's PR-head trust preflight](../om-auto-review-pr/SKILL.md#establish-trust-before-checkout-or-validation) by invoking `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" pr` from the **trusted primary/base checkout** (never from a PR worktree) against `origin/$BASE_BRANCH`.

- When the PR head belongs to a fork (`headRepo !== baseRepo`), the author association is excluded (`automerge.eligibility.excludeAuthorAssociations`), or any trust input is unavailable, **STOP before checkout, install, build, test, boot, or repair**. Report the trust refusal and release any held lock cleanly.
- `human-triage-accepted` accepts PR scope, not code, and NEVER waives this gate.
