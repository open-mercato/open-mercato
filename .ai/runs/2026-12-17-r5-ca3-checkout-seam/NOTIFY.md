# Notify — 2026-12-17-r5-ca3-checkout-seam

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-17T09:45:00Z — run started
- Brief: wave-5 card CA3 — checkout seam on cartService (attempt fence, request-based lock, checkout view, token read, sales snapshot, conversion line map, replay, code release).
- External skill URLs: none
- Owner answers D-CA3-1…3 and RL-35 applied (see PLAN.md).

## 2026-12-17T10:02:40Z — checkpoint 1
- Steps 1.1–1.7 done; cart unit 771 pass, cart typecheck pass, checkout unit 769 pass, cart real-PG 80 pass.

## 2026-12-17T10:13:10Z — decision: gift-code row fix (Step 2.3b)
- TC-CART-LOCK-06 on real PostgreSQL found a pre-existing defect in lib/promotionContext.ts: a new gift line was created without an id (the PK is DB-generated), so its CartPromotionApplication row had cart_line_id null; on the next re-price the kept gift produced no application entry and the code-bearing rows were deleted, so the gift code was lost and the following re-price (e.g. cart.lock) removed the gift line.
- Fixed in-card (promotionContext.ts is already a CA3 file): the gift line gets its id at create time, and a kept gift line whose promotion already has a row keeps that row pointed at the line (code linkage carried over). Matches spec §6 (an entered code row survives until removed or lapsed) and rev 10.7 (gift row names its line). Unit tests fail without the fix.

## 2026-12-17T12:32:52Z — final gate
- validation.commands: build, generate, i18n x3, typecheck and build:app pass. yarn test: one failure caused by this branch, fixed (core's compat copy of the cart snapshot, Step 2.5b). The rest are unrelated: locale, module-facts CPU cap, sandbox harness, and a cli test that fails only under load. Details in final-gate-checks.md.
- Card checks: cart unit, typecheck and real-PG suites, checkout unit, module coupling and money checks all pass.

## 2026-12-17T12:46:28Z — run end
- Review pass: no blocker or major. Fixed 4 minors and 2 nits (3d93749884); declined 1 nit. Cart unit, PostgreSQL and typecheck plus checkout unit re-run green.
- PR #12950 flipped to ready; `in-progress` released. https://github.com/open-mercato/open-mercato/pull/12950
