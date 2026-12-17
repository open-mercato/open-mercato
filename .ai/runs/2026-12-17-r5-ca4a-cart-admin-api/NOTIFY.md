# Notify — 2026-12-17-r5-ca4a-cart-admin-api

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-17T15:45:00Z — run started
- Brief: wave-5 card CA4a — admin cart API (list, detail, forced re-price) and the generated total column.
- External skill URLs: none
- Owner answers RL-34 (D-CA4a-1 = A, allowlist) and RL-35 (unitPriceOverride in admin detail only) applied. CA3 (#12950) merged: its lib/storedBuyerRefresh.ts is reused with an admin caller.
