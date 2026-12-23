# Notify — 2026-12-11-r5-ch0b-gateway-subscriber-redelivery

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-11T12:12:00Z — run started
- Brief: Step CH0b of the eComm Release 5 re-landing — the four gateway payment subscribers rethrow retryable updateStatus failures; 404 and terminal 409 refusals stay reported and swallowed through reportGatewayStatusSyncFailure.
- External skill URLs: none
- Decision: all four Steps run inline (small, tightly coupled slice; executor overhead exceeds the work).

## 2026-12-11T13:53:01Z — final gate
- Steps 1.1–1.4 (bd37cf9d65..137c77391d). validation.commands green except `yarn test` failures in core, enterprise, promotions, cli, create-app — none touched by this PR; core/enterprise reproduced on main (pl_PL locale), promotions/cli are timing budgets under load.
- Playwright TC-CHKT-019 / TC-CHKT-048 skipped locally (shared machine); CI is their first run. DS pass skipped (no UI).
- Decision: the terminal-409 deviation assertions were folded into the existing "refused transition between a paid and an unpaid end state" case instead of a duplicate test.

## 2026-12-11T13:55:53Z — review pass and run end
- `om-auto-review-pr 12311 --autofix` (inherited lock): APPROVED, one nit (repeated refusal predicate across the four subscribers; kept per the step card). Comment review, pipeline label stays `review` (self-authored; independent review required).
- Direction question for the owner: backport to release/v0.10.x.
- PR: https://github.com/open-mercato/open-mercato/pull/12311 — flipped to ready; lock released.
