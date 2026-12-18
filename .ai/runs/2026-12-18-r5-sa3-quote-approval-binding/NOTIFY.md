# Notify — 2026-12-18-r5-sa3-quote-approval-binding

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-18T18:40:00Z — run started
- Brief: SA3 — bind a checkout quote's approval verdict server-side in `sales_quotes.approval_requirement` (trusted system caller only) and re-check it at `POST /api/sales/quotes/accept` (`409 quote_requires_approval`); the public quote page shows the server's refusal.
- External skill URLs: none
- Owner decisions: DEC-SA3-1 = B (total ceiling, `Fixes #9084`); DEC-SA3-2 = reference for now (cart withdraws, link fails closed), seam in CA7; recorded in PLAN.md only.
- Prerequisites on origin/main `11061c44e4`: present (SA4c #13101 merged, so no rebase needed).
