# Notify — 2026-12-12-r5-cg2a-credit-schema

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-12T12:29:16Z — run started
- Brief: step CG2a of the eComm Release 5 re-landing plan — credit account and ledger tables, entities, validators, encryption maps and backfills, no behaviour.
- External skill URLs: none
- Claim run id: 81cb1c12-8656-4471-9448-94c7a14c3235
- Prerequisites verified on origin/main: CG1 #10005 (`termsCurrencyCode`, `Migration20261119194500_customer_groups.ts`), CG2a-0 #12306 merged (`MoneyColumns` in the spec).
- Decision: spec wins over the card (R4); differences D1–D8 logged in PLAN.md.
- Decision: every Step runs inline (small, tightly coupled slice; no executor dispatch).
