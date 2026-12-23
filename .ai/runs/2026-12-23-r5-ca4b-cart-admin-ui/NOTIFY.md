# Notify — 2026-12-23-r5-ca4b-cart-admin-ui

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-23T15:54:39Z — run started
- Brief: Step CA4b of the eComm Release 5 re-landing plan — admin cart list and detail pages with the forced Re-price action (wave 9, tracker #14189).
- External skill URLs: none
- Decision: D-CA4b-1 = A (owner answer 2026-12-23, RL-75) — neutral "Approval decided" badge; no API change.
- Decision: the list converts the FilterBar day range (yyyy-MM-dd) into ISO instants, because the API's lastActivityFrom/To require an ISO datetime with offset (the reference passed the raw day and would answer 400).
