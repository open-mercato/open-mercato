# Notify — 2026-12-16-r5-cg3a-credit-admin-api

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-16T08:55:00Z — run started
- Brief: Release 5 re-landing step CG3a — staff credit-account API (list, detail, provisioning, audited limit/hold update command) and read-only ledger behind three credit ACL features; amounts as MoneyInput.
- External skill URLs: none
- Decision: CG6 runs in parallel on the same module (owner decision); shared files (setup.ts, data/validators.ts, record-locks-coverage.test.ts, spec changelog) edited minimally.

## 2026-12-16T09:31:47Z — checkpoint 1
- Steps 1.1–2.3 done; targeted validation green (checkpoint-1-checks.md), including the real-Postgres suite (39 tests).
- Decision: PUT body and POST limit are parsed leniently by the route transport schemas so amount errors answer `400 invalid_amount` (the factory would otherwise answer a generic 400); the typed request schemas stay in data/validators.ts for types and openApi.
- Decision: undo answers the standard optimistic-lock 409 body when the account's updated_at moved after the logged edit (no new i18n key).
- Decision: shared helper lib/creditAccountScope.ts (new file) resolves an account inside the caller's tenant + organization scope for the command and the ledger route.
