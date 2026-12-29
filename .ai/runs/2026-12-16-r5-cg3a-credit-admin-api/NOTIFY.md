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

## 2026-12-16T14:27:30Z — final gate
- Exec deviation: Steps 3.1/3.2 were planned as dispatch but ran inline; a nested subagent could not be relied on to resume this run.
- TC-CGRP-035 first run failed on fixture user creation (11-char password under the 12-char policy); fixed as 3.4-gate-fix, re-run green. TC-CGRP-036 green.
- Interpretation: a second tenant's "detail" is the list with ?id= and answers 200 with no rows (makeCrudRoute has no 404 detail); PUT and ledger answer 404.
- yarn test failures are outside customer_groups (locale, load, harness env); module-facts.bc-guard CPU bound fails at 107–129 s on this loaded machine, cap not raised.

## 2026-12-16T14:31:02Z — run end
- om-auto-review-pr: nits only, posted as a comment review (self-approval blocked). PR marked ready: https://github.com/open-mercato/open-mercato/pull/12743
