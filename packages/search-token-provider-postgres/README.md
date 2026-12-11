# `@open-mercato/search-token-provider-postgres`

Stock PostgreSQL search-token provider for Open Mercato (`open-mercato/postgres`, contract version `1`).

Implements the logical `SearchTokenProvider` and `SearchTokenPostgresSupport` contracts over PostgreSQL `search_tokens` tables across `compact_v2`, `legacy_v1_with_shadow`, and `legacy_v1` storage modes with zero runtime dependencies on other `@open-mercato/*` packages.
