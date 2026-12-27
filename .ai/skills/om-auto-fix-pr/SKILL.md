---
name: om-auto-fix-pr
description: Open Mercato repo-local extension of the shared `om-auto-fix-pr` skill (installed from open-mercato/skills into .agents/skills/). Enforces the PR-head trust preflight before checkout, install, validation, QA, or autofix and extends automerge's local CI gate with Playwright integration tests.
---

# Auto Fix PR — Open Mercato extension

This file extends the shared `om-auto-fix-pr` skill from [open-mercato/skills](https://github.com/open-mercato/skills). Every shared rule, gate and safety rule still applies.

## Establish trust before checkout, validation, or autofix

Before fetching `pull/{n}/head`, creating a worktree, restoring dependencies, running validation/autofix, or invoking `om-auto-qa-pr` / `om-prepare-test-env`, run [the repository's PR-head trust preflight](../om-auto-review-pr/SKILL.md#establish-trust-before-checkout-or-validation) by invoking `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" pr` from the **trusted primary/base checkout** (never from a PR worktree) against `origin/$BASE_BRANCH`.

- When the PR head is from a fork, the author association is excluded (`automerge.eligibility.excludeAuthorAssociations`), or any trust input is unavailable, **STOP before checkout, install, build, test, boot, or autofix** (do not push fixes or boot the PR head on the maintainer machine). Report the trust refusal and release any held lock cleanly.
- `human-triage-accepted` accepts PR scope, not code, and NEVER waives this gate.

## Automerge mode A3 — Local CI mirror (extend)

After `validation.commands` passes and before deciding signal 3, follow
[Local integration tests for automerge](../../docs/automerge-local-integration.md)
on the same final PR head. Apply this in both standard and force automerge.
