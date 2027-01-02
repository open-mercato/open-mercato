---
name: om-ux-review-pr
description: Open Mercato repo-local extension of the shared `om-ux-review-pr` skill (installed from open-mercato/skills into .agents/skills/). Enforces the PR-head trust preflight before checking out, installing, or starting a pull request for UX review.
---

# UX Review PR — Open Mercato extension

This file extends the shared `om-ux-review-pr` skill from [open-mercato/skills](https://github.com/open-mercato/skills). Every shared rule, gate, and safety rule still applies.

## Establish trust before checkout, install, or boot

Before checking out a PR head, restoring dependencies, invoking `om-prepare-test-env`, or starting a dev/production server for a pull request, run [the repository's PR-head trust preflight](../om-auto-review-pr/SKILL.md#establish-trust-before-checkout-or-validation) by invoking `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" pr` from the **trusted primary/base checkout** (never from a PR worktree) against `origin/$BASE_BRANCH`.

- When the PR head belongs to a fork (`headRepo !== baseRepo`), the author association is excluded (`automerge.eligibility.excludeAuthorAssociations`), or any trust input is unavailable, **STOP before checkout, install, build, test, or boot**. Report the trust refusal cleanly without executing PR code.
- `human-triage-accepted` accepts PR scope, not code, and NEVER waives this gate.
