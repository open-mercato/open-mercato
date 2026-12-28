# @open-mercato/fulltext-meilisearch

MIT-licensed stock Meilisearch full-text search driver (`open-mercato/meilisearch`, legacy alias `meilisearch`) implementing `@open-mercato/shared/lib/search/fulltext-provider` v1.

## Always

- Keep zero runtime dependency on `@open-mercato/search` or `@open-mercato/core`; depend only on `@open-mercato/shared` and `meilisearch`.
- Preserve `package.json` `openMercato.fulltextDriver` (`contractVersion: 1`, `id: "open-mercato/meilisearch"`, `edition: "oss"`, `legacyAliases: ["meilisearch"]`).
- Preserve `om_<tenantId>` index naming, keyless host support (`MEILISEARCH_HOST` without `MEILISEARCH_API_KEY`), and filter escaping (`escapeFilterValue`) on every Meilisearch filter expression.

## Validation Commands

```bash
yarn workspace @open-mercato/fulltext-meilisearch build
yarn workspace @open-mercato/fulltext-meilisearch typecheck
```
