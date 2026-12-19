# Notify — 2026-12-19-r5-as6-retention-erasure

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-19T19:50:35Z — run started
- Brief: Step AS6 of the eComm Release 5 re-landing plan — retention, erasure and idle-close for selling conversations (wave-7 tracker #13311).
- External skill URLs: none
- Owner answers recorded: RL-3 (module-owned upgrade action, 0.12.0), RL-45 (erasure in AS6), RL-56 = D-AS6-1 A (follow-up #13309).
- Decision: CA8 #13312 merged — `cart.cart.purged` payload now also carries tenantId/organizationId; spec wording adjusted (PLAN difference 13).
