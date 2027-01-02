---
name: om-auto-continue-pr
description: Open Mercato repo-local extension of the shared `om-auto-continue-pr` skill (installed from open-mercato/skills into .agents/skills/). Enforces the PR-head trust preflight before fetching, checking out, installing, validating, or booting a pull request head.
---

# Auto Continue PR — Open Mercato extension

This file extends the shared `om-auto-continue-pr` skill from [open-mercato/skills](https://github.com/open-mercato/skills) (installed at `.agents/skills/om-auto-continue-pr/SKILL.md`). Follow the shared workflow with this mandatory trust gate applied first.

## Establish trust before checkout, install, or resume

Before fetching `pull/{n}/head`, creating a worktree, restoring dependencies, running validation commands, or invoking `om-prepare-test-env` / `om-auto-qa-pr`, run [the repository's PR-head trust preflight](../om-auto-review-pr/SKILL.md#establish-trust-before-checkout-or-validation) by invoking `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" pr` from the **trusted primary/base checkout** (never from a PR worktree) against `origin/$BASE_BRANCH`.

- When the PR head belongs to a fork (`headRepo !== baseRepo`), the author association is excluded (`automerge.eligibility.excludeAuthorAssociations`), or any trust input is unavailable, **STOP before checkout, install, build, test, or boot**. Report the trust refusal, do not execute PR code on the maintainer machine, and release any held lock cleanly.
- `human-triage-accepted` accepts PR scope, not code, and NEVER waives this gate.
