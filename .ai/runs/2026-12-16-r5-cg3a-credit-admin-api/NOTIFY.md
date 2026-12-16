# Notify — 2026-12-16-r5-cg3a-credit-admin-api

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-16T08:55:00Z — run started
- Brief: Release 5 re-landing step CG3a — staff credit-account API (list, detail, provisioning, audited limit/hold update command) and read-only ledger behind three credit ACL features; amounts as MoneyInput.
- External skill URLs: none
- Decision: CG6 runs in parallel on the same module (owner decision); shared files (setup.ts, data/validators.ts, record-locks-coverage.test.ts, spec changelog) edited minimally.
