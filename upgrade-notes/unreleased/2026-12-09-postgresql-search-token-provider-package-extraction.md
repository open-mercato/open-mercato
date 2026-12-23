---
pr: 11895
spec: .ai/specs/2026-12-07-search-token-providers.md
---

## PostgreSQL search-token provider package extraction (#11895)

**Additive, no database migration.** Runtime PostgreSQL search-token storage-mode detection, dictionary lookup/allocation, positive/negative query predicates, ranked token search, and writer/maintenance SQL now live in the dedicated MIT package `@open-mercato/search-token-provider-postgres` (`open-mercato/postgres`), behind the logical server contract `@open-mercato/shared/lib/search/tokenProvider`. Spec: `.ai/specs/2026-12-07-search-token-providers.md`. Compatibility record: [PostgreSQL Search-Token Provider (2026-12-09)](../compatibility-records/2026-12-09-postgresql-search-token-provider.md).

- **Existing deployments & upgrades:** No schema migrations, no backfill beyond `#11831`, and no new environment variables are required. Existing imports from `@open-mercato/shared/lib/search/{tokenLookup,availability,dictionary,storageMode}` stay supported as thin host facades, and all `mercato query_index search-tokens:*` commands and `query_index.search_token.{swapped,rekeyed}` events keep their existing behavior across `legacy_v1`, `legacy_v1_with_shadow`, and `compact_v2`.
- **App registration (optional for existing apps, included in stock app & template):** Apps may register `@open-mercato/search-token-provider-postgres` explicitly in `src/providers/search-token.ts` exporting `searchTokenProviders` (generated into `.mercato/generated/search-token-providers.generated.ts` by `yarn generate` and wired in `src/bootstrap-common.ts`). Apps without `src/providers/search-token.ts` continue to use the stock PostgreSQL provider by default; a malformed explicit registration fails fast at bootstrap with `SearchTokenProviderError`.
- **Standalone apps upgrading manually:** Add `"@open-mercato/search-token-provider-postgres"` to `package.json`, copy `src/providers/search-token.ts` and the `setSearchTokenProviderManifestLoader` line in `src/bootstrap-common.ts`, and run `yarn generate`. Deploy web, workers, scheduler, and CLI with matching package versions.
