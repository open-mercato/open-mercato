# Notify — 2026-12-18-r5-ca5-cart-abandonment-codes

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-18T13:16:13Z — run started
- Brief: Step CA5 of the eComm Release 5 re-landing plan — K9 abandonment payload, code-reservation release on abandon/expire/merge, scope on cart.cart.merged/.adopted.
- External skill URLs: none
- Decision: D-CA5-1 = A (owner, 2026-12-18; plan §7.3 RL-41). SWP-05 cart half moves CA8 → CA5; undo-merge does not re-reserve.
- Prerequisites verified on origin/main 9dfad48fdc.
