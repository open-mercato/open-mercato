# Notify — 2026-12-17-r5-cg3b-credit-adjust

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-17T09:47:06Z — run started
- Brief: Release 5 re-landing step CG3b — undoable `customer_groups.credit.adjust` command and `POST …/credit-accounts/:id/adjust` route with a signed MoneyInput amount; ledger entry and audit log commit together; undo appends the inverse entry. Fixes #8820. Part of #12949.
- External skill URLs: none
- No open owner decisions. CG7 runs in parallel in the same module (validators, locales, spec changelog); CG3b merges first and keeps TC-CGRP-033.
