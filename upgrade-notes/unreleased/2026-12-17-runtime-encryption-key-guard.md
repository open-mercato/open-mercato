---
kind: upgrade-note
---

## Production encryption key enforcement (#8593)

Production startup exits with code 1 when the effective tenant encryption secret or Forms master key is a value published in the Open Mercato repository. Weak or unset tenant keys produce a runtime warning. Before upgrading an affected installation, follow [Replace a published key](https://docs.openmercato.com/user-guide/encryption#replace-a-published-key). Preserve the effective lookup pepper and rotate or rewrap existing data before starting services. Treat data sealed with a published key as exposed.

Module authors should let `PublishedEncryptionKeyError` propagate through bootstrap and catch blocks. Use `isPublishedEncryptionKeyError` to recognize it across bundles. Third-party long-running commands should call `assertEncryptionKeyPolicy` before listening or consuming jobs.

Production full-app Compose now requires `MEILISEARCH_MASTER_KEY` (at least 16 bytes, also used as the app's API key) and `POSTGRES_PASSWORD`. For an existing PostgreSQL volume, supply its current password first, then rotate the database role password with `ALTER USER` and update deployment settings together. Production Compose defaults to `DEMO_MODE=false`. Set `DEMO_MODE=true` to retain the demo widgets.
