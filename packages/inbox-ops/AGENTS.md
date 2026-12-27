# Inbox Ops

## Always

Keep the module ID `inbox_ops` and preserve tenant and organization scoping for every inbound email, attachment and proposal. Follow the core module API, event, encryption and attachment access guidelines. Use the module's attachment ledger for ingest retries and release.

## Ask First

Ask before changing inbox permissions, retention, or public webhook contracts.

## Never

Never expose extracted text in attachment listings or store provider download URLs.

## Validation Commands

Run `yarn workspace @open-mercato/inbox-ops typecheck` and focused Jest tests. Use only a disposable PostgreSQL database for the ingest suite.
