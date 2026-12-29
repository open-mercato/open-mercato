---
pr: 12003
spec: .ai/specs/2026-09-09-general-ledger-account-balances.md
---

## Ledger account creation: optional `Idempotency-Key`, keyless creates deprecated per organization (#12003)

**Additive database migration** (`Migration20261130142143`: new tables `ledger_idempotency_receipts`, `ledger_scope_states`).

`POST /api/ledger/accounts` accepts an optional `Idempotency-Key: <epoch>.<issue date YYYY-MM-DD>.<random>` header (at least 128 random bits). Read the epoch and issue date from `GET /api/ledger/idempotency`, save the key with the create intent before sending, and reuse it on every retry: a retry with the same key and body replays the original status and body with `Idempotency-Replayed: true`. Other outcomes: `503 idempotency_outcome_unknown` (with `Retry-After`) while the original is still pending, `422 idempotency_key_mismatch` for a different body, `409 idempotency_key_expired` after the 24-hour replay window (with the original outcome reference), `409 idempotency_key_unverifiable` for an older epoch or an issue date outside 30 days (nothing is reserved), and `400 idempotency_key_invalid` for a malformed key.

**Deprecation:** keyless account creation keeps working in this release. An operator switches an organization to required keys with `mercato ledger idempotency-cutover --tenant <id> --org <id>`; from then on a keyless create in that organization returns `428 idempotency_key_required`. Switch an organization only after at least one minor release with this note, after every client that creates accounts there sends the header (the account form, the default chart-of-accounts import and any integration), and after a restart/recovery test of each of them. The same flag enables the ledger reports (`GET /api/ledger/accounts/:id/balance`, `GET /api/ledger/reports/trial-balance`) for the organization; until it is on they return `503 reporting_not_activated`.

After a database restore or failover run `mercato ledger bump-epoch --tenant <id> --org <id>` for every affected organization, so keys and report page tokens from before the restore are refused. Run `mercato ledger sweep-idempotency` daily to drop stored responses after 24 hours and spent keys after 31 days (pending reservations are never removed). See `.ai/specs/2026-09-09-general-ledger-account-balances.md`, "Approved account-create migration".
