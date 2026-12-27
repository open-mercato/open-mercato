---
kind: upgrade-note
spec: .ai/specs/2026-12-07-fulltext-search-providers.md
---

## Rebuild full-text indexes to remove decrypted fields (#10175)

With tenant data encryption enabled, new full-text documents omit fields in active encryption maps, presenter titles and subtitles, and descriptive link labels by default. Full-text-only searches lose matches on those values. Keep the `tokens` strategy enabled for name searches. Authorized results get their display names at query time.

1. Check `GET /api/search/settings/fulltext` for the effective `SEARCH_EXCLUDE_ENCRYPTED_FIELDS` value. Apply the same configuration to web and worker processes and restart them. Explicit `true` forces exclusion even with tenant encryption disabled. Explicit `false` preserves legacy indexing and can store plaintext.
2. For every affected tenant and organization, rebuild the full-text index under **Search Settings → Fulltext Search → Index Management**, or send an authenticated `POST /api/search/reindex` with `{"action":"reindex"}` in that scope. Run the full-text workers, wait for the queue and provider tasks to complete, then verify the stored documents. Repeat after rolling back the setting.
3. Review existing dumps, snapshots and backups separately under your retention policy. Reindexing only replaces live documents.

No database migration is required. The separate `mercato search reindex --tenant <id> --purgeFirst` command rebuilds the query index and can purge and rebuild vectors. It leaves the full-text index untouched.
