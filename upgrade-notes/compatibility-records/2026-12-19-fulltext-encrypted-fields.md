---
kind: compatibility-record
---

## Full-text encrypted field default (2026-12-19)

For [#10175](https://github.com/open-mercato/open-mercato/issues/10175), `SEARCH_EXCLUDE_ENCRYPTED_FIELDS` now inherits the tenant data encryption setting when unset, blank or unrecognized. An explicit `false` retains legacy behavior. Explicit `true` continues to force exclusion.

`GET /api/search/settings/fulltext` (§7) keeps the same response shape. The flag's `default` reports the inherited setting and `value` reports the effective policy. The provider interface, index names, CLI and schema are unchanged. Rebuild existing full-text indexes after switching policies. Use token search to match encrypted names and retain query-time display enrichment. See the [provider specification](../../.ai/specs/2026-12-07-fulltext-search-providers.md#-migration--backward-compatibility).
