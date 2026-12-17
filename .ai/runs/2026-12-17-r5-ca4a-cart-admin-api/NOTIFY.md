# Notify — 2026-12-17-r5-ca4a-cart-admin-api

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-17T15:45:00Z — run started
- Brief: wave-5 card CA4a — admin cart API (list, detail, forced re-price) and the generated total column.
- External skill URLs: none
- Owner answers RL-34 (D-CA4a-1 = A, allowlist) and RL-35 (unitPriceOverride in admin detail only) applied. CA3 (#12950) merged: its lib/storedBuyerRefresh.ts is reused with an admin caller.

## 2026-12-17T15:56:28Z — checkpoint 1
- Steps 1.1–1.5 done; cart unit 913 pass, cart typecheck pass, money check clean (1 allowlisted).

## 2026-12-17T15:56:28Z — decisions recorded
- List rows are mapped to the §10.2 camelCase row (transformItem), so `grandTotalGrossAmount` sits next to `currencyCode` as the spec names them.
- Detail keeps the envelope's §10.1 `cart.approval` unchanged and adds a top-level `approval: null` (the reference shape CA7 makes live).
- ADM-06 enumeration test lands with the re-price route (Step 2.1) so every commit stays green.

## 2026-12-17T17:21:42Z — final gate
- Full validation gate run (see final-gate-checks.md); all failures pre-existing or fixed on main. build:app needed the 16 GB heap. Playwright not run locally.
- Spec rev moved to 10.15 on the supervisor's note (CA10a #13017 takes 10.14).

## 2026-12-17T17:23:43Z — run end
- om-auto-review-pr --autofix: one major fixed (fail-open organization-scope lookup, 390621fc1f); COMMENT review posted (self-approval blocked).
- Labels review, feature, needs-qa, priority-medium, risk-high; PR marked ready: https://github.com/open-mercato/open-mercato/pull/13020
