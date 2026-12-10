---
kind: compatibility-record
---

## PostgreSQL Search-Token Provider (2026-12-09)

Spec: `.ai/specs/2026-12-07-search-token-providers.md` (PR `#11895`, implemented in PR `#12074`). No database migration.

|Surface|Change|Classification|
|---|---|---|
|Package & exports (§4)|New MIT workspace package `@open-mercato/search-token-provider-postgres` exporting `searchTokenProvider` (`open-mercato/postgres`), `createPostgresSearchTokenProvider`, `SearchTokenDictionaryOverflowError`, and `POSTGRES_SEARCH_TOKEN_PROVIDER_ID`; new `@open-mercato/shared/lib/search/tokenProvider` export subpath|✓ ADDITIVE (STABLE)|
|Type interfaces (§2)|New `SearchTokenProvider` (contract version `1`), `SearchTokenPostgresSupport`, `SearchTokenHostCallbacks`, `SearchTokenLogicalProjection`, `SearchTokenReadContext`, `SearchTokenProviderDefinition`, `SearchTokenProviderRegistration`, `SearchTokenProviderManifest`, and `SearchTokenProviderError` (`SearchTokenProviderErrorCode` is additive-only)|✓ ADDITIVE (STABLE)|
|App provider registration & generated manifest (§14)|New optional app registration file `src/providers/search-token.ts` exporting `searchTokenProviders`; CLI generator emits `.mercato/generated/search-token-providers.generated.ts` exporting `searchTokenProviders: ReadonlyArray<SearchTokenProviderRegistration>`|✓ ADDITIVE (STABLE)|
|Existing `shared` search facades (§3, §4)|`packages/shared/src/lib/search/{tokenLookup,availability,dictionary,storageMode}` remain thin host facades preserving all existing exports, `<DB = SearchTokenDictionaryDatabase>` generics, `isSearchFilterOp`/`hasSearchFilter`, and `SearchTokenDictionaryOverflowError` identity; `lib/search/config.ts` stays browser-safe and `shared/src/index.ts` stays empty|✓ Preserved|
|Database schema, CLI commands, events, DI keys, API routes, ACL features|No change; `#11831` Emergency Security Exception and `@deprecated earliest-removal=0.13.0` bridges remain in effect|✓ n/a|

**Migration**: none required for existing apps; standalone apps opting into explicit app registration add `src/providers/search-token.ts`, wire `setSearchTokenProviderManifestLoader` in `src/bootstrap-common.ts`, and run `yarn generate`.
