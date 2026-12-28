# Notify — 2026-12-23-r5-ca4b-cart-admin-ui

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-23T15:54:39Z — run started
- Brief: Step CA4b of the eComm Release 5 re-landing plan — admin cart list and detail pages with the forced Re-price action (wave 9, tracker #14189).
- External skill URLs: none
- Decision: D-CA4b-1 = A (owner answer 2026-12-23, RL-75) — neutral "Approval decided" badge; no API change.
- Decision: the list converts the FilterBar day range (yyyy-MM-dd) into ISO instants, because the API's lastActivityFrom/To require an ISO datetime with offset (the reference passed the raw day and would answer 400).

## 2026-12-23T19:15:42Z — final gate, review pass and run end
- Checkpoint 1 was folded into the final gate (all seven planned Steps landed before it). The gate passed in local mode; build:app needed a 16 GB heap; the yarn test failures are pre-existing locale, timing and bwrap noise in untouched packages. Details in final-gate-checks.md.
- Live QA on an ephemeral app found two defects: the approval filters ignored "No", and the list dates were truncated. Both were fixed in 4.1-qa-fix.
- Subagent delegation: one read-only reviewer, as the independent review pass. No critical or high findings; fixed in 4.2-review-fix (re-price warnings, reset on cart change, customer-id validation, no telemetry for 4xx, view-only wait, QA mail residue reverted).
- TC-CART-ADM-07 passes on b7ff4ab1e5 against the ephemeral app.
- Blocker (non-fatal): the 20 QA screenshots could not be attached. The upload to a qa-evidence-pr-14191 branch was denied by the run's permission settings, so the screenshots exist only on the run machine.
- PR: https://github.com/open-mercato/open-mercato/pull/14191 (ready for review; labels review, feature, needs-qa, priority-medium, risk-medium).
