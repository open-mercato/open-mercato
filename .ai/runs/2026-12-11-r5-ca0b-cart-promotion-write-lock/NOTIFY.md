# Notify — 2026-12-11-r5-ca0b-cart-promotion-write-lock

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-11T12:01:13Z — run started
- Brief: Step CA0b of the eComm Release 5 re-landing plan — promotion writes and `cart.reprice` take the cart advisory lock and re-check status under it; `TC-CART-CONC-12` on real PostgreSQL with real commands.
- External skill URLs: none
- Decision: RL-14 (owner, 2026-12-11) — the in-lock loser of a promotion write or reprice answers `409 cart_not_active`; the pre-check keeps `423`.
- Decision: the race harness is cart-only and lives at `commands/__tests__/support/cartCommandRaceHarness.ts`. **CA6 and CA9a must extend this harness, not port a second one.**
