# Notify — 2026-12-27-r5-as3-proposal-authoring

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-27T09:30:00Z — run started
- Brief: Step AS3 of the eComm Release 5 re-landing plan — author, withdraw and re-author proposals (part .ai/plans/wave9-parts/AS3.md).
- External skill URLs: none
- Owner answers applied: RL-84 B, RL-85 A, RL-74 B.

## 2026-12-27T09:50:05Z — checkpoint 1
- Steps 1.1–2.6 done; targeted validation green (checkpoint-1-checks.md).
- Decision: withdraw that loses its conditional claim answers 409 `proposal_not_live` with the current status (spec §6.4 step 2), not the reference's idempotent 200.
- Decision: the counter SQL stamps `updated_at` from the application clock, monotonic (RL-74 B and AS5's cursor fix), instead of the card's `now()`.
- Decision: `reauthorProposalForMergeRetarget` returns `{ ...snapshot, replayed, linked }`; a lost compare-and-swap returns `linked: false` without throwing (AS4 consumes it).

## 2026-12-27T13:01:21Z — final gate
- Steps 3.1 and 3.2 were delegated to one executor subagent, run one after the other; both specs pass on the ephemeral runner (15/15). The executor found no implementation bugs.
- validation.commands: all pass except `yarn test`, whose failures are pre-existing (Polish locale, bc-guard budget, create-app sandbox); see final-gate-checks.md.

## 2026-12-27T13:31:05Z — review and run end
- Delegated an independent read-only review. Verdict: changes requested (1 major: a same-key re-author race; 3 minors). Fixed in 4.1-review-fix (c8455c88a5); the re-review is approvable. The Playwright re-run passed 15/15.
- The PR is marked ready and stays in `review` (the author cannot approve its own PR). Labels: review, feature, needs-qa, priority-medium, risk-high.
- Run ended. PR: https://github.com/open-mercato/open-mercato/pull/14570
