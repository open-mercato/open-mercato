# Notify — 2026-12-14-r5-cg2b-credit-service

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-14T15:22:52Z — run started
- Brief: step CG2b of the eComm Release 5 re-landing plan — row-locked `customerCreditService` and `customerCreditServiceFactory` with Money amounts, the five credit events after commit, and the real-Postgres concurrency proof.
- External skill URLs: none
- Claim run id: 60975a5c-ebc3-4e2d-acbb-71c02590479f
- Prerequisites verified on origin/main `cdd9407c10`: CG2a #12388 (`CustomerCreditLedgerEntry`, `amount_` MoneyColumns, `customer_credit_ledger_entries_tenant_idempotency_unique`), CG2a-0 #12306 (`rescaleMoney` in spec §5.5), CG1 #10005 (`organizationId?` on `resolveTerms`, `optionalBaseCurrencyService`), shared Money API, `test:pg-integration` script.
- Decision: spec wins over the card (R4); differences D1–D13 logged in PLAN.md. The spec audit's no-go predates the spec remediation of 2026-11-19 and does not stop this step.
- Decision: every Step runs inline (no executor dispatch).
- Size target: ~1,300 code / ~2,400 test lines; split proposal CG2b-1/CG2b-2 only if the diff passes about twice that.
