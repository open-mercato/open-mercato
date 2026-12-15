# Search Tokens Compact Storage, Tokenization Policy, and Keyed Hashing

- **Status:** Approved — ready for implementation
- **Scope:** OSS
- **Issue:** [#11831](https://github.com/open-mercato/open-mercato/issues/11831) (sub-issue of [#8992](https://github.com/open-mercato/open-mercato/issues/8992); 2-domain HKDF split implemented in [#11995](https://github.com/open-mercato/open-mercato/issues/11995); closes the open probe-index question in [#11826](https://github.com/open-mercato/open-mercato/issues/11826); declines global n-gram `ILIKE` emulation in [#5383](https://github.com/open-mercato/open-mercato/issues/5383); respects [#11815](https://github.com/open-mercato/open-mercato/issues/11815) preflight timeouts; builds on [#11484](https://github.com/open-mercato/open-mercato/issues/11484)/[#11794](https://github.com/open-mercato/open-mercato/pull/11794), [#11862](https://github.com/open-mercato/open-mercato/issues/11862)/[#11869](https://github.com/open-mercato/open-mercato/pull/11869), [#11482](https://github.com/open-mercato/open-mercato/pull/11482), [#2718](https://github.com/open-mercato/open-mercato/issues/2718), [#10670](https://github.com/open-mercato/open-mercato/pull/10670), and [#10648](https://github.com/open-mercato/open-mercato/pull/10648))
- **Date:** 2026-12-07
- **Grounded on:** `origin/main` (`e650abe817f25cfa24d367f59dab7d5303f58e90`, package version `0.11.0`)
- **Related specs:**
  - `.ai/specs/2026-07-24-search-architecture-clarification-and-evolution.md`
  - `.ai/specs/2026-07-31-search-token-probe-index.md`
  - `.ai/specs/2026-09-04-customers-email-domain-blind-index.md`
  - `.ai/specs/2026-09-30-encryption-key-rotation-hardening.md`
  - `.ai/specs/2026-11-25-pluggable-kms-drivers.md`
  - `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md`

---

## TLDR

**Key Points:**
- On a synthetic 100k-entity multi-tenant benchmark dataset (1.67M records, 1.06M interactions), PostgreSQL's `search_tokens` table consumes **66.44 GB across 202.0M rows — 91% of the entire 68 GB database** — and uses unkeyed `SHA-256(token)` hashes that allow an offline dictionary of 3–4-character strings plus domain vocabulary to reverse **99.4% of rows** without encryption keys, undermining at-rest tenant data encryption on searchable PII fields.
- This specification combines **tokenization policy reduction** (removing the `search_text` aggregate from `search_tokens`, long-text prefix expansion, plaintext low-cardinality enums, icon/color metadata, duplicate parent copies on customer profiles, and indexer log/job tables), a **compact row + covering index layout** (`token_hash int8`, `entity_id uuid`, `field integer`, `entity_type`/`key_version smallint`, no surrogate `id` or raw `token` column), and **per-tenant HKDF keyed `HMAC-SHA256 → int8` hashing** into **one single-reindex cutover**.
- Measured impact on the 100k-entity benchmark dataset: table + index footprint drops **90% (66.44 GB → ~6.7 GB; 202.0M → 32.9M rows)** so the entire token index fits in page cache; steady-state write WAL per record drops **~12×** (and **~20×** after checkpoints); cold list lookups drop from **240 ms–22.8 s to 2–57 ms**; and offline dictionary reversal without keys drops from **99.4% to ~0%**.

**Scope:**
- **Single cohesive capability** executed as **two stacked implementation PRs within one release boundary** so operators perform the full reindex exactly once:
  - **Phase 1 (PR 1 — zero DB schema change, zero reindex):** additive `SearchFieldPolicy` contract (`enumFields`, `longTextFields`, `literalSearchFields`, `nonSearchableMetadataFields`) and `SearchEntityConfig.tokenParentSource` in `@open-mercato/shared/modules/search`; plaintext SQL `ILIKE` bypasses in both `HybridQueryEngine` and `BasicQueryEngine` with runtime `encryption_maps` + `custom_field_defs.config_json.encrypted` fallback; reader query-tokenization and `tenant_id =` / `IS NULL` preparation; single-SQL `UNION ALL` cross-source merge in `customers`; and the new keyed `HMAC-SHA256 → int8` / per-tenant HKDF / `key_version` / dual-read rotation helper API + unit/security tests in `@open-mercato/shared` (unwired from the live DB table).
  - **Phase 2 (PR 2 — single-reindex cutover):** tokenization policy enforcement (drop `search_text` tokens, whole-word long-text policy + `OM_SEARCH_LONG_TEXT_PARTIALS=false`, exact-match plaintext `enumFields` outside `DEFAULT_BLOCKLIST`, icons/colors, profile parent copies, indexer logs/jobs, `NON_DECOMPOSING_FOLDS` `ə`/`Ə`); deprecations (`OM_SEARCH_STORE_RAW_TOKENS`, `OM_SEARCH_HASH_ALGO`, `hashToken()`, `buildAggregateSearchFilter`, and `entity_indexes.doc.search_text` with `earliest-removal=0.13.0`); compact `search_tokens` schema + `search_token_entity_types` (`smallint`) / `search_token_fields` (`integer`) dictionaries + covering/narrow-entity/compact `presence_idx` (closing `#11826`); cutting over all 23 reader/writer/preflight sites (including `TokenSearchStrategy` DI wiring, `turbo.json`, and `env-setup.mjs`), ORM/RLS/data-exit contracts, `.env.example` parity (`template-env-parity.test.ts`), and `create-app` template mirrors (`yarn template:sync:fix` for `src/modules/example/**`); resumable shadow-table backfill + live dual-write + concurrent index build + atomic swap + optional legacy drop outside `yarn db:migrate` (respecting `#11815`); `UPGRADE_NOTES.md`; and full unit, PostgreSQL, parity, security, and Playwright integration tests.

**Explicitly Out of Scope (Deferred):**
- **GIN `int8[]` posting-array layout (~0.96 GB on benchmark):** requires rewriting every reader to array operators and exhibits slower cold rare list lookups (61–211 ms vs 2–6 ms covering B-tree); deferred as a future optional `SearchTokenStore` driver if needed.
- **External token store / separate Postgres database / Redis KV isolation:** unnecessary at ~6.7 GB; Redis KV loses Postgres RLS and proved slower on 100k-id joins (`example`: 402 ms vs 261 ms in-SQL).
- **Missing UI list filters for plaintext enums** (`Deals` `source`, `People`/`Companies` `temperature`, `Sales Documents` `status`): non-blocking UI enhancements tracked independently.
- **Async UI / queue-worker backfill orchestration:** the shadow-table backfill and rekey run through resumable `query_index search-tokens:*` CLI subcommands (matching `query_index reindex` and `entities rotate-encryption-key`); optional background-worker or admin-UI progress orchestration is deferred.
- **Global n-gram `ILIKE` emulation (`#5383`):** explicitly declined; plaintext `literalSearchFields` bypasses cover document numbers without bloating `search_tokens`, and any future encrypted last-N-digit search will use opt-in per-field `suffixLengths`.
- **Optional `pg_trgm` GIN indexes on plaintext document numbers:** additive operator/follow-up optimization; not required for `#11831`.

**Concerns:**
- **Non-additive §8 DB schema replacement on `search_tokens` & §13 startup fail-fast on key-less installs (PR 2):** replacing `search_tokens`'s column types and dropping `id` and `token`, refusing raw-token writes under `OM_SEARCH_STORE_RAW_TOKENS=true`, and failing fast (exit `78`) when `OM_SEARCH_ENABLED=true` with no key source (including `TENANT_DATA_ENCRYPTION=false` installs) require the `BACKWARD_COMPATIBILITY.md` Emergency Security Exception (dated entry, `UPGRADE_NOTES.md`, `security` label, and named core-team maintainer sign-off on PR 2), justified because `search_tokens` is a derived internal index and retaining unkeyed/plaintext token columns keeps the 99.4% dictionary-reversal exposure live.
- **Deterministic per-domain residual leakage (2-domain HKDF split implemented in `#11995`):** within a single tenant's HKDF domain, identical normalized tokens produce identical 64-bit hashes, so token frequency and co-occurrence remain observable to a database reader — the accepted trade-off of deterministic searchable indexes. Plaintext searchable columns (`info = 'om-search-token-v1'`, `SEARCH_TOKEN_HKDF_INFO`) and encrypted PII base/custom columns (`info = 'om-search-token-encrypted-v1'`, `SEARCH_TOKEN_ENCRYPTED_HKDF_INFO`, when `TENANT_DATA_ENCRYPTION` is enabled) use separate HKDF domains (`#11995`), closing the intra-tenant known/chosen-plaintext oracle against encrypted PII `token_hash` rows. Compact/shadow writers fail closed before any `DELETE`/`INSERT` when `TENANT_DATA_ENCRYPTION` is enabled and `encryptedFields` is `null`/`undefined`, ensuring encrypted PII is never hashed under the plaintext domain.
- **Dictionary capacities (`entity_type smallint` 32,767 / `field integer` 2,147,483,647):** `search_token_entity_types` uses `smallint` (`1..32,767`, warning at 25,000) while `search_token_fields` uses `integer` (`1..2,147,483,647`, warning at 1,500,000,000; fits inside the existing 2 B MAXALIGN tail padding with 0 extra heap/index bytes) with fail-closed overflow errors.

---

## Overview

Open Mercato's search architecture spans three physically independent stores (`search_tokens` in PostgreSQL, fulltext in Meilisearch, and vectors in pgvector/qdrant/chromadb), as documented in `.ai/specs/2026-07-24-search-architecture-clarification-and-evolution.md`. Unlike Meilisearch and vector stores, **`search_tokens` is mandatory on every deployment**: it powers both `TokenSearchStrategy` (always-available Cmd+K/global fallback) and encrypted-column `$ilike` filtering across list APIs and both query engines (`HybridQueryEngine` and `BasicQueryEngine`), because AES-GCM ciphertext with random IVs cannot be matched with SQL `ILIKE`.

This specification redesigns the `search_tokens` storage layer, tokenization policy, reader access paths, cryptographic hashing, and online upgrade pipeline so that `search_tokens` scales cleanly to multi-hundred-thousand-entity tenants while closing the unkeyed-hash privacy exposure on encrypted fields.

> **Market Reference**: We evaluated inverted-index field tokenization practices from **Elasticsearch / OpenSearch / Meilisearch** (separating `keyword`/enum fields, `text` full-word fields, and `search_as_you_type`/edge-ngram autocomplete fields instead of applying edge n-grams globally), PostgreSQL storage engineering (fixed-width aligned tuples, dictionary-encoded identifiers, covering B-tree `INCLUDE` indexes for index-only scans, and shadow-table atomic swap rebuilds), and searchable blind-index cryptography (**CipherSweet** / NIST SP 800-56C HKDF per-tenant keyed MAC derivation). We **adopted** metadata-driven per-field tokenization (`SearchFieldPolicy`), whole-word indexing on long text, fixed-width compact rows (`int8` + `uuid` + `integer` + `smallint`), covering B-tree index-only scans, per-tenant HKDF `HMAC-SHA256` truncated to 64 bits, and zero-downtime shadow-table cutover. We **rejected** Redis KV offloading (1.5 GB RAM per 100k-entity tenant, loss of Postgres RLS, slower large-ID joins), immediate GIN array conversion (reader rewrite cost and slower rare cold list lookups), global n-gram indexing for `#5383` (severe write/storage amplification), and a separate token-presence summary table (already evaluated and rejected in `2026-07-31-search-token-probe-index.md` due to drift risk).

---

## Problem Statement

Measured on `origin/main` against a synthetic 100k-entity benchmark dataset (100k customer entities, 1.06M interactions, 1.67M indexed records, tenant data encryption enabled, PostgreSQL 17, 8 vCPU / 16 GB RAM):

### 1. Storage, Page-Cache, and WAL Dominance
- `search_tokens` holds **202,022,051 rows** occupying **66.44 GB** (**91% of a 68 GB database**):
  - Heap: **49.53 GB** (~245 B/row due to wide `text` columns: `token_hash` 65 B hex, `entity_id` 37 B text UUID, `entity_type` 30 B text, `field` 11 B text, plus surrogate `id` 16 B and unused `token` column).
  - Five B-tree indexes: **16.90 GB** (`search_tokens_pkey` 8.38 GB on random UUID `id`, `search_tokens_presence_idx` 2.62 GB, `search_tokens_entity_idx` 2.13 GB, `search_tokens_lookup_idx` 2.10 GB, `search_tokens_tenant_token_hash_idx` 1.66 GB).
- At 66.44 GB against an 8–12 GB OS page cache, common postings evict to disk: cold list lookups on synthetic benchmark queries take **240 ms–22.8 s** (1-word synthetic name `"Lina"` 240 ms, 2-word synthetic name `"Elar Dell"` 1,209 ms, 10 hot words 22,767 ms) and cold global search reaches **70.3 s**.
- Every record mutation averages **120.9 token rows** (~5.5 ms steady / ~26 ms post-checkpoint; ~165 KB steady / **~1.48 MB post-checkpoint WAL** per record), saturating checkpoints and replication.

### 2. Redundant Tokenization & Missing Policy Separation
- **48.1% (97.2M rows)** come from the `search_text` aggregate field (`query_index/lib/document.ts:21,126-151`), which duplicates every other field's tokens a second time per record.
- **33.8M rows** come from prefix expansion on 16 long-text fields (descriptions, notes, email/interaction bodies).
- **14.6M rows** come from 21 low-cardinality plaintext enum fields (`status`, `lifecycle_stage`, `source`, `interaction_type`, `kind`, `temperature`, `cf:engagement_sentiment`, etc.) creating massive hot postings (up to 2.19M rows per hash).
- **13.8M rows** come from UI presentation metadata (`appearance_icon`, `appearance_color`, `next_interaction_icon`, `next_interaction_color`, `icon`, `color`).
- **9.6M rows** come from parent `customer_entities` fields copied onto `customer_person_profile` and `customer_company_profile` (`query_index/lib/indexer.ts:96-117`, `batch.ts:196-217,277-284`), tokenizing every customer field **4×** (entity field, entity `search_text`, profile field, profile `search_text`).
- **0.17M rows** come from `query_index` operational tables (`entity_index_jobs`, `indexer_error_logs`, `indexer_status_logs`) because `RESERVED_SYSTEM_ENTITY_TYPES` (`packages/shared/src/lib/entities/system-entities.ts:1-9`) and `TOKEN_EXCLUDED_ENTITY_TYPES` (`query_index/lib/search-tokens.ts:20`) omit them.
- `HybridQueryEngine` (`query_index/lib/engine.ts` — 8 sites: lines `906, 932, 1306, 1993, 2217, 2320, 2421, 3556`), `BasicQueryEngine` (`shared/lib/query/engine.ts` — 6 sites: lines `622, 649, 679, 754, 1309, 2154`), `not-ilike.ts` (lines `45, 60`), and `customer_accounts/api/admin/users.ts:408` still use prefix-expanding `tokenizeText` on reads rather than full-word query tokenization, which both reads hot prefix postings and breaks whole-word long-text queries.
- `HybridQueryEngine:93,2402-2411` hardcodes a one-off plaintext literal bypass for `phone_calls:phone_call` instead of a platform-wide extensible `SearchFieldPolicy`, and `BasicQueryEngine` does not resolve `custom_field_defs.config_json.encrypted` on `cf:*` filters.

### 3. Unkeyed Token Hash Exposure on Encrypted Fields
- `hashToken()` (`packages/shared/src/lib/search/tokenize.ts:115-118`) computes `crypto.createHash(cfg.hashAlgorithm).update(token).digest('hex')` (`sha256` default; `sha1`/`md5` accepted via `OM_SEARCH_HASH_ALGO`) with **no key, no salt, and no tenant scope**.
- Because every 3+-character prefix is indexed, an offline dictionary of all 3- and 4-character strings plus domain vocabulary reversed **99.4% of rows on the 100k-entity benchmark dataset** without any encryption key. Any actor with read access to the database, a replica, or a backup can recover most plaintext content of **encrypted** fields directly from `search_tokens` and correlate identical terms across tenants and installations. This is the exact same vulnerability class previously disclosed and fixed for lookup hashes in `#2718` (`hashForLookup` in `packages/shared/src/lib/encryption/aes.ts`).
- `OM_SEARCH_STORE_RAW_TOKENS=true` additionally allows writing raw plaintext into `search_tokens.token`, directly defeating keyed hashing.

### 4. Reindex Duration & Migration Safety
- Running `yarn mercato query_index reindex --tenant <tenantId> --force` on `origin/main` against the 100k-entity benchmark dataset took **32 min 36 s** (878 rec/s) and generated **18.17 GB WAL** even though ~1.51M records skipped token rewrites via unchanged-tally comparison.
- Because moving to keyed `HMAC-SHA256 → int8` hashes requires plaintext (decrypting encrypted source records), a SQL-only migration is impossible. An in-place `DELETE` + `INSERT` across 183M+ rows would generate severe dead-tuple bloat, require `VACUUM FULL`/`pg_repack`, and breach the `#11815` 5-minute encryption preflight timeout if executed inside `yarn db:migrate`.

---

## Proposed Solution

Deliver all storage, policy, reader, cryptographic, and operational changes under one unified specification, shipped across **two stacked implementation PRs within a single release boundary** so operators execute exactly one online reindex.

### Finalized Design Decisions

All architectural and product decisions below are finalized and binding:

| # | Topic | Finalized Decision | Rationale |
|---|---|---|---|
| **D1** | Plaintext enums (21 core fields + module-declared) | **Exclude plaintext enums from `search_tokens`**; rely on list filters + mandatory read-side plaintext SQL `ILIKE` bypass in both `HybridQueryEngine` and `BasicQueryEngine` when `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS=false`. Keep `enumFields` separate from `DEFAULT_BLOCKLIST` (exact-match, never `.includes()`). Auto-preserve tokens and disable SQL `ILIKE` bypass for **every** column returned by runtime `encryption_maps` (`getEncryptedFieldNames(..., { ignoreRuntimeHealth: true })`, plus parent `customer_entity` map for CRM profiles) — regardless of whether a `hashField` exists — and for `custom_field_defs.config_json.encrypted === true` on `cf:*`. | Saves ~3 GB (14.6M raw rows) and eliminates hot low-cardinality postings (`active`, `pending`, `web_form`). Plaintext SQL bypass prevents 0-row regressions on `$ilike` filters (`deals ?pipelineStage=`, `sales` `invoices`/`credit-memos`, `eudr`, `data_sync`, `wms`, `AdvancedFilter contains`). `hashField` only supports exact `=` lookups (never `$ilike`), so every encrypted column must keep tokens. Whole-value SQL union on lists stays a 100% additive future option without a second reindex. |
| **D2** | Prefixes in long text (16 core fields + multiline CFs) | **Whole words only** in long-text fields (`enablePartials: false` per field); short fields keep prefixes. Classify strictly by **field type / metadata** (never by value length): automatic for `cf:*` with `kind === 'multiline'` (`value_multiline`), declarative `SearchFieldPolicy.longTextFields` + defaults for base columns. Add `OM_SEARCH_LONG_TEXT_PARTIALS=false` env opt-out. | Saves 33.8M raw rows (~7 GB compact). Industry-standard UX (edge n-gram on short fields, full-word on bodies/notes). Predictable per field regardless of input length. |
| **D3** | Cross-source phrases (customer entity + profile) | **Drop parent copies from profile `search_tokens`** (keep `entity_indexes.doc` intact for presenters/engine); **merge sources per entity in a single SQL `UNION ALL` query** before `GROUP BY ... HAVING` in `customers/api/utils.ts` (list search) and via declarative `SearchEntityConfig.tokenParentSource` in `TokenSearchStrategy` (global Cmd+K search). | Saves 9.6M raw rows (~2 GB) and write duplication. Recovers all 179 lost `"Discuss pricing"` cross-source hits, removes the extra `mapScopedEntityIds` round-trip (~0 ms single-word, ~1–5 ms typical multi-word), and keeps `TC-SEARCH-006` / `TC-SEARCH-014` (searching person by `customer_entities.display_name` as one navigable profile row) 100% intact. |
| **D4** | `#5383` (`ILIKE`), env switches, extensibility & reindex bundle | Keep `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS=false` default; decline `#5383`. Extend `SearchFieldPolicy` additively (`enumFields`, `longTextFields`, `literalSearchFields`, `nonSearchableMetadataFields`) with `entityType@field` env overrides so core, external, and app modules configure bypasses/policies declaratively. Bypass `search_tokens` → plaintext SQL `ILIKE` in both engines for plaintext `enumFields` and `literalSearchFields` (doc numbers `order_number`, `quote_number`, `invoice_number`, `credit_memo_number`, plus `phone_calls` IDs), automatically falling back to tokens if encrypted. Bundle into Phase 2 reindex: drop `token` column + deprecate `OM_SEARCH_STORE_RAW_TOKENS`; deprecate `OM_SEARCH_HASH_ALGO`; extend `NON_DECOMPOSING_FOLDS` with `ə`/`Ə`; drop `search_text`, icons/colors, and indexer logs/jobs. | Eliminates hardcoded field lists in `QueryEngine` / `search-tokens.ts`; makes document-number suffix/separator searches (`1207`, `ZK 1/2026`) work without token bloat; bundles every reindex-requiring change (`NON_DECOMPOSING_FOLDS`, policy, keyed hash, compact schema) into one operator pass. |
| **D5** | Keyed hash (`HMAC-SHA256 → int8`), 2-domain HKDF split (`#11995`), missing-key & rotation | **Per-tenant 2-domain HKDF-SHA256** (`salt = 'tenant:<tenantId>'` from the tenant's KMS/Vault DEK; `salt = 'instance:global'` for `tenant_id IS NULL`): plaintext fields use `info = 'om-search-token-v1'` (`SEARCH_TOKEN_HKDF_INFO`), while encrypted base and custom fields use `info = 'om-search-token-encrypted-v1'` (`SEARCH_TOKEN_ENCRYPTED_HKDF_INFO`) when `TENANT_DATA_ENCRYPTION` is enabled. Both domains share one identical 15-bit `key_version = deriveSearchTokenKeyVersion(plaintextKey)` (`1..32767`, not in covering index) via paired `SearchTokenKeySet` cached as one paired LRU entry per `(scope, DEK)` (`DEFAULT_KEY_CACHE_MAX_ENTRIES = 1,000` preserved). Reads follow **Option (A)**: `resolveSearchTokenReadKeys` returns both domains per DEK by default (`[plaintext, encrypted]`, 2 keys steady-state / 4 during rotation) with an optional `domains` filter (used by `status`/`rekey` 15-bit collision checks to avoid false positives). Compact/shadow writes fail closed before `DELETE`/`INSERT` when `TENANT_DATA_ENCRYPTION` is enabled and `encryptedFields` is `null`/`undefined`. Truncate HMAC to first 8 bytes as **signed `int8`** (`readBigInt64BE`, passed as decimal string or `bigint`, never JS `number`). **Fail-fast on startup** if no key source is configured; **cache + fail-closed** on KMS outage; support **dual-read during rotation**. | True per-tenant AND cross-domain cryptographic isolation: blocks offline dictionary attacks, cross-tenant correlation, and intra-tenant known/chosen-plaintext oracles from plaintext columns against encrypted PII (`#11995`), while aligning with per-tenant rotation and Vault/OpenBao crypto-shredding. 64-bit collision bound at 10M distinct tokens/tenant is $p \approx 0.00027\%$ (0 collisions across the benchmark's 615k distinct hashes). Shared `key_version int2` fits inside existing 4-byte Postgres MAXALIGN padding (**0 bytes** heap overhead) and enables verifiable, resumable per-tenant rotation reindexing across both domains. |
| **D6** | Disclosure channel | **Disclose openly under `#11831`** (same spec, issue, and PR chain). No private infrastructure paths, private repo names, credentials, or secrets in public artifacts. | Same vulnerability class was already disclosed and fixed publicly in `#2718`; open delivery keeps the single-spec / 2-PR chain clean and auditable. |
| **D7** | Index set (~6.7 GB on benchmark) | **Covering lookup index** `(tenant_id, token_hash, entity_type, field, organization_id) INCLUDE (entity_id)` (~2.84 GB) + **narrow entity index** `(entity_type, entity_id)` (~0.29 GB) + **compact `presence_idx`** `(entity_type, tenant_id, organization_id)` (~0.24 GB, 11× smaller, < 1 ms with `#11482` `enable_seqscan=off`; closes `#11826`). Drop surrogate `pkey`, old `lookup_idx`, and old `tenant_token_hash_idx`. Normalize all `tenant_id` predicates to `=` / `IS NULL`. | Covering index delivers 2–57 ms cold list lookups (vs 107–976 ms lean) AND serves global `TokenSearchStrategy` via leading `(tenant_id, token_hash)`. Narrow entity index suffices because `#11869` already eliminated correlated `EXISTS` in both query engines. Compact `presence_idx` eliminates drift risk at negligible disk cost. |
| **D8** | Reindex strategy & 2-PR delivery | **Shadow table (`search_tokens_v2`) + live dual-write + resumable keyset CLI backfill + post-load index build + atomic swap + optional drop legacy**, executed outside `yarn db:migrate` (fresh/empty DBs flip instantly inside migration; respects `#11815`). Skip unchanged-tally comparisons against legacy 66 GB table and skip `entity_indexes` rewrites during backfill. Ship as **PR 1 (Phase 1 prep)** + **PR 2 (Phase 2 cutover)** in one release boundary. | Avoids 183M-row in-place `DELETE` bloat and `VACUUM FULL`/`pg_repack`, preserves 100% live search availability throughout upgrade, survives crashes/restarts cleanly, and splits review surface into two focused PRs without forcing two reindexes. |

### Alternatives Considered

| Alternative | Why Rejected |
|---|---|
| SQL-only compact migration (truncate existing `sha256` to `int8`) | Incompatible with keyed HMAC hashing, which requires plaintext (decryption of encrypted records). Shipping SQL-only first would force operators through two migrations/reindexes. |
| Installation-wide pepper instead of per-tenant HKDF | Leaves cross-tenant hash correlation intact within an installation and does not align with per-tenant Vault/OpenBao DEK rotation or crypto-shredding. |
| Lean lookup index (without `INCLUDE (entity_id)`, ~4.2 GB) | Cold list lookups degrade 17–100× (107–976 ms vs 2–57 ms covering) because Postgres must fetch random heap pages. Covering index at 6.7 GB still fits comfortably in page cache. |
| Wider entity index `(entity_type, entity_id, field, token_hash)` (+1.34 GB) | Only needed for correlated `EXISTS` queries, which PR `#11869` already rewrote to uncorrelated `IN (SELECT ...)` in both query engines. |
| Drop `presence_idx` and use a `search_token_presence` marker table (`#11826`) | Already tried and rejected in `.ai/specs/2026-07-31-search-token-probe-index.md` due to 4-writer drift risk; compact `presence_idx` shrinks 11× to ~0.24 GB on the 100k-entity benchmark. |
| GIN `int8[]` posting-array layout (~0.96 GB) | Requires rewriting every reader to array operators and is slower on rare cold list lookups (61–211 ms vs 2–6 ms); deferred as a future driver option. |
| Separate database or Redis KV store | Unnecessary once the table shrinks to ~6.7 GB; Redis KV requires ~1.5 GB dedicated RAM per 100k-entity tenant, drops Postgres RLS, and is slower on 100k-id result joins. |
| In-place `query_index reindex --force` over existing `search_tokens` | Baseline full reindex measurement (32.6 min, 18.17 GB WAL with 88% skip rate) proved in-place rewrite over 183M rows would cause severe bloat/WAL and require offline `VACUUM FULL` or `pg_repack`. |
| Emulate SQL `ILIKE` via global n-grams (`#5383`) | Multiplies `search_tokens` size further; plaintext `literalSearchFields` bypass solves document-number suffix/separator queries cleanly at zero storage cost. |

---

## User Stories / Use Cases

- **Platform Operator** upgrades an existing 100k-entity production database to the compact keyed `search_tokens` schema with zero search downtime, resumable backfill progress, and instant disk reclamation (~60 GB freed) without `VACUUM FULL` or exceeding the 5-minute migration preflight timeout.
- **Security / Compliance Officer** ensures that a database dump, read replica, or backup cannot reverse encrypted PII fields through offline dictionary attacks on `search_tokens`, and that per-tenant encryption key rotation (`entities rotate-encryption-key`) supports zero-outage dual-read rotation and verifiable completion via `key_version`.
- **Backoffice CRM User** searches People and Companies lists and global Cmd+K for cross-source phrases spanning base customer fields and profile/custom fields (e.g. `"Discuss pricing"`), Azerbaijani names containing `ə`/`Ə`, and document numbers by trailing digits or separators (`1207`, `ZK 1/2026`), receiving fast results even on a cold cache.
- **Module / Extension Developer** configures `enumFields`, `longTextFields`, `literalSearchFields`, `nonSearchableMetadataFields`, and `tokenParentSource` declaratively in their module's `search.ts` (including external/app modules under `apps/<app>/src/modules/*/search.ts`) without patching core query engines or token writers.

---

## Architecture

### System Data Flow

```mermaid
flowchart TD
  subgraph WritePath["Write & Indexing Path (Phase 2 Cutover)"]
    M["Entity CRUD / Reindex"] --> IDX["query_index (indexer.ts / batch.ts)"]
    IDX --> DOC["entity_indexes.doc (unchanged shape)"]
    IDX --> POL["SearchFieldPolicy + Runtime encryption_maps + CF defs"]
    POL --> TOK["Tokenizer (short: prefixes | longText: whole words | enums/icons/parent: skip if plaintext)"]
    TOK --> HKDF["Per-Tenant HKDF-SHA256 -> HMAC-SHA256 -> int8 + key_version"]
    HKDF --> DICT["Dictionary Cache (entity_type -> smallint, field -> integer)"]
    DICT --> MODE{"Storage Mode"}
    MODE -->|compact_v2| ST2["search_tokens (compact int8/uuid/int4/int2)"]
    MODE -->|legacy_v1_with_shadow| DUAL["Dual-Write: legacy search_tokens + search_tokens_v2"]
  end

  subgraph ReadPath["Read Path (Phase 1 Prep + Phase 2 Cutover)"]
    Q["List API / QueryEngine / Global Cmd+K"] --> BYPASS{"Plaintext enumField or literalSearchField?"}
    BYPASS -->|Proven plaintext via encryption_maps + CF defs| ILIKE["Direct SQL ILIKE / Containment"]
    BYPASS -->|Encrypted or general text| RKEY["Resolve Read Keys (current + rotation old) via HKDF Cache"]
    RKEY --> RDICT["Dictionary Lookup (entity_type -> smallint, field -> integer)"]
    RDICT --> SQL["Covering Index Lookup / Single-SQL UNION ALL Merge"]
    SQL --> ST2
  end
```

### Online Shadow-Table Cutover Lifecycle

```mermaid
stateDiagram-v2
  [*] --> EmptyFresh: yarn db:migrate on empty search_tokens
  EmptyFresh --> Completed: Instant in-place compact DDL (<10ms)

  [*] --> DualWrite: yarn db:migrate on populated legacy search_tokens
  DualWrite --> Backfilling: mercato query_index search-tokens:backfill
  Backfilling --> Backfilling: Crash/resume via keyset cursor in search_token_backfill_state
  Backfilling --> ReadyToSwap: search-tokens:build-indexes (CONCURRENTLY, covering + presence valid)
  ReadyToSwap --> Completed: search-tokens:swap (atomic RENAME + cache flush)
  Completed --> LegacyDropped: search-tokens:drop-legacy (--drop-legacy)
```

### 1. Extensible `SearchFieldPolicy` & Registry (Phase 1)

`packages/shared/src/modules/search.ts` extends `SearchFieldPolicy` additively (all fields optional, zero breaking changes) and migrates `_searchModuleConfigs` onto `globalThis[Symbol.for('@open-mercato/shared/search-module-configs')]` (per `.ai/lessons/global-registries-in-publishable-packages-must-use.md`) so standalone Next.js bundles, workers, and CLI processes share one authoritative policy map:

- `enumFields?: string[]` — exact field names (case-insensitive, never substring `.includes()`) excluded from `search_tokens` when proven plaintext and routed via SQL `ILIKE` bypass in `HybridQueryEngine` and `BasicQueryEngine`.
- `longTextFields?: string[]` — exact field names tokenized as whole words only (unless `OM_SEARCH_LONG_TEXT_PARTIALS=true`). Custom fields with `custom_field_defs.kind === 'multiline'` (`value_multiline`) are classified as long text automatically without manual listing.
- `literalSearchFields?: string[]` — exact field names (document numbers, external call IDs, codes) that bypass `search_tokens` for direct SQL `ILIKE` when proven plaintext, automatically falling back to `search_tokens` if encrypted at runtime.
- `nonSearchableMetadataFields?: string[]` — exact field names for UI presentation metadata (icons, colors) omitted from `search_tokens` when proven plaintext.
- `SearchEntityConfig.tokenParentSource?: SearchTokenParentSource` — declarative 1:1 parent-entity link (`{ entityId, joinTable, profileIdColumn?, parentIdColumn, parentFields? }`) used by `TokenSearchStrategy` for single-SQL `UNION ALL` merging and by `query_index` writers to skip parent copies on child profiles without hardcoding `customers` inside `packages/search` (preserving module decoupling).

**Policy Resolution Precedence (pure, memoized on `globalThis` and rebuilt on `registerSearchModuleConfigs`):**
1. Built-in platform defaults (exact-match lists, separate from `DEFAULT_BLOCKLIST`):
   - Default `enumFields`: `status`, `lifecycle_stage`, `source`, `kind`, `temperature`, `activity_type`, `interaction_type`, `pipeline_stage`, `body_format`, `visibility`, `priority`, `direction`, `ingest_status`, `fulfillment_status`, `payment_status`, `totals_mode`, `amounts_mode`, `currency_code`, `value_currency`, `role`, `channel`, `severity`, `scope`, `document_kind`, `context_type`, `todo_source`, `consent_type`, `category`, `commodity`, `origin_country`, `plot_type`, `overall_tier`, `conclusion`, `action_type`, `claim_type`, `warranty_status`, `quarantine_status`, `disposition`, `line_status`, `qc_status`, `theme_mode`, `pricing_mode`, `checkout_type`, `default_locale`, `default_currency_code`, `product_type`, `uom_rounding_mode`, `excise_category`, `primary_currency_code`, `gtin_type`, `display_mode`, `schedule_type`, `project_type`, `author_kind`, `grouping`, `rounding_direction`, `routed_via`, `mime_type`, `channel_provider_key`, `recipient_type`, `source_entity_type`, `source_type`, `reference_type`, `actor_role`, `provider_key`.
   - Default `longTextFields`: `description`, `body`, `notes`, `content`, `summary`, `comment`, `comments`, `internal_notes`, `reason`, `raw_text`, `raw_html`, `cleaned_text`, `content_text`, `content_html`, `body_html`, `loss_notes`, `fault_description`, `inspection_notes`, `resolution_summary`, `normalized_text`, `seo_description`, `decision_comment`, `execution_error`, `processing_error`, `failure_reason`, `error_message`, `rejection_reason`, `text`.
   - Default `nonSearchableMetadataFields`: `appearance_icon`, `appearance_color`, `next_interaction_icon`, `next_interaction_color`, `icon`, `color`, `primary_color`, `secondary_color`, `background_color`, `capacity_unit_icon`, `capacity_unit_color`.
   - Default `literalSearchFields`: empty globally; declared per entity in module `search.ts` (`sales:sales_order` → `['order_number']`, `sales:sales_quote` → `['quote_number']`, `sales:sales_invoice` → `['invoice_number']`, `sales:sales_credit_memo` → `['credit_memo_number']`, `phone_calls:phone_call` → `['external_call_id', 'external_conversation_id', 'provider_key']`, replacing the hardcoded `phoneCallLiteralSearchFields` in `HybridQueryEngine:93,2402-2411`).
   - Core module `search.ts` declarations additionally register explicit per-entity entries (including `customers:customer_entity` and `customers:customer_interaction` policy entries, `customers:customer_person_profile` / `customer_company_profile` `tokenParentSource`, `sales` document entities, and `phone_calls/search.ts`) so module owners have visible, self-documenting policies and custom/external modules follow the exact same convention.
   - **Mandatory policy-only entry guard (prevents Cmd+K / Meilisearch / Vector leakage & satisfies `global-search-acl.test.ts`):** Every policy-only `search.ts` entry that must NOT appear in global Cmd+K, Meilisearch/Vector indexing, or search status UI MUST declare **both** `enabled: false` AND valid owning `aclFeatures` (`phone_calls:phone_call` → `enabled: false, aclFeatures: ['phone_calls.view']`; `customers:customer_entity` → `enabled: false, aclFeatures: ['customers.people.view']`; `customers:customer_interaction` → `enabled: false, aclFeatures: ['customers.activities.view']`). `resolveEntitySearchFieldPolicy()` reads `getSearchModuleConfigs()` regardless of `enabled: false` (matching `resolveSearchTokenIndexGates` in `packages/core/src/modules/query_index/lib/search-entity-policy.ts:67-70`).
2. Module `search.ts` declarations (`fieldPolicy.enumFields`, `longTextFields`, `literalSearchFields`, `nonSearchableMetadataFields`) merge additively for their `entityId`.
3. Environment overrides (`OM_SEARCH_ENUM_FIELDS`, `OM_SEARCH_LONG_TEXT_FIELDS`, `OM_SEARCH_LITERAL_SEARCH_FIELDS`) parsed with `parseCommaSeparatedList` using `field` (global) or `entityType@field` (entity-scoped) syntax, with optional leading `-` (`-entityType@field` or `-field`) to opt a specific field **out** of a default class without code edits.
4. **Runtime encryption override (highest precedence, fail-closed):**
   - For base columns: resolved via `TenantDataEncryptionService.getEncryptedFieldNames(entityType, tenantId, null, { ignoreRuntimeHealth: true })` (plus parent `customers:customer_entity` map when resolving a CRM profile). **Every** column returned by `getEncryptedFieldNames` — regardless of whether a companion `hashField` exists (because `hashField` supports exact `=` lookups only, never `$ilike`) — is NEVER omitted from `search_tokens` and NEVER routed to SQL `ILIKE` bypass! Note: `getEncryptedFieldNames` returns `Promise<string[]>` and **throws** on DB/SQL errors (`tenantDataEncryptionService.ts:1329-1345`; `BasicQueryEngine.resolveKnownEncryptedLikeFields` wraps it in `try/catch` to return `null`). Both readers and writers (`search-tokens.ts`, `batch.ts`, backfill) MUST wrap `getEncryptedFieldNames` in `try/catch` and fail closed (keep tokens / never run plaintext `ILIKE`) on any thrown error or `null` sentinel.
   - For `cf:*` custom fields: resolved via `custom_field_defs.config_json.encrypted === true` (added to **both** `HybridQueryEngine` and `BasicQueryEngine`, and read via batched `custom_field_defs` queries in `indexer.ts`, `batch.ts`, and shadow backfill). An encrypted custom field NEVER takes an enum/literal plaintext bypass and ALWAYS keeps tokens (whole-word if `kind === 'multiline'`, prefixes otherwise). Both query engines preserve `meta.ciphertextSearchWarnings` across result replacement without leaking scope IDs or search terms (`.ai/lessons/query-diagnostics-must-survive-result-replacement.md`).

### 2. Per-Tenant HKDF Keyed Hashing & Rotation (Phase 1 API, Phase 2 Cutover, 2-Domain Split `#11995`)

New shared module `packages/shared/src/lib/search/tokenKey.ts` (with an explicit export entry in `packages/shared/package.json`):

1. **Paired 2-Domain Derivation (`deriveSearchTokenKeySet` / `deriveSearchTokenKey`, `#11995`):**
   - Inputs: `dekBytes: Buffer` (32 bytes), `scope: { tenantId: string | null }`.
   - Explicit tenant/instance salt and 2-domain HKDF `info` separation:
     - `salt = scope.tenantId ? Buffer.from(\`tenant:${scope.tenantId}\`, 'utf8') : Buffer.from('instance:global', 'utf8')`
     - Plaintext fields: `info = Buffer.from(SEARCH_TOKEN_HKDF_INFO, 'utf8')` (`'om-search-token-v1'`).
     - Encrypted base and custom (`cf:*`) fields (when `TENANT_DATA_ENCRYPTION` is enabled): `info = Buffer.from(SEARCH_TOKEN_ENCRYPTED_HKDF_INFO, 'utf8')` (`'om-search-token-encrypted-v1'`).
   - `deriveSearchTokenKeySet(dekBytes, scope)` derives both 32-byte keys (`plaintextKey`, `encryptedKey`) via `Buffer.from(crypto.hkdfSync('sha256', dekBytes, salt, info, 32))` and returns a paired `SearchTokenKeySet` (`{ plaintext, encrypted, keyVersion, scope }`). `deriveSearchTokenKey(dekBytes, scope, domain = 'plaintext')` selects a single domain from the paired set.
   - Never uses the raw AES-GCM DEK directly as the HMAC key, and prevents any plaintext column `token_hash` from matching or acting as a known/chosen-plaintext oracle against encrypted PII `token_hash` rows within the same tenant.
2. **Shared Key Version (`deriveSearchTokenKeyVersion`):**
   - Uses RFC 5869 HKDF-SHA256 with a dedicated domain salt/info so `key_version` derivation is cryptographically domain-separated from raw `HMAC-SHA256(derivedKey, normalizedToken)` token hashing:
     - `const domain = Buffer.from('om-search-token-key-version-v1', 'utf8')`
     - `const digest = Buffer.from(crypto.hkdfSync('sha256', plaintextKey, domain, domain, 2))`
   - `const version = (digest.readUInt16BE(0) % 32767) + 1` (deterministic positive `int2` in `1..32767`; `0` reserved as unversioned sentinel).
   - Both `plaintext` and `encrypted` keys in a `SearchTokenKeySet` share this identical 15-bit `keyVersion = deriveSearchTokenKeyVersion(plaintextKey)` so rotation status and `search-tokens:rekey` track one DEK version per tenant across both domains.
3. **Token Hashing & Fail-Closed Domain Assignment (`hashSearchToken` / writers):**
   - `const digest = crypto.createHmac('sha256', derivedKey).update(normalizedToken, 'utf8').digest()`
   - Returns `{ hash: digest.readBigInt64BE(0).toString(), keyVersion }` (signed 64-bit integer as canonical decimal string for `pg`/Kysely; never JS `number`).
   - Writers (`search-tokens.ts`, `search-tokens-backfill.ts`) resolve a paired `SearchTokenKeySet` once per record/batch via `resolveSearchTokenWriteKeySet`, tag each normalized token with `domain: 'encrypted' | 'plaintext'` (resolving encrypted base columns unconditionally when `TENANT_DATA_ENCRYPTION` is enabled — no enum/metadata candidate short-circuit — and gating `custom_field_defs.config_json.encrypted === true` on `isTenantDataEncryptionEnabled()`), and hash each token with `token.domain === 'encrypted' ? writeKeySet.encrypted : writeKeySet.plaintext`.
   - **Fail-closed compact/shadow writes:** when `TENANT_DATA_ENCRYPTION` is enabled and `encryptedFields` is `null` or `undefined`, compact/shadow write helpers (`buildCompactSearchTokenRows`, `writeCompactRecordToTable`, `writeCompactBatchToTable`, `backfillLockedCandidateBatch`) throw a sanitized error **before** executing any `DELETE` or `INSERT`, keeping existing tokens intact so encrypted PII is never hashed under `'om-search-token-v1'`.
4. **Key Material Resolution (strictly through `serviceKeys.ts` / `KmsService` — NEVER direct `.getDek()`, `.getTenantDek()`, or `.createTenantDek()`, keeping `encryption-key-getter-callers.test.ts` green):**
   - **Paired key-set API:** `resolveSearchTokenWriteKeySet` and `resolveSearchTokenReadKeySets` resolve paired `SearchTokenKeySet` objects (one per DEK; deduplicated by `plaintext.key`, current DEK always index `0`). `resolveSearchTokenWriteKey(scope, deps, { domain })` selects a single write domain (default `'plaintext'`).
   - **Option (A) Dual-Domain Read Keys (`resolveSearchTokenReadKeys`):** by default (`options.domains` omitted), `resolveSearchTokenReadKeys(scope, deps, options?)` expands each resolved `SearchTokenKeySet` to both domains (`['plaintext', 'encrypted']` → **2 keys steady-state**, **4 keys during single-old-key rotation**), so all search readers transparently match both plaintext and encrypted PII tokens. Callers checking 15-bit `key_version` collisions across DEKs (`search-tokens:status`, `search-tokens:rekey`) pass `{ domains: ['plaintext'] }` (or call `resolveSearchTokenReadKeySets` directly) so the plaintext and encrypted keys derived from one DEK — which intentionally share one `keyVersion` — never trigger false-positive `keyVersionCollisionWithOldKey` warnings or forced rekeys.
   - **Tenant scope (`tenantId !== null`):**
     - **Write key set:** when `TENANT_DATA_ENCRYPTION` is enabled, calls `requireServiceWriteDek(service, tenantId, { secret: true })` (or `resolveWriteDek(kms, tenantId, { createIfMissing: true })` in CLI/bootstrap paths without an active `TenantDataEncryptionService`). Any KMS throw (`VaultKmsError`, `TenantDataEncryptionError`) or `null` return MUST be caught and normalized to `EncryptionUnavailableError`, ensuring `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` can **never** disable keyed hashing. When `TENANT_DATA_ENCRYPTION=false`, derives from the configured instance key material with `salt = 'tenant:<tenantId>'` (preserving per-tenant separation even when column encryption is off, while still failing closed with `EncryptionUnavailableError` if no key is configured).
     - **Read key sets (dual-read rotation):** collects `[...resolveServiceReadDeks(service, tenantId)]` (which returns Vault current DEK + env fallback DEK when configured) PLUS derived DEK from `TENANT_DATA_ENCRYPTION_OLD_KEY` (if configured, resolved via a new exported bounded helper `deriveTenantDekWithSecret(secret, keyId)` in `packages/shared/src/lib/encryption/kms.ts` backed by the shared `derivedTenantKeys` `BoundedTtlMemo` — async `crypto.pbkdf2`, 15 min TTL, 1,000 cap, **never** per-request `pbkdf2Sync` and **never** `createDerivedKeyKmsService()`, which uses an unbounded-TTL closure `Map` that throws `ROTATION_COVERAGE_UNSUPPORTED` at 10,000 entries!) PLUS previous instance key (`OM_SEARCH_TOKEN_OLD_INSTANCE_KEY` / `LOOKUP_HASH_OLD_PEPPER`) when encryption is off. Deduplicates by derived key-set plaintext key bytes; current DEK is always index `0`.
   - **Null-tenant scope (`tenantId === null`, e.g. tenant-global catalogues) — mode-aware & fail-closed (NEVER `AUTH_SECRET`):**
     - **Write key set:**
       1. If `OM_SEARCH_TOKEN_INSTANCE_KEY` is configured: use it directly (SHA-256 normalized to 32-byte IKM) across all deployments.
       2. Else if `describeKmsMode(kms)` is `'vault'`, `'vault+env-fallback'`, or `'driver:*'` (or `isVaultAddressConfigured()`): resolve KMS system key `system:query_index:search_token` via `resolveWriteDek(kms, 'system:query_index:search_token', { createIfMissing: true })` and **fail closed with `EncryptionUnavailableError`** on BOTH any KMS throw AND a `null` return (e.g. `VAULT_ADDR` set with missing `VAULT_TOKEN`, where `FallbackKmsService.resolveTenantWriteDek` returns `null` at `kms.ts:281` — NEVER fall through to env keys!). For strict explicit drivers (`open-mercato/openbao`, `.ai/specs/2026-11-25-pluggable-kms-drivers.md:152,157`) where normal writes refuse unprovisioned slots, provision `system:query_index:search_token` during `mercato init` / `search-tokens:backfill` setup.
       3. Else (non-Vault / non-explicit-driver deployments — `env-key` or `TENANT_DATA_ENCRYPTION=false`): check in order `LOOKUP_HASH_PEPPER` → `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` → `TENANT_DATA_ENCRYPTION_KEY` → non-production `ALLOW_DERIVED_KMS_FALLBACK=true` dev key (`kms.ts:321-337`). (Checking `LOOKUP_HASH_PEPPER` before `DerivedKmsService` prevents `DerivedKmsService` from shadowing `LOOKUP_HASH_PEPPER` when encryption is enabled with an env key.)
     - **Read key sets:** same mode-aware current key plus `OM_SEARCH_TOKEN_OLD_INSTANCE_KEY`, `LOOKUP_HASH_OLD_PEPPER`, `TENANT_DATA_ENCRYPTION_OLD_KEY` (via `deriveTenantDekWithSecret`), and `resolveReadDeks(kms, 'system:query_index:search_token')` (on Vault / `driver:*` deployments) for rotation dual-read.
   - **Superadmin cross-tenant scope (`scope.tenantId === undefined`, e.g. `GET /api/auth/users?search=...` / `?name=...` without an active tenant filter):**
     - `packages/core/src/modules/auth/api/users/route.ts:318-319,354-357` passes `tenantId: undefined` when a superadmin searches users across all tenants plus global (`tenant_id IS NULL`) superadmin accounts.
     - In `compact_v2`, enumerate the distinct authorized non-null tenant IDs in deterministic keyset pages using `search_tokens_presence_idx`. `OM_SEARCH_MAX_CROSS_TENANT_SCOPES` (default `500`) bounds the number of tenant scopes per query, and every page is processed. Resolve keys and match `(st.tenant_id, st.token_hash)` against each page's values. Query the authorized null-tenant scope once with the instance keys. Apply multi-word matching within each tenant scope and deduplicate matching entity IDs across pages before applying API ordering, counts or pagination. Propagate key resolution failures under the existing fail-closed read policy.
5. **Caching & Failure Semantics:**
   - Bounded TTL LRU cache on `globalThis[Symbol.for('@open-mercato/shared/search-token-key-cache')]`: exports `SEARCH_TOKEN_KEY_CACHE_TTL_MS = 15 * 60 * 1000` (matching `DEK_CACHE_TTL_MS` in `tenantDataEncryptionService.ts:70`), max entries aligned with `OM_KMS_DERIVED_KEY_CACHE_MAX_ENTRIES` (`DEFAULT_KEY_CACHE_MAX_ENTRIES = 1_000`), keyed by `(scopeKey, dekFingerprint)` and storing **one paired `SearchTokenKeySet` entry per `(scope, DEK)`** (preserving the 1,000-entry capacity without 2× LRU pressure from the second domain) so DEK rotation/invalidation naturally misses and never serves a stale derived key.
   - **Decoupled DEK invalidation hook (no circular imports):** export `registerDekInvalidationListener(fn)` / `notifyDekInvalidated(tenantId)` via `globalThis` from `packages/shared/src/lib/encryption/kms.ts`, invoke `notifyDekInvalidated(tenantId)` from all four invalidation paths — `HashicorpVaultKmsService.invalidateDek` (explicit override calling `super.invalidateDek(tenantId)`), `FallbackKmsService.invalidateDek` (`kms.ts:298`), `SelectedKmsDriverService.invalidateDek` (`packages/shared/src/lib/encryption/kms-driver.ts:371`), and `TenantDataEncryptionService.invalidateDek` (`tenantDataEncryptionService.ts:1309`) — and have `tokenKey.ts` register `clearSearchTokenKeyCache` on load.
   - **Startup fail-fast:** `assertSearchTokenKeyConfigured(kms)` branches explicitly on `const mode = describeKmsMode(kms)` (NEVER `kms.isHealthy()`, because `NoopKmsService.isHealthy()` returns `true` at `kms.ts:340`!):
     - When `mode === 'disabled'` (`TENANT_DATA_ENCRYPTION=false`): requires an explicit env key (`OM_SEARCH_TOKEN_INSTANCE_KEY`, `LOOKUP_HASH_PEPPER`, `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, `TENANT_DATA_ENCRYPTION_KEY`, or non-prod `ALLOW_DERIVED_KMS_FALLBACK=true`).
     - When `mode !== 'disabled'` (`TENANT_DATA_ENCRYPTION` enabled): requires `mode !== 'none'` AND `kms.isConfigured?.() !== false` (accepting `'vault'`, `'vault+env-fallback'`, `'env-key'`, `'custom'` from `kms.ts:501`, and configured `'driver:*'`; failing fast on `'none'` or misconfigured Vault/`FallbackKmsService` even if env fallback/pepper vars are present, so startup never passes when runtime tenant writes will fail closed).
     - Memoized per `(mode, configured, envFingerprint)` so per-request `bootstrap(container)` incurs zero overhead. Runs in `packages/core/src/bootstrap.ts` (`bootstrap` & `bootstrapProcessRoot`, skipped during Next.js static build `process.env.NEXT_PHASE === 'phase-production-build'` so `yarn build:app` succeeds without runtime secrets, and honoring `OM_SEARCH_ENABLED=false` in key-less test harnesses), `packages/cli/src/lib/init-encryption-preflight.ts` (exit code `78`, bypassing the `!isEncryptionEnabled` and `policy === 'plaintext'` warn-only short-circuits at lines `159` and `112-121` when `OM_SEARCH_ENABLED !== 'false'`), and `packages/starter/src/encryption-preflight.mjs` (+ identical mirrored copies, gated on `applicationRows > 0` so fresh `'empty'`/`3D000` installs run `fillFreshInstallEncryptionKey` first!). Throws `SearchTokenKeyConfigurationError` (with `[internal]`-safe sanitized message, never logging secret values) if no valid key source exists — never falls back to unkeyed hashing. `turbo.json` (`passThroughEnv` on `db:migrate`, `reinstall`, `initialize`) MUST include `OM_SEARCH_*` so Turbo does not strip `OM_SEARCH_TOKEN_INSTANCE_KEY` or `OM_SEARCH_ENABLED`.
   - **Runtime KMS outage (fail-closed):** if the derived key is cached, search remains operational. On cold cache miss when KMS throws or returns no usable key:
     - Token reads throw `EncryptionUnavailableError` (HTTP `503` `{ error: 'api.errors.serviceUnavailable', code: 'ENCRYPTION_UNAVAILABLE' }` on authenticated routes per `2026-11-25-tenant-encryption-kms-unavailable-policy.md` D9/D32; generic `500` on public auth routes per D28). Queries whose `$ilike` filters ALL take a plaintext `enumFields`/`literalSearchFields` bypass skip `resolveSearchTokenReadKeys()` completely and remain available during KMS outages.
     - Token writes skip writing tokens for that record/batch, log structured warning + `reportError(..., { module: 'query_index', code: 'query_index.search_token_key_unavailable' })` (never including raw token text, key material, or private SQL literals), and never write unkeyed hashes.
6. **Multi-Word & Single-Word Dual-Domain / Rotation Read SQL:**
   - Bind all PostgreSQL `bigint[]` arrays in Kysely via `sql.val(hashes)` (`packages/shared/src/lib/query/array-bound-list.ts:20`).
   - Single-word query (`wordCount === 1`, whether steady-state 2-domain or rotating across $2K$ keys): no `GROUP BY`/`HAVING`/`CASE` required:
     ```sql
     SELECT DISTINCT st.entity_id
     FROM search_tokens st
     WHERE st.tenant_id = $tenantId
       AND st.token_hash = ANY($allCandidateHashes::bigint[])
       ...
     ```
   - Multi-word single-key fast path (`wordCount > 1`, `readKeys.length === 1`, e.g., caller explicitly narrowed `domains` to one domain outside rotation):
     ```sql
     WHERE st.tenant_id = $tenantId
       AND st.token_hash = ANY($hashes::bigint[])
       ...
     GROUP BY st.entity_id
     HAVING count(distinct st.token_hash) >= $wordCount
     ```
   - Multi-word multi-key path (`wordCount > 1`, `readKeys.length > 1` — **standard steady-state under Option (A) with 2 keys (`[plaintext, encrypted]`) and 4 keys during rotation**, $K$ keys × $W$ distinct query words):
     ```sql
     WHERE st.tenant_id = $tenantId
       AND st.token_hash = ANY($allCandidateHashes::bigint[])
       ...
     GROUP BY st.entity_id
     HAVING count(distinct (
       CASE
         WHEN st.token_hash = ANY($word0Hashes::bigint[]) THEN 0
         WHEN st.token_hash = ANY($word1Hashes::bigint[]) THEN 1
         ...
       END
     )) >= $wordCount
     ```
     This uses the exact same covering index seek on `(tenant_id, token_hash, ...)` while preventing either a single query word present in both plaintext and encrypted domains OR a mixed-key entity during rotation (holding both old and new hashes of word 0, and missing word 1) from double-counting one word to produce a false match (or inflating `TokenSearchStrategy` `score > 1.0`)!
   - **Whole-word long-text query tokenization (QueryEngines & `tokenLookup.ts`):** `tokenizeStrictQuery` (`packages/shared/src/lib/search/tokenize.ts:144-146`) prunes a shorter query word when another query word starts with it (`"anna annabelle"` → `['annabelle']`), which is lossless only when prefixes are indexed. On fields classified in `longTextFields` or `cf:*` `multiline` (when `OM_SEARCH_LONG_TEXT_PARTIALS=false`), readers MUST tokenize queries with non-prefix-pruning word extraction (`tokenizeQuery` / `{ ...config, enablePartials: false }`) so queries containing both `"anna"` and `"annabelle"` match both words accurately — both in `HybridQueryEngine`/`BasicQueryEngine` AND in `tokenLookup.ts` (`findEntityIdsBySearchTokens` / `findEntityIdsBySearchTokensAcrossSources`) whenever target `fields` include a `longTextFields` column (e.g. `inbox_ops/api/proposals/route.ts:63` `fields: ['summary']`, `messages/lib/searchLookup.ts:14`, `customers/api/*/route.ts` `'description'`).

### 3. Single-SQL Cross-Source Merge (`customers` & `TokenSearchStrategy`)

- **`customers/api/utils.ts` (`lookupSearchTokensAcrossSources`, Phase 1 → Phase 2):**
  - Replaces `Promise.all(findSearchTokenEntityIds) + mapScopedEntityIds` with one SQL query via shared helper `findEntityIdsBySearchTokensAcrossSources` in `packages/shared/src/lib/search/tokenLookup.ts`:
    - Branch 1: direct `search_tokens` rows for `customers:customer_entity` (`SELECT st.entity_id AS resolved_entity_id, st.token_hash`).
    - Branch 2: `search_tokens` rows for `customers:customer_person_profile` (or `customer_company_profile`) `INNER JOIN customer_people AS m ON m.id = st.entity_id` with explicit tenant & org predicates matching the caller scope (`SELECT m.entity_id AS resolved_entity_id, st.token_hash`). (Phase 1 uses `m.id::text = st.entity_id`; Phase 2 drops the `::text` cast because both columns are `uuid`!)
    - Outer query: `SELECT resolved_entity_id AS entity_id FROM combined GROUP BY resolved_entity_id HAVING ... >= $wordCount` (or `SELECT DISTINCT resolved_entity_id` when `wordCount === 1`, and word-slot `CASE` when `readKeys.length > 1`).
  - **Strict Tenant & Organization Scope Semantics (fixes existing fail-open bug on `organizationIds: []`):** Both `findEntityIdsBySearchTokens` and `findEntityIdsBySearchTokensAcrossSources` handle all tenant/org scope states identically on both `search_tokens` and joined mapping tables:
    - `tenantId === null` → `IS NULL`; `tenantId` string → `= $tenantId`; `tenantId === undefined` → cross-tenant superadmin path above.
    - `organizationId === null` → `organization_id IS NULL`; `organizationId` string → `organization_id = $organizationId`.
    - `organizationIds` array with `length === 0` → immediate short-circuit `{ matched: true, ids: [] }` (fail-closed, zero SQL, preventing empty-org-grant fail-open).
    - `organizationIds` non-empty array → `organization_id = ANY($orgIds::uuid[])`.
    - Both `organizationId === undefined` and `organizationIds == null` (e.g., superadmin "All organizations", `customers/api/utils.ts:60`) → omit `organization_id` predicate cleanly (never `= ANY(NULL)`!).
  - All table/column identifiers in `mapToEntityIds` are validated against an allowlist / registered ORM metadata (never untrusted SQL interpolation).
  - Phase 1 uses `tenant_id = $tenantId` (or `tenant_id IS NULL`) instead of `IS NOT DISTINCT FROM` so the covering index is usable immediately on Phase 2 cutover.
- **`TokenSearchStrategy` (`packages/search/src/strategies/token.strategy.ts` & `packages/search/src/di.ts`, Phase 2):**
  - `TokenStrategyConfig` gains additive optional `encryptionService?: TenantDataEncryptionService | null` and `kmsService?: KmsService | null`; `packages/search/src/di.ts:185-193` passes `encryptionService` (already resolved at line `177`) and `tryResolve(container, 'kmsService')` into `new TokenSearchStrategy(db, { encryptionService, kmsService })`, threading them into `search()`, `index()`, and `bulkIndex()`.
  - Reads `tokenParentSource` declarations from registered `SearchEntityConfig` entries (in `customers/search.ts`: `customer_person_profile` → `customer_people(entity_id)` and `customer_company_profile` → `customer_companies(entity_id)`).
  - Structures `TokenSearchStrategy.search()` in `compact_v2` as a single SQL `UNION ALL` of covering-index arms, each emitting `(entity_type text, entity_id uuid, organization_id uuid, tenant_id uuid, word_slot integer)` so **both** per-tenant keys and `tenant_id IS NULL` global catalogue instance keys work together AND partial-match scoring stays exact during key rotation:
    1. **Tenant direct arm:** `st.tenant_id = $tenantId AND st.entity_type = ANY($tenantTypeIds::smallint[]) AND st.token_hash = ANY($tenantAllHashes::bigint[])` (with caller org scope).
    2. **Tenant `tokenParentSource` arm(s)** (runs unconditionally in `compact_v2` regardless of `OM_SEARCH_CUSTOMERS_INDEX_BASE_ENTITY` — since `compact_v2` never copies parent fields onto profile rows — whenever `(requestedEntityTypes === undefined || requestedEntityTypes.includes(profileEntityId))`, covering superadmins where `options.entityTypes` is `undefined`, and `profileEntityId` is neither excluded nor in `scope.blockedEntityTypes`): queries `st` for `customers:customer_entity` (`st.tenant_id = $tenantId AND st.token_hash = ANY($tenantAllHashes::bigint[])`) and `INNER JOIN`s `customer_people` / `customer_companies` (`p.entity_id = st.entity_id AND p.tenant_id = $tenantId` + caller org filter via existing `idx_customer_people_entity_id` / `idx_customer_companies_entity_id`), emitting `(profile_entity_type, p.id, p.organization_id, p.tenant_id, word_slot)`. (Profile rows have no `deleted_at`; `customer_entities` tokens are deleted on soft delete.)
    3. **Global catalogue arm** (included when `globalEntityTypes.length > 0`): `st.tenant_id IS NULL AND st.entity_type = ANY($globalTypeIds::smallint[]) AND st.token_hash = ANY($instanceAllHashes::bigint[])` (hashed using the instance HKDF read keys so `TC-QIDX-5723-tenant-global-catalogue` works with per-tenant keying!).
  - `TokenSearchStrategy.purge()` (`token.strategy.ts:308-319`) resolves `entity_type` to its `smallint` dict ID (early-returning if absent) and dual-deletes from `search_tokens_v2` while `legacy_v1_with_shadow` is active.
  - Computes `word_slot` (`0..W-1` via `CASE` when `readKeys.length > 1`, or direct hash-to-slot mapping when `readKeys.length === 1`) inside each arm, then aggregates in the outer query: `SELECT entity_type_id, entity_id, organization_id, tenant_id, count(distinct word_slot) AS match_count ... GROUP BY entity_type_id, entity_id, organization_id, tenant_id ORDER BY match_count DESC`, computing `score = matchCount / words.length` and `partialMatch = matchCount < minMatches` (preventing rotation double-counting where `score > 1.0` or false full matches).
  - Applies `buildQueryIndexSearchScopePredicate` and `buildIndexDocFilterExists` to the **resolved** `(entity_type, entity_id, organization_id, tenant_id)` after `tokenParentSource` mapping, joining `search_token_entity_types` only when `custom_entities_storage` or `indexDocFilter` needs text entity names.
  - Guarantees: (1) zero duplicate `customers:customer_entity` rows in Cmd+K; (2) searching by `customer_entities.display_name`, `primary_email`, `primary_phone`, `description`, or cross-source phrases still returns the single navigable profile row (`TC-SEARCH-006` & `TC-SEARCH-014` pass); (3) tenant-global catalogues remain searchable in Cmd+K alongside tenant entities; (4) zero hardcoded `customers` references in `packages/search` when `customers` is disabled.

### 4. Complete Grounded Inventory of `search_tokens` Readers & Writers (23 Sites)

| # | File | Role | Phase 1 (PR 1) | Phase 2 (PR 2) |
|---|---|---|---|---|
| 1 | `packages/shared/src/modules/search.ts` | `SearchFieldPolicy`, `SearchEntityConfig`, global config registry | Add optional `enumFields`, `longTextFields`, `literalSearchFields`, `nonSearchableMetadataFields`, `tokenParentSource`; move registry to `globalThis`; add policy resolver | No breaking change |
| 2 | `packages/shared/src/lib/search/config.ts` | Env config & blocklist | Add `parseScopedFieldList`, `OM_SEARCH_ENUM_FIELDS`, `OM_SEARCH_LITERAL_SEARCH_FIELDS` (live in PR 1) | Add `OM_SEARCH_LONG_TEXT_FIELDS`, `OM_SEARCH_LONG_TEXT_PARTIALS` (default `false`), `OM_SEARCH_MAX_CROSS_TENANT_SCOPES` (default `500`); deprecate `hashAlgorithm` (`OM_SEARCH_HASH_ALGO`) and `storeRawTokens` (`OM_SEARCH_STORE_RAW_TOKENS`) with `earliest-removal=0.13.0` + startup warnings |
| 3 | `packages/shared/src/lib/search/tokenize.ts` | Normalization, splitting, legacy `hashToken` | Add `tokenizeIndexField(text, cfg, { enablePartials })` helper | Add `@deprecated` (`earliest-removal=0.13.0`) on `hashToken`; add `'\u0259': 'e'`, `'\u018f': 'E'` to `NON_DECOMPOSING_FOLDS` (propagates to `tokenContainment.ts`) |
| 4 | `packages/shared/src/lib/search/tokenKey.ts` *(new)* + `encryption/{kms,kms-driver,tenantDataEncryptionService}.ts` | Keyed `HMAC-SHA256 → int8`, HKDF, `key_version`, dual-read, startup check, bounded old-key derivation, DEK invalidation hook | Implement full `tokenKey.ts` API + bounded `globalThis` cache + `deriveTenantDekWithSecret()` in `kms.ts` + `registerDekInvalidationListener`/`notifyDekInvalidated` hook + unit/security tests (unwired from DB; Phase 2 env examples deferred) | Wire `assertSearchTokenKeyConfigured` into bootstrap (`NEXT_PHASE` guarded), `init` preflight, `encryption-preflight.mjs`, `turbo.json`, and `env-setup.mjs`; hook all 4 `invalidateDek` paths; wire all writers & readers |
| 5 | `packages/shared/src/lib/search/dictionary.ts` *(new)* | `entity_type` (`smallint`) / `field` (`integer`) cache + upsert | — | Implement race-safe `INSERT ... ON CONFLICT DO NOTHING` + `globalThis` bidirectional cache + capacity guards (`entity_type`: warn 25k / error 32,767; `field`: warn 1.5B / error 2,147,483,647) |
| 6 | `packages/shared/src/lib/search/storageMode.ts` *(new)* | Storage mode detector (`compact_v2` / `legacy_v1_with_shadow` / `legacy_v1`) | — | Implement cached `pg_attribute` / state check + error-triggered invalidation & single retry |
| 7 | `packages/shared/src/lib/search/tokenLookup.ts` | Shared list lookup helper (`findEntityIdsBySearchTokens`) | Switch `tenant_id IS NOT DISTINCT FROM` → `=` / `IS NULL` (and strict 5-state `organization_id`/`organizationIds` handling fixing `[]` fail-open); add `findEntityIdsBySearchTokensAcrossSources` single-SQL `UNION ALL`; use non-prefix-pruning query tokenization when target fields include `longTextFields` | Switch to `int8` HMAC (`sql.val`) + `uuid` + `smallint`/`integer` dict IDs + single/multi-word dual-read + `tenantId === undefined` cross-tenant superadmin path + legacy v1 bridge |
| 8 | `packages/shared/src/lib/search/availability.ts` | Token presence probe (`probeTokens`) | Migrate `presenceCache`/`presentTables` to `globalThis` (already uses `=` / `IS NULL` + `enable_seqscan=off`) | Resolve `entity_type` via dictionary ID (`smallint`) in `compact_v2`; absent dict ID short-circuits to `false` (0 SQL!) |
| 9 | `packages/shared/src/lib/query/engine.ts` (`BasicQueryEngine`) | Base/CF/doc/join `$ilike` rewrite (`applySearchTokens`) | Add `resolveEncryptedCustomFieldKeys` (`custom_field_defs.config_json.encrypted`); add plaintext SQL `ILIKE` bypass for `enumFields` & `literalSearchFields`; replace all 6 `tokenizeText` read sites (`:622,649,679,754,1309,2154`) with full-word query tokenization (`tokenizeStrictQuery` on short fields, non-pruning `tokenizeQuery` on long-text fields) | Pre-resolve `storageMode`, `readKeys` (skipped when all `$ilike` take plaintext bypass), and candidate dict IDs async before SQL build; switch `applySearchTokens` to `int8`/`smallint`/`integer` + type-aware `recordIdColumn` (omit `::text` on `uuid` base PKs; emit `SELECT st.entity_id::text` on `text` columns like `custom_field_values.record_id`!) + dual-read + `search_text` all-fields compat |
| 10 | `packages/core/src/modules/query_index/lib/engine.ts` (`HybridQueryEngine`) | Base/OR/CF/doc/join `$ilike` rewrite (`buildSearchTokensSub`) | Replace hardcoded `phoneCallLiteralSearchFields` (`:93,2402-2411`) with declarative `SearchFieldPolicy` plaintext bypass (`enumFields` & `literalSearchFields`) across regular, OR-grouped, and `cf:*` filters; replace all 8 `tokenizeText` read sites (`:906,932,1306,1993,2217,2320,2421,3556`) with full-word query tokenization (`tokenizeStrictQuery` / non-pruning `tokenizeQuery` on long text) | Pre-resolve `storageMode`, `readKeys` (skipped if all filters take plaintext bypass), and candidate dict IDs async before SQL build; switch `buildSearchTokensSub` to `int8`/`smallint`/`integer` + type-aware `recordIdColumn` (`SELECT st.entity_id::text` when `recordIdColumn` is `ei.entity_id` `text`; `st.entity_id` when `uuid` base PK!) + dual-read + `search_text` all-fields compat |
| 11 | `packages/shared/src/lib/query/not-ilike.ts` | `$not: { $ilike }` token exclusion (`prepareNotIlikeFilters` / `buildTokenExclusion` / `bindNotIlikeValueSource`) | Switch `tenant_id IS NOT DISTINCT FROM` → `=` / `IS NULL`; replace both `tokenizeText` sites (`:45,60`) with full-word query tokenization | Pre-resolve `storageMode`, `readKeys`, and all candidate `(entity, field)` dict IDs (base + `customFieldSources` + `joins` + `orFilters`) asynchronously in `prepareNotIlikeFilters` before synchronous `buildTokenExclusion`/`bindNotIlikeValueSource`; emit type-aware `st.entity_id` vs `st.entity_id::text` + `int8`/`smallint`/`integer` + dual-read + legacy v1 bridge |
| 12 | `packages/search/src/strategies/token.strategy.ts` & `packages/search/src/di.ts` | Global Cmd+K `TokenSearchStrategy` (`search`/`index`/`bulkIndex`/`delete`/`purge`) + DI wiring | No schema change | Inject `encryptionService`/`kmsService` in `packages/search/src/di.ts:185-193` (additive `TokenStrategyConfig` fields); multi-arm `UNION ALL` (tenant direct + tenant `tokenParentSource` incl. superadmin `requestedEntityTypes === undefined` + `tenant_id IS NULL` global catalogue with instance key) + `word_slot` scoring under rotation + dict join when `indexDocFilter`/`custom_entities_storage` needs text names; update `purge` with absent-dict early-return & `search_tokens_v2` dual-purge (`ecommerce/lib/storefrontSearch.ts:147-150` stays compatible) |
| 13 | `packages/core/src/modules/query_index/lib/search-tokens.ts` | All token writes, deletes, and batch compares | Normalize `tenant_id IS NOT DISTINCT FROM` → `=` / `IS NULL` (non-breaking) | Enforce full policy (drop `search_text`, whole-word long text, plaintext enums, icons/colors, parent copies, indexer logs/jobs & all `RESERVED_SYSTEM_ENTITY_TYPES`, `UUID_RE` guard); update unchanged-tally select from `['field', 'token_hash', 'token']` to `['field', 'token_hash', 'key_version']`; handle second `!rows.length` delete branch (`:602-606`) with `smallint` dict ID, `UUID_RE` filter & dual-delete; write compact `int8`/`uuid`/`integer`/`smallint`/`key_version`; support live dual-write in `legacy_v1_with_shadow` |
| 14 | `packages/core/src/modules/query_index/lib/document.ts`, `indexer.ts`, `batch.ts` (+ `customers/cli.ts:1912`) | Index doc & token prep | Unchanged (zero writer-side behavior change in PR 1) | Stop writing `search_text` into `search_tokens` while keeping `entity_indexes.doc.search_text` deprecated (`earliest-removal=0.13.0`) so `OM_SEARCH_ENABLED=false` / `hasTokens === false` `HybridQueryEngine` fallback stays intact through `0.12.x`; add batched `custom_field_defs` (`key`, `kind`, `config_json`) read to `batch.ts:219-234` (matching `indexer.ts:166-180`); pass `value_multiline`/`kind='multiline'` long-text CF keys, `config_json.encrypted` CF keys, and profile `parentCopiedFields` (keeping `entity_indexes.doc` intact!) |
| 15 | `packages/core/src/modules/query_index/lib/stale.ts` & `reindexer.ts` | Orphan purge & reindexer | No schema change | Update `purgeOrphans` & `retireScopedCatalogueRows` for `smallint` `entity_type` (early-return if no dict ID; widen `CatalogueRetirementDatabase.entity_type` to `string \| number`) + `uuid` `entity_id` (`surviving.entity_id = <targetTable>.entity_id::text`, qualifying `search_tokens_v2.*` during dual-purge, filter `excludeRecordIds` via `UUID_RE` to prevent `22P02`); guard `reindexer.ts:288` with `isReservedSystemEntityType(entityType)` |
| 16 | `packages/core/src/modules/customers/api/utils.ts`, `people/route.ts`, `companies/route.ts`, `deals/route.ts`, `deals/aggregate/route.ts`, `deals/map/route.ts` | CRM list search readers | Replace `lookupSearchTokensAcrossSources` with single-SQL `UNION ALL` (eliminating `mapScopedEntityIds` round-trip) | Remove `'search_text'` prepending in `utils.ts:117` and drop redundant parent fields from child profile sources in `people/route.ts` & `companies/route.ts`; **keep** enum field names (`status`, `lifecycle_stage`, `source`) across `people`, `companies`, and `deals` routes so tenant-encrypted enum columns remain searchable (0 cost when plaintext via missing dict ID) |
| 17 | `packages/core/src/modules/customer_accounts/api/admin/users.ts` | Hand-rolled `search_tokens` reader (`:397-429`) | Migrate onto shared `findEntityIdsBySearchTokens` (`tokenizeStrictQuery`, `tenant_id =`) | Inherits compact `int8`/`uuid`/`integer`/`smallint` + dual-read automatically! |
| 18 | `packages/core/src/modules/sales/api/utils.ts` + 8 config routes + `lib/makeStatusDictionaryRoute.ts` (12 HTTP routes) + `sales/search.ts` | `buildAggregateSearchFilter` (`search_text`), document-number search | Declare `literalSearchFields` (`order_number`, `quote_number`, `invoice_number`, `credit_memo_number`) & `enumFields` in `sales/search.ts` | Deprecate `buildAggregateSearchFilter` (`earliest-removal=0.13.0`); migrate all 9 call sites (8 config routes + `makeStatusDictionaryRoute.ts`) to explicit field `$or` filters while QueryEngine keeps `search_text` fallback working |
| 19 | `packages/core/src/modules/auth/api/users/route.ts`, `messages/lib/searchLookup.ts`, `checkout/api/transactions/route.ts`, `inbox_ops/api/proposals/route.ts` | Callers of `findEntityIdsBySearchTokens*` | Automatically benefit from `tenant_id =` & strict org scoping in `tokenLookup.ts` | Pass encryption/KMS service from request container (no extra container/EM!) and inherit compact v2 + dual-read (+ superadmin `tenantId === undefined` support in `auth/api/users/route.ts`) |
| 20 | `packages/documents/src/modules/documents/api/[id]/principals/route.ts`, `apps/mercato/src/modules/example/api/todos/route.ts` (+ template copy) | Indirect readers via `QueryEngine` | Automatically inherit Phase 1 bypasses & full-word query tokenization | Automatically inherit Phase 2 compact v2 via `QueryEngine` |
| 21 | `packages/core/src/modules/phone_calls/search.ts` *(new)* + `customers/search.ts` + `staff/search.ts` + `resources/search.ts` | Declarative `SearchFieldPolicy` declarations & source cleanup | Add `phone_calls/search.ts` (`enabled: false, aclFeatures: ['phone_calls.view']`, `literalSearchFields`, `enumFields`), update `customers/search.ts` (`customer_entity` & `customer_interaction` with `enabled: false` + `aclFeatures`, `tokenParentSource`, `enumFields`, `longTextFields`, `nonSearchableMetadataFields`) and `sales/search.ts` | Remove icon/color fields from `buildSource` in `customers/search.ts:862-863`, `staff/search.ts:254-264`, `resources/search.ts:144-154` (intentionally stops indexing UI icons/colors across Meilisearch and Vector stores as well as `search_tokens`) |
| 22 | `packages/core/src/modules/query_index/cli.ts` + `lib/search-tokens-backfill.ts` *(new)* | Online shadow backfill, concurrent index build, atomic swap, drop legacy, status, rekey | — | Implement all 6 `search-tokens:*` CLI subcommands with `databaseAccess` declarations and resumable keyset checkpoints (CLI-only pipeline; no queue worker) |
| 23 | `packages/starter/src/{encryption-preflight,env-setup}.mjs` (+ 2 mirrored preflight copies), `turbo.json`, & `packages/onboarding/.../workspaceFixture.ts` | Startup encryption preflight, env setup, Turbo env pass-through & onboarding test fixture | — | Add `OM_SEARCH_*` to `turbo.json` `passThroughEnv`; forward `OM_SEARCH_TOKEN_INSTANCE_KEY`/`OM_SEARCH_TOKEN_OLD_INSTANCE_KEY`/`LOOKUP_HASH_PEPPER`/`OM_SEARCH_ENABLED` in `env-setup.mjs:62` (and satisfy `encryptionConfigured` at `:68` only when `TENANT_DATA_ENCRYPTION` is explicitly disabled so fresh installs still auto-generate `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`); add `assertSearchTokenKeyConfigured` check in `encryption-preflight.mjs` gated on `applicationRows > 0` (`:252`, leaving `'empty'`/`3D000` fresh installs untouched for `fillFreshInstallEncryptionKey`, updating `FILE_KEY_NAMES` at `:37`, keeping Node-stdlib-only top-level imports & `fs.realpathSync` checks byte-identical across all 3 copies) and skip `search_tokens*` from BOTH `SELECT DISTINCT tenant_id` (`:195`) AND the text-column ciphertext cursor scan (`:210-250`) (`workspaceFixture.ts:45` reads `created_at`/`tenant_id` — unaffected) |

### 5. Request-Path Cost & Performance Analysis (`.ai/lessons/request-path-work-runs-per-call.md`)

| Path | Auth & Container | Extra `em.fork()`? | Statement Count (Before → After) | Crypto / Cache Cost |
|---|---|---|---|---|
| `GET /api/customers/people?search=<term>` | Reuses dispatcher `ctx.auth` and single request container (`ctx.container`) | None | **Before:** 1 CF-defs query + 2 `search_tokens` queries + 1 `mapScopedEntityIds` query + list/count = **6+**.<br>**After (PR 1 & PR 2):** 1 CF-defs query + **1** single-SQL `UNION ALL` query + list/count = **4** (−2 round-trips!). | 1–10 tokens × ~1.65 µs HMAC + ~0 µs cached HKDF key (< 0.02 ms total; zero `pbkdf2Sync` on request paths). |
| `HybridQueryEngine` / `BasicQueryEngine` list with `$ilike` on plaintext `enumField` / `literalSearchField` | Reuses request container & request-scoped `policyMemo` (`OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS`) | None | **Before:** 1 `search_tokens` presence probe (if cold) + 1 `encryption_maps` query (memoized) + list/count with `search_tokens` subquery.<br>**After (PR 1):** Same memoized `encryption_maps` / `custom_field_defs` check; emits direct SQL `ILIKE` with **0 `search_tokens` subqueries**! | 0 µs (no tokenization/HMAC needed). |
| `HybridQueryEngine` / `BasicQueryEngine` list with `$ilike` on encrypted field | Reuses request container & request-scoped `policyMemo` | None | Same statement count; **PR 2** replaces heap-hitting `search_tokens_lookup_idx` scan with **covering index-only scan** (2–57 ms cold vs 240–22,767 ms before). | ~1.65 µs/token HMAC + cached HKDF key + cached `smallint`/`integer` dict IDs (0 SQL for dict lookup on warm cache). |
| `GET /api/search/search/global` (`TokenSearchStrategy`) | Reuses dispatcher `ctx.auth` & request container | None | **Before:** 1 `search_tokens` query + presenter batch.<br>**After (PR 2):** 1 `search_tokens` query (with `UNION ALL` for declared `tokenParentSource`, using covering index + existing `idx_customer_*_entity_id`) + presenter batch. | ~1.65 µs/word (≤ 10 words via `OM_SEARCH_MAX_QUERY_TERMS`), 0 SQL for dict lookup on warm cache. |
| Record write (`query_index.upsert_one`) | Reuses subscriber container | Unchanged (1 fork in subscriber) | Same 1 transaction, but rows written drop from **~121 → ~22 rows/record** (**−82%**); steady WAL drops **~12×** (~165 KB → ~14.1 KB); post-checkpoint WAL drops **~20×** (~1.48 MB → ~71.5 KB). | +0.01–0.02 ms CPU per record (22 tokens × 1.65 µs = 36 µs). |
| `information_schema` probes | None added | None | `availability.ts` retains existing once-per-process `presentTables` memo; `storageMode.ts` probes `pg_attribute` once per process (cached on `globalThis`, invalidated only on swap/mismatch). | 0 per-request catalog queries. |

### 6. Caching Strategy

All in-process caches live on `globalThis` via `Symbol.for(...)` so standalone Next.js server chunks, workers, and CLI commands share a single cache instance (`.ai/lessons/global-registries-in-publishable-packages-must-use.md`):

| Cache | Location & Scope | TTL & Capacity | Miss Behavior | Invalidation |
|---|---|---|---|---|
| **Derived Search-Token HMAC Key Cache** | `shared/lib/search/tokenKey.ts` (`globalThis`), keyed by `(tenantId \| '__instance__', dekFingerprint)` | 15 min (`SEARCH_TOKEN_KEY_CACHE_TTL_MS`), max 1,000 paired `SearchTokenKeySet` entries (`DEFAULT_KEY_CACHE_MAX_ENTRIES` / `OM_KMS_DERIVED_KEY_CACHE_MAX_ENTRIES`) | Resolves DEK via `KmsService` / `TenantDataEncryptionService` (`serviceKeys.ts`), derives paired plaintext + encrypted HKDF-SHA256 keys (`SearchTokenKeySet`, shared `keyVersion`), caches as one LRU entry per `(scope, DEK)`; throws `EncryptionUnavailableError` if unavailable | Cleared via decoupled `onDekInvalidated` hook from all 4 `invalidateDek` paths (`HashicorpVaultKmsService`, `FallbackKmsService`, `SelectedKmsDriverService`, `TenantDataEncryptionService`), `clearSearchTokenKeyCache()`, and DEK fingerprint change |
| **Dictionary ID Cache (`entity_type`, `field`)** | `shared/lib/search/dictionary.ts` (`globalThis`), global schema metadata (never tenant values), bidirectional `entity_type` (`name ↔ smallint`) & `field` (`name ↔ integer`) | Process lifetime (IDs are immutable append-only; `entity_type` max 32,767, `field` max 2,147,483,647) | Batch `SELECT` from `search_token_entity_types` / `search_token_fields`; writers `INSERT ... ON CONFLICT (name) DO NOTHING` + re-select; readers treat absent names as non-matching (0 rows) | `clearSearchTokenDictionaryCache()` on tests or schema swap |
| **Storage Mode Cache** | `shared/lib/search/storageMode.ts` (`globalThis`), per DB driver/pool | `compact_v2` cached for process lifetime; `legacy_v1_with_shadow` cached with 5 s TTL | Inspects `pg_attribute` on `search_tokens.token_hash` (`int8` vs `text`) + presence of `search_tokens_v2` | Invalidated on 5 s `legacy_v1_with_shadow` TTL expiry, `invalidateSearchTokenStorageModeCache()`, OR immediately on PG type/column error (`42883`, `42703`, `22P02`) which clears storage-mode, dictionary, and presence caches and transparently retries once |
| **`SearchFieldPolicy` Index** | `shared/modules/search.ts` (`globalThis`) | Derived from registered `SearchModuleConfig[]` | Recomputed once per `registerSearchModuleConfigs` call | Rebuilt automatically whenever `registerSearchModuleConfigs()` runs |
| **Token Presence Cache** | `shared/lib/search/availability.ts` (`globalThis` — migrate existing module-local `Map`!) | `OM_SEARCH_TOKEN_PRESENCE_CACHE_MS` (default 30 s), max 10,000 entries, keyed by `(entityType, tenantId, orgScope)` | Runs `LIMIT 1` probe with `enable_seqscan=off` against compact `search_tokens_presence_idx` | TTL expiry + `clearSearchTokenPresenceCache()` on swap |
| **Encrypted Fields & Custom Field Defs** | Existing `policyMemo.ts` (request/tx-scoped, 5 s) & `resolveEncryptedLikeFieldSet` (60 s, 500 entries, tenant-scoped) & DI `cache` (`tenant:<id>`) | Existing TTLs preserved | Queries `encryption_maps` / `custom_field_defs`; fails closed (`null`) on error | Existing `TenantEncryptionSubscriber` & `forgetEncryptionPolicyMemo` chains |

### 7. Commands, Events, Undoability & Module Decoupling

- **Events (declared in `packages/core/src/modules/query_index/events.ts` with `as const`, singular entity naming):**
  - `query_index.search_token.swapped` (`category: 'lifecycle'`, `excludeFromTriggers: true`) — emitted locally after `search-tokens:swap` commits for audit/observability (not `crossProcessBroadcast`, since `om_event_bridge` requires an active canonical tenant scope and does not dispatch to module subscribers; multi-replica cutover relies cleanly on `storageMode.ts`'s 5 s `legacy_v1_with_shadow` TTL plus immediate storage-mode/dictionary/presence cache invalidation & single retry on PG type/column mismatch `42883`/`42703`/`22P02`).
  - `query_index.search_token.rekeyed` (`category: 'lifecycle'`, `excludeFromTriggers: true`) — emitted after `search-tokens:rekey` finishes a tenant scope with `{ tenantId, targetKeyVersion, recordsRekeyed, remainingStaleRows, rekeyedAt }`.
  - All existing `query_index.*` and `search.*` event IDs remain FROZEN and unchanged.
- **Commands & Undoability:**
  - `search_tokens` is a derived, rebuildable search projection (never authoritative user state), so domain mutations continue to execute through existing module commands (`runCrudCommandWrite` / `emitCrudSideEffects` / `emitCrudUndoSideEffects`), which automatically re-index or delete `search_tokens` on both `execute` and `undo`.
  - Operational cutover actions (`search-tokens:backfill`, `search-tokens:build-indexes`, `search-tokens:swap`, `search-tokens:drop-legacy`, `search-tokens:rekey`) are idempotent CLI maintenance operations (matching `entities rotate-encryption-key` and `query_index reindex`). Before dropping legacy, restore it using the maintenance rebuild in [Upgrade Notes](../../UPGRADE_NOTES.md#compact-keyed-search_tokens-storage-and-zero-downtime-shadow-cutover-11831). The legacy projection stops updating after cutover and must be rebuilt before serving search.
- **Enterprise RLS, `data_exit`, and Repo Guards:**
  - `packages/core/src/modules/query_index/database.ts`: declare **only** the three non-ORM tables (`search_tokens`, `search_tokens_v2`, `search_tokens_legacy`) in `storageTables` using the exact `DatabaseModuleDeclarations.storageTables` shape (`{ schema: 'public', table: '...', tenantColumn: 'tenant_id', tenantType: 'uuid', tenantNullable: true, classification: 'mixed', reason: '...' }`). Do **not** list ORM-decorated entities in `storageTables` (`packages/shared/src/lib/db/tableInventory.ts` rejects conflicting table identities and throws on any collision between `storageTables` and discovered ORM metadata); `SearchTokenEntityType` (`'global'`), `SearchTokenField` (`'global'`), and `SearchTokenBackfillState` (`'mixed'`, due to nullable `tenant_id`) are automatically classified from ORM metadata.
  - Regenerate `packages/shared/src/lib/db/tableInventory.generated.ts` via `yarn build:packages && node scripts/generate-rls-table-inventory.mjs` (must build packages first because the script imports compiled `dist/`) so Enterprise RLS `beforeMigrate` / `afterMigrate` / pool verification never fail on unclassified tables.
  - `packages/enterprise/src/modules/data_exit/lib/secretsDenylist.ts`: add `search_tokens_v2`, `search_tokens_legacy`, `search_token_entity_types`, `search_token_fields`, and `search_token_backfill_state` to `DENIED_TABLES` alongside existing `search_tokens` (satisfying `packages/enterprise/src/modules/data_exit/__tests__/secrets-and-scope-guard.test.ts`!).
  - `packages/core/src/modules/query_index/data-exit.ts`: add `query_index:search_token_entity_type`, `query_index:search_token_field`, and `query_index:search_token_backfill_state` to `exclude` alongside `query_index:search_token`.
  - `packages/shared/src/lib/entities/system-entities.ts`: add `query_index:entity_index_job`, `query_index:indexer_error_log`, `query_index:indexer_status_log`, `query_index:search_token_entity_type`, `query_index:search_token_field`, and `query_index:search_token_backfill_state` to `RESERVED_SYSTEM_ENTITY_TYPES` (and exclude all `RESERVED_SYSTEM_ENTITY_TYPES` in both `TOKEN_EXCLUDED_ENTITY_TYPES` in `query_index/lib/search-tokens.ts` and `reindexer.ts:288` via `isReservedSystemEntityType`).
  - `packages/core/src/__tests__/hot-path-indexes.test.ts`: update the `search_tokens` describe block (which currently asserts `@Index` on `SearchToken` and `search_tokens` in `.snapshot-open-mercato.json`) to assert the compact covering index (`search_tokens_covering_lookup_idx` with `INCLUDE ("entity_id")`), narrow entity index (`search_tokens_entity_idx`), and compact presence index (`search_tokens_presence_idx`) in the migration SQL and contract checks (historical `Migration20260611103000_query_index.ts` remains untouched in git history).
  - `packages/core/src/modules/query_index/__tests__/search-tokens-uncorrelated.pg.test.ts`: update from `em.create(SearchToken, ...)` / `orm.schema.create()` to SQL/helper seeding against compact `search_tokens` DDL.

---

## Data Models

### 1. Compact `search_tokens` (Phase 2)

Columns ordered strictly by PostgreSQL alignment (`int8`/`timestamptz` 8 B → `uuid` 16 B → `int4` 4 B → `int2` 2 B) to eliminate padding holes:

| Column | PostgreSQL Type | Nullable | Default | Size & Purpose |
|---|---|---|---|---|
| `token_hash` | `bigint` (`int8`) | `NOT NULL` | — | 8 B — signed 64-bit BE truncation of per-tenant/instance `HMAC-SHA256(key, token)` |
| `created_at` | `timestamptz(6)` | `NOT NULL` | `now()` | 8 B — used by `stale.ts` orphan sweeps (`created_at < startedAt`) and backfill live-write guard |
| `tenant_id` | `uuid` | `NULL` | `NULL` | 16 B — tenant isolation key (`NULL` only for declared tenant-global catalogues) |
| `organization_id` | `uuid` | `NULL` | `NULL` | 16 B — organization isolation key |
| `entity_id` | `uuid` | `NOT NULL` | — | 16 B — target record UUID (non-UUID PK entities skipped cleanly at writer boundary) |
| `field` | `integer` (`int4`) | `NOT NULL` | — | 4 B — logical dictionary ID referencing `search_token_fields(id)` (no physical FK — see note below) |
| `entity_type` | `smallint` (`int2`) | `NOT NULL` | — | 2 B — logical dictionary ID referencing `search_token_entity_types(id)` (no physical FK — see note below) |
| `key_version` | `smallint` (`int2`) | `NOT NULL` | `0` | 2 B — deterministic 15-bit HMAC key version (`1..32767`; `0` sentinel) |

- **Tuple size verification:** 24 B header + 8 + 8 + 16 + 16 + 16 + 4 + 2 + 2 = **96 B exact (0 B internal/tail padding)** (+ 4 B line pointer = 100 B/row; ~101 B/row with page header overhead). Promoting `field` to `integer` (`int4`) before `entity_type`/`key_version` fills the prior 2 B MAXALIGN tail padding with **0 extra bytes** in heap and **0 extra bytes** across all 3 indexes.
- **Logical dictionary IDs (no physical `FOREIGN KEY` on `search_tokens`):** Physical FK constraints on a 33M-row table fire 66M `RI_FKey_check_ins` triggers during backfill and acquire concurrent `FOR KEY SHARE` locks on the same ~47/`~118` dictionary rows across parallel workers and live writes, creating heavy PostgreSQL `MultiXact` contention. Because `search_token_entity_types` and `search_token_fields` are strictly append-only (never updated or deleted) and written exclusively through `packages/shared/src/lib/search/dictionary.ts`, `entity_type` and `field` are enforced logically without physical FK constraints on `search_tokens` / `search_tokens_v2`.
- **Removed columns:** surrogate `id uuid` (saved 8.38 GB PK index + 16 B/row) and `token text` (security risk; 100% NULL by default).
- **MikroORM representation (empirically verified against `@mikro-orm/core@7.1.14` & CLI generators):** `SearchToken` in `packages/core/src/modules/query_index/data/entities.ts` becomes a **plain exported TypeScript class (no `@Entity` decorator)** preserving the exported symbol and updated compact property types. Specifically: (1) `packages/cli/src/lib/generators/entity-ids.ts:31-49` collects all exported classes regardless of decorators, so `E.query_index.search_token` remains preserved in `entities.ids.generated.ts` (§14 compliant; note `generated/entities/search_token/index.ts` updates its generated field list to compact v2 with zero internal callers); (2) while `packages/cli/src/lib/generators/module-entities.ts:138-147,223-232` still emits plain exported classes into `entities` and `entityOwnershipEntries` (only `ormEntityExportNamespaces` skips them via `entity-class-declarations.ts`), MikroORM v7.1.14 `MetadataDiscovery` silently ignores undecorated functions whenever `@Entity()` classes coexist (verified empirically — whereas `@Entity({ virtual: true })` without `expression` crashes MikroORM v7.1.14 `getPkGetter`); (3) `yarn db:generate` never emits a 4th PK index or drifts on `INCLUDE (entity_id)` (`dropTables: false` in `packages/cli/src/lib/db/commands.ts:389` ensures removing `search_tokens` from `.snapshot-open-mercato.json` never emits `DROP TABLE`; note legacy no-hyphen `.snapshot-openmercato.json` is inert and must not be edited); (4) `generate-rls-table-inventory.mjs` omits `search_tokens` from ORM metadata so `query_index/database.ts` `storageTables` registers `search_tokens`, `search_tokens_v2`, and `search_tokens_legacy` cleanly with zero collision; and (5) **known Enterprise `database_usage` side effect:** because `packages/enterprise/src/modules/database_usage/lib/inventory.ts:190-235` attributes module tables strictly via MikroORM metadata, `search_tokens` (~6.7 GB) moves from `query_index`-attributed module storage to unattributed database storage (non-crashing; teaching `database_usage` to also read `storageTables` is an optional independent follow-up). Physical table DDL is owned by the explicit `query_index` SQL migration (same pattern as `vector_search` in `packages/search/src/vector/drivers/pgvector/storage.ts:257-262`).

**Indexes (3 total; ~3.37 GB on the 100k-entity benchmark dataset, ~6.69 GB table + indexes):**

```sql
-- 1. Covering lookup index (~2.84 GB on 100k-entity benchmark): serves list lookups, QueryEngine IN-subqueries,
--    customers UNION ALL, and global TokenSearchStrategy via leading (tenant_id, token_hash)
CREATE INDEX "search_tokens_covering_lookup_idx"
  ON "search_tokens" ("tenant_id", "token_hash", "entity_type", "field", "organization_id")
  INCLUDE ("entity_id");

-- 2. Narrow entity index (~0.29 GB on 100k-entity benchmark): serves per-record DELETE, unchanged-skip probes,
--    orphan cleanup (stale.ts), and not_ilike exclusion
CREATE INDEX "search_tokens_entity_idx"
  ON "search_tokens" ("entity_type", "entity_id");

-- 3. Compact presence index (~0.24 GB on 100k-entity benchmark, 11x smaller; closes #11826): serves availability.ts
--    LIMIT 1 probe with enable_seqscan=off (#11482)
CREATE INDEX "search_tokens_presence_idx"
  ON "search_tokens" ("entity_type", "tenant_id", "organization_id");
```

### 2. `search_token_entity_types` (Entity: `SearchTokenEntityType`, Singular)

Global dictionary mapping canonical entity IDs (`module:entity`) to `smallint`:

| Column | PostgreSQL Type | Constraints |
|---|---|---|
| `id` | `smallint` | `PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY` (`1..32767`) |
| `name` | `text` | `NOT NULL UNIQUE` (`search_token_entity_types_name_unique`) |
| `created_at` | `timestamptz(6)` | `NOT NULL DEFAULT now()` |

### 3. `search_token_fields` (Entity: `SearchTokenField`, Singular)

Global dictionary mapping field names (`display_name`, `cf:preferred_pronouns`, `l10n:en:title`, …) to `integer`:

| Column | PostgreSQL Type | Constraints |
|---|---|---|
| `id` | `integer` | `PRIMARY KEY GENERATED BY DEFAULT AS IDENTITY` (`1..2,147,483,647`) |
| `name` | `text` | `NOT NULL UNIQUE` (`search_token_fields_name_unique`) |
| `created_at` | `timestamptz(6)` | `NOT NULL DEFAULT now()` |

### 4. `search_token_backfill_state` (Entity: `SearchTokenBackfillState`, Singular)

Operational checkpoint and phase table for resumable shadow backfill, swap, and per-tenant rekey:

| Column | PostgreSQL Type | Constraints & Purpose |
|---|---|---|
| `id` | `uuid` | `PRIMARY KEY DEFAULT gen_random_uuid()` |
| `scope_key` | `text` | `NOT NULL UNIQUE` (`'__migration__'` for global phase row; `'<entityType>#p<partitionIndex>/<partitionCount>[#t:<tenantId\|null>]'` for partition cursors; `'rekey:[force:]<entityType>#p<partitionIndex>/<partitionCount>#t:<tenantId\|null>'` for rotation cursors) |
| `phase` | `text` | `NOT NULL` (`'dual_write' \| 'backfilling' \| 'ready_to_swap' \| 'completed'` on `'__migration__'`; `'running' \| 'completed' \| 'failed'` on partition and rekey rows) |
| `entity_type` | `text` | `NULL` |
| `tenant_id` | `uuid` | `NULL` |
| `partition_index` | `smallint` | `NOT NULL DEFAULT 0` |
| `partition_count` | `smallint` | `NOT NULL DEFAULT 1` |
| `last_entity_id` | `uuid` | `NULL` — keyset resume cursor (`WHERE id > last_entity_id ORDER BY id ASC`) |
| `target_key_version` | `smallint` | `NULL` — expected key version for rekey verification |
| `records_processed` | `bigint` | `NOT NULL DEFAULT 0` |
| `tokens_written` | `bigint` | `NOT NULL DEFAULT 0` |
| `error_message` | `text` | `NULL` — sanitized diagnostic message (never secrets/PII) |
| `started_at` | `timestamptz(6)` | `NOT NULL DEFAULT now()` |
| `updated_at` | `timestamptz(6)` | `NOT NULL DEFAULT now()` |
| `completed_at` | `timestamptz(6)` | `NULL` |

*(No encryption maps needed on these four internal tables: `search_tokens` stores keyed HMACs only; dictionary tables store schema/field identifiers only; `search_token_backfill_state` stores operational cursors and counts only. No PII or user-entered text is stored in any of these tables.)*

---

## API Contracts

### 1. HTTP REST APIs (Zero Breaking Changes)

No HTTP route URL, HTTP method, request parameter, or response JSON envelope changes.
- All list routes (`GET /api/customers/people`, `/companies`, `/deals`, `/deals/aggregate`, `/deals/map`, `GET /api/sales/orders`, `/quotes`, `/invoices`, `/credit-memos`, `/channels`, `GET /api/auth/users`, `GET /api/customer_accounts/admin/users`, `GET /api/messages`, `GET /api/checkout/transactions`, `GET /api/inbox_ops/proposals`, `GET /api/documents/[id]/principals`, `GET /api/phone_calls/calls`, etc.) and search routes (`GET /api/search`, `GET /api/search/search/global`) preserve their exact OpenAPI schemas, pagination limits (`pageSize <= 100`), and declarative `metadata` (`requireAuth`, `requireFeatures`).
- **Error contract on KMS outage during cold token-key read:** authenticated routes return existing `503` `{ "error": "api.errors.serviceUnavailable", "code": "ENCRYPTION_UNAVAILABLE" }` (`EncryptionUnavailableError`, per `2026-11-25-tenant-encryption-kms-unavailable-policy.md` D9/D32); public auth routes return their existing generic `500` without leaking KMS status (per D28 of that spec).
- **Observable search behavior changes (per finalized Decisions 1–4):**
  - Searching list/global search boxes for dropped plaintext enum values (`active`, `prospect`, `referral`, `web_form`) returns 0 hits from `search_tokens` (use structured list filters); `$ilike` column filters on plaintext enums and `literalSearchFields` (document numbers) continue matching via direct SQL `ILIKE` bypass.
  - Searching for a non-word prefix inside a long-text field (`stake` inside `stakeholder` in a description/note) no longer matches (whole words like `budget` continue matching 100%).
  - Cross-source multi-word phrases across `customer_entity` + profile (`"Discuss pricing"`) now match on both list search and global Cmd+K.
  - Document-number suffix and separator searches (`1207` in `ORDER-20261207`, `ZK 1/2026`) now match when plaintext.
  - Terms containing `ə`/`Ə` now fold to `e`/`E` on both index and query paths.

### 2. Shared TypeScript Programmatic Contracts (`@open-mercato/shared`)

Explicit export entries MUST be added to `packages/shared/package.json` for every new subpath (`./lib/search/tokenKey`, `./lib/search/dictionary`, `./lib/search/storageMode`, `./lib/search/fieldPolicy`, `./modules/search` alongside existing `./lib/search/tokenLookup`) per `.ai/lessons/new-shared-deep-import-paths-should-get-explicit-export.md`:

```ts
// @open-mercato/shared/modules/search (Phase 1 — additive)
export type SearchFieldPolicy = {
  searchable?: string[]
  hashOnly?: string[]
  excluded?: string[]
  enumFields?: string[]
  longTextFields?: string[]
  literalSearchFields?: string[]
  nonSearchableMetadataFields?: string[]
}

export type SearchTokenParentSource = {
  entityId: EntityId
  joinTable: string
  profileIdColumn?: string
  parentIdColumn: string
  parentFields?: string[]
}

// @open-mercato/shared/lib/search/tokenKey (Phase 1 — new, wired in Phase 2; 2-domain HKDF split in #11995)
export const SEARCH_TOKEN_HKDF_INFO = 'om-search-token-v1'
export const SEARCH_TOKEN_ENCRYPTED_HKDF_INFO = 'om-search-token-encrypted-v1'
export const SEARCH_TOKEN_KEY_CACHE_TTL_MS: number // 15 * 60 * 1000 (matches tenantDataEncryptionService.ts:70)
export type SearchTokenKeyDomain = 'plaintext' | 'encrypted'
export type SearchTokenKeyMaterial = {
  key: Buffer                 // 32-byte HKDF-SHA256 derived HMAC key
  keyVersion: number          // deterministic int2 in 1..32767 (derived from plaintextKey)
  scope: 'tenant' | 'instance'
  domain?: SearchTokenKeyDomain
}
export type SearchTokenKeySet = {
  plaintext: SearchTokenKeyMaterial
  encrypted: SearchTokenKeyMaterial
  keyVersion: number          // shared 15-bit keyVersion across both domains for one DEK
  scope: 'tenant' | 'instance'
}
export type KeyedSearchTokenHash = {
  hash: string                // signed int8 decimal string (readBigInt64BE)
  keyVersion: number
}
export class SearchTokenKeyConfigurationError extends Error {
  readonly code = 'SEARCH_TOKEN_KEY_MISSING'
}
export function deriveSearchTokenKeySet(
  dek: Buffer,
  scope: { tenantId: string | null },
): SearchTokenKeySet
export function deriveSearchTokenKey(
  dek: Buffer,
  scope: { tenantId: string | null },
  domain?: SearchTokenKeyDomain,
): SearchTokenKeyMaterial
export function deriveSearchTokenKeyVersion(derivedKey: Buffer): number
export function hashSearchToken(normalizedToken: string, keyMaterial: SearchTokenKeyMaterial): KeyedSearchTokenHash
export function hashSearchTokenCandidates(
  normalizedTokens: readonly string[],
  readKeys: readonly SearchTokenKeyMaterial[],
): { allHashes: string[]; hashesByWord: string[][] }
export function resolveSearchTokenWriteKeySet(
  scope: { tenantId: string | null },
  deps?: SearchTokenKeyDeps,
): Promise<SearchTokenKeySet>
export function resolveSearchTokenWriteKey(
  scope: { tenantId: string | null },
  deps?: SearchTokenKeyDeps,
  options?: { domain?: SearchTokenKeyDomain },
): Promise<SearchTokenKeyMaterial>
export function resolveSearchTokenReadKeySets(
  scope: { tenantId: string | null },
  deps?: SearchTokenKeyDeps,
  options?: { updateScopeWarmCache?: boolean },
): Promise<SearchTokenKeySet[]>
export function resolveSearchTokenReadKeys(
  scope: { tenantId: string | null },
  deps?: SearchTokenKeyDeps,
  options?: { updateScopeWarmCache?: boolean; domains?: readonly SearchTokenKeyDomain[] },
): Promise<SearchTokenKeyMaterial[]>
export function assertSearchTokenKeyConfigured(kms?: KmsService | null): void
export function clearSearchTokenKeyCache(tenantId?: string | null): void

// @open-mercato/shared/lib/search/tokenLookup (Phase 1 — additive; Phase 2 — compact v2 cutover)
// In Phase 2, SearchTokenDatabase widens compatibly (entity_type: string | number,
// field: string | number, token_hash: string | bigint) and FindEntityIdsBySearchTokensInput.db
// accepts Kysely<SearchTokenDatabase> | Kysely<any> so existing typed callers stay source-compatible.
export type SearchTokenCrossSourceSpec = {
  entityType: string
  fields?: readonly string[] | null
  mapToEntityIds?: {
    table: string
    sourceColumn?: string
    targetColumn: string
    tenantColumn?: string
    organizationColumn?: string
  }
}
export function findEntityIdsBySearchTokensAcrossSources(input: {
  db: Kysely<any>
  sources: readonly SearchTokenCrossSourceSpec[]
  query: string
  scope?: SearchTokenScope
  config?: SearchConfig
  keyDeps?: SearchTokenKeyDeps
}): Promise<SearchTokenLookupResult>
```

### 3. CLI Contracts (`yarn mercato query_index ...`, Phase 2)

All existing CLI commands (`rebuild`, `rebuild-all`, `reindex`, `purge`) remain STABLE and unchanged in flags/behavior (with `reindex` automatically using the active `storageMode` and skipping `RESERVED_SYSTEM_ENTITY_TYPES`). Six additive subcommands are registered in `packages/core/src/modules/query_index/cli.ts`, each with an explicit `databaseAccess` declaration (`packages/shared/src/lib/db/cli.ts`):

| Command | `databaseAccess` | Flags | Behavior & Exit Codes |
|---|---|---|---|
| `yarn mercato query_index search-tokens:status` | `'tenant-or-maintenance'` | `[--tenant <uuid>] [--json]` | Prints active `storageMode` (`compact_v2` / `legacy_v1_with_shadow` / `legacy_v1`), shadow backfill cursor completion, dictionary table utilization (`entity_types`: `count / 32767`, warns ≥ 25,000; `fields`: `count / 2,147,483,647`, warns ≥ 1,500,000,000), `key_version` distribution per tenant, `keyVersionCollisionWithOldKey` warning flag (evaluated over `{ domains: ['plaintext'] }` / `resolveSearchTokenReadKeySets` so paired plaintext & encrypted domain keys sharing one DEK `key_version` never false-trigger), and whether `search_tokens_legacy` exists. Exit `0`. |
| `yarn mercato query_index search-tokens:backfill` | `'tenant-or-maintenance'` | `[--tenant <uuid>] [--entity <id>] [--partitions 1] [--partition-index <0..N-1>] [--batch 500] [--skip-indexes] [--resume] [--force]` | Resumable, idempotent keyset backfill into `search_tokens_v2` (defaults to `--partitions 1` for a single linear scan; pass `--partitions N --partition-index i` with `0 <= i < N` to shard across parallel worker processes). Fails fast (exit `78`) if search-token key is misconfigured; ensures `system:query_index:search_token` is provisioned on Vault / strict explicit KMS drivers (OpenBao) before scanning global entities. Reads base tables + `custom_field_values` + `custom_field_defs` + `entity_translations` directly; skips legacy 66 GB tally-compare and skips `entity_indexes` writes. **Live-write lost-update guard:** the keyset scan selects record identities only. For each scoped record, take the same transaction-scoped advisory lock as live dual-writes and deletes, then re-read the authoritative record and its token inputs using fresh READ COMMITTED statements. Replace its shadow tokens in that transaction, or clear them when the record is absent or produces zero tokens. Checkpoint only after the writes commit. A bounded keyset catch-up pass uses the same protocol. Checkpoints per partition in `search_token_backfill_state`. Unless `--skip-indexes` is passed or the run is scoped (`--entity`, `--tenant`, or single-shard `--partition-index` with `--partitions > 1`), runs `search-tokens:build-indexes` upon completion. Exit `0` on full success; non-zero on invalid flags or unrecoverable batch/key failure (safe to re-run with `--resume`). |
| `yarn mercato query_index search-tokens:build-indexes` | `'maintenance'` | `[--no-concurrently]` | Drops any invalid build stubs (`indisvalid = false`) non-blockingly via **`DROP INDEX CONCURRENTLY IF EXISTS`** (outside any transaction, per `.ai/lessons/concurrent-index-migrations-must-recover-from-invalid-build-stubs.md`), builds `search_tokens_v2_covering_lookup_idx` (`INCLUDE (entity_id)`), `search_tokens_v2_entity_idx`, and `search_tokens_v2_presence_idx` using **`CREATE INDEX CONCURRENTLY` by default** outside any transaction (so live dual-writes are never blocked by `SHARE` locks; `--no-concurrently` is opt-in for offline maintenance windows), runs `ANALYZE search_tokens_v2`, and marks `phase = 'ready_to_swap'`. Exit `0`. |
| `yarn mercato query_index search-tokens:swap` | `'maintenance'` | `[--drop-legacy] [--lock-timeout-ms 5000] [--retries 3]` | Verifies `phase === 'ready_to_swap'` and all 3 `search_tokens_v2` indexes have `indisvalid = true`. Inside one short transaction with `SET LOCAL lock_timeout`: acquires `ACCESS EXCLUSIVE` on `search_tokens, search_tokens_v2`; renames `search_tokens → search_tokens_legacy`, renames the PK constraint via `ALTER TABLE "search_tokens_legacy" RENAME CONSTRAINT "search_tokens_pkey" TO "search_tokens_legacy_pkey"` (guarded by a `pg_constraint` existence check so both constraint and backing index rename cleanly), and renames the 4 non-PK legacy indexes (`search_tokens_lookup_idx`, `search_tokens_entity_idx`, `search_tokens_tenant_token_hash_idx`, `search_tokens_presence_idx` → `search_tokens_legacy_*` via `ALTER INDEX IF EXISTS`); renames `search_tokens_v2 → search_tokens` and its 3 indexes to canonical names (`search_tokens_covering_lookup_idx`, `search_tokens_entity_idx`, `search_tokens_presence_idx`); sets `phase = 'completed'`; emits `query_index.search_token.swapped`. When `--drop-legacy` is passed, runs `DROP TABLE IF EXISTS search_tokens_legacy` outside the swap transaction. Exit `0`; non-zero on lock timeout or failed precondition (no partial swap). |
| `yarn mercato query_index search-tokens:drop-legacy` | `'maintenance'` | `[--yes]` | Drops `search_tokens_legacy` after verifying active `storageMode === 'compact_v2'` and `phase === 'completed'`. Idempotent. |
| `yarn mercato query_index search-tokens:rekey` | `'tenant-or-maintenance'` | `(--tenant <uuid> \| --global) [--entity <id>] [--batch 500 \| --batch-size 500] [--partitions 1] [--partition-index <0..N-1>] [--resume=false] [--force]` | Resumable, **bounded keyset-paginated** token-only key-rotation sweep (defaults to `--partitions 1`; pass `--partitions N --partition-index i` with `0 <= i < N` to shard across parallel worker processes) for a single tenant (`--tenant <uuid>`) or null-tenant global catalogue rows (`--global`, used for `OM_SEARCH_TOKEN_INSTANCE_KEY` rotation; full tenant DEK rotation continues to use `query_index reindex --tenant <id> --force` so `entity_indexes.doc` ciphertext is also re-encrypted): walks records in bounded `WHERE id > cursor ORDER BY id ASC LIMIT batch` pages whose tokens have `key_version != currentKeyVersion` (or all scoped records with `--force`, automatically forced if `key_version` collides with an active old read key — checked via `{ domains: ['plaintext'] }` / `resolveSearchTokenReadKeySets` to avoid false positives between paired domains of one DEK; pass `--resume=false` to ignore/reset saved rekey checkpoints and rescan from the beginning), re-reads & decrypts source records, and rewrites their `search_tokens` under the new paired 2-domain HKDF `SearchTokenKeySet`. Emits `query_index.search_token.rekeyed`. |

---

## Internationalization (i18n) & UI/UX

- **No UI screens or components are added or modified** (backend/storage/query-engine/CLI specification; `--no-mockups` applied).
- **Error messages & i18n:**
  - HTTP `503` KMS-unavailable responses reuse the existing translated key `api.errors.serviceUnavailable` (already present across all app and `create-app` template locales).
  - Developer/internal exceptions (`SearchTokenKeyConfigurationError`, dictionary overflow, invalid storage mode) carry the `[internal]` prefix where appropriate per `packages/shared/AGENTS.md` so `yarn i18n:check-hardcoded` stays clean.
  - CLI subcommands (`search-tokens:*`) follow `query_index/cli.ts`'s English operator output convention and redact all keys/secrets. If `entities.rotation.reindex` in `packages/core/src/modules/entities/cli.ts` is updated to mention `search-tokens:status` verification alongside `query_index reindex --force`, all `packages/core/src/modules/entities/i18n/*.json` locale files MUST stay synced (`yarn i18n:check-sync`).
- **Deferred UI follow-ups (explicitly non-blocking for `#11831`):** adding dedicated filter controls for `Deals` (`source`), `People`/`Companies` (`temperature`), and `Sales Documents` (`status`).

---

## Configuration

Every new or deprecated variable below MUST be updated directly in **both** `apps/mercato/.env.example` and `packages/create-app/template/.env.example` (note: `scripts/template-sync.ts` / `yarn template:sync:fix` syncs `src/**` and never reads `.env.example`, so parity is enforced by `packages/create-app/src/lib/template-env-parity.test.ts`!), added in the PR where that variable becomes live so `main` never advertises no-op switches:

| Variable | Default | PR Adding `.env.example` | Status & Purpose |
|---|---|---|---|
| `OM_SEARCH_ENUM_FIELDS` | *(empty)* | PR 1 (Phase 1) | New — comma-separated exact field overrides (`field`, `entityType@field`, or `-entityType@field` opt-out) merged with `SearchFieldPolicy.enumFields` + defaults. |
| `OM_SEARCH_LITERAL_SEARCH_FIELDS` | *(empty)* | PR 1 (Phase 1) | New — comma-separated exact field overrides merged with `SearchFieldPolicy.literalSearchFields`. |
| `OM_SEARCH_LONG_TEXT_PARTIALS` | `false` | PR 2 (Phase 2) | New — when `true`, restores prefix expansion on long-text fields (requires reindex). |
| `OM_SEARCH_LONG_TEXT_FIELDS` | *(empty)* | PR 2 (Phase 2) | New — comma-separated exact field overrides merged with `SearchFieldPolicy.longTextFields` + defaults. |
| `OM_SEARCH_TOKEN_INSTANCE_KEY` | *(empty)* | PR 2 (Phase 2) | New — optional explicit key for `tenant_id IS NULL` rows (and for deployments with `TENANT_DATA_ENCRYPTION=false`); otherwise derived from KMS `system:query_index:search_token`, `LOOKUP_HASH_PEPPER`, or `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`/`TENANT_DATA_ENCRYPTION_KEY`. |
| `OM_SEARCH_TOKEN_OLD_INSTANCE_KEY` | *(empty)* | PR 2 (Phase 2) | New — optional previous instance key for dual-read rotation of `tenant_id IS NULL` rows (or `TENANT_DATA_ENCRYPTION=false` installs). |
| `OM_SEARCH_MAX_CROSS_TENANT_SCOPES` | `500` | PR 2 (Phase 2) | New — maximum tenant scopes per keyset page during complete superadmin cross-tenant token lookups (`scope.tenantId === undefined`). |
| `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS` | `false` | Preserved | Unchanged default `false`; existing `true` opt-in remains supported. |
| `OM_SEARCH_HASH_ALGO` | `sha256` | PR 2 (Phase 2) | **Deprecated (`earliest-removal=0.13.0`)** — ignored on compact `search_tokens` (fixed `HMAC-SHA256 → int8`); applies only to `@deprecated hashToken()` and pre-swap legacy dual-writes; warns at startup if non-default under `compact_v2`. |
| `OM_SEARCH_STORE_RAW_TOKENS` | `false` | PR 2 (Phase 2) | **Deprecated (`earliest-removal=0.13.0`)** — ignored on compact `search_tokens` (`token` column dropped); emits loud startup warning if `true` under `compact_v2`. |

---

## Migration & Backward Compatibility

### Audit of All 14 Contract-Surface Categories (`BACKWARD_COMPATIBILITY.md`)

| # | Category | Classification | Phase 1 Impact | Phase 2 Impact & Compliance |
|---|---|---|---|---|
| **1** | Auto-Discovery File Conventions | FROZEN | None — `search.ts` export name (`searchConfig`) and directory conventions unchanged; `phone_calls/search.ts` is additive (`enabled: false` + `aclFeatures`). | None. |
| **2** | Type Definitions & Interfaces | STABLE | Additive optional fields on `SearchFieldPolicy` (`enumFields?`, `longTextFields?`, `literalSearchFields?`, `nonSearchableMetadataFields?`), `SearchEntityConfig` (`tokenParentSource?`), and `SearchConfig`. Zero required fields added/removed/narrowed. | Same; `SearchConfig.hashAlgorithm` and `SearchConfig.storeRawTokens` marked `@deprecated` (`earliest-removal=0.13.0`), retained in type for ≥1 minor. |
| **3** | Function Signatures | STABLE | Additive new exports (`tokenKey.ts`, `findEntityIdsBySearchTokensAcrossSources`). Existing signatures (`findEntityIdsBySearchTokens`, `tokenizeText`, `tokenizeStrictQuery`, `tokenizeQuery`, `hashToken`) unchanged; optional trailing `keyDeps?` param added where needed. | `hashToken()` and `sales` `buildAggregateSearchFilter()` marked `@deprecated` (`earliest-removal=0.13.0`) and kept functional as bridges for ≥1 minor. No production code calls deprecated `getDek()`/`createDek()`. |
| **4** | Import Paths | STABLE | All existing `@open-mercato/shared/lib/search/*` and `@open-mercato/shared/modules/search` paths preserved; new subpaths explicitly registered in `packages/shared/package.json`. | Unchanged. |
| **5** | Event IDs | FROZEN | None. | Additive new system events (`query_index.search_token.swapped`, `query_index.search_token.rekeyed`). Zero existing event IDs renamed/removed. |
| **6** | Widget Injection Spot IDs | FROZEN | None. | None. |
| **7** | API Route URLs | STABLE | None — all URLs, methods, and response schemas unchanged. | None — all URLs, methods, and response schemas unchanged; 503 `ENCRYPTION_UNAVAILABLE` reuses existing `2026-11-25-tenant-encryption-kms-unavailable-policy.md` D9 envelope. |
| **8** | Database Schema | ADDITIVE-ONLY | **Zero schema changes in PR 1.** | **Non-additive cutover on derived table `search_tokens` (see Emergency Security Exception below).** New tables (`search_token_entity_types`, `search_token_fields`, `search_token_backfill_state`) are purely additive. |
| **9** | DI Service Names | STABLE | None — existing DI keys (`queryEngine`, `searchService`, `searchIndexer`, `kmsService`, `tenantEncryptionService`) unchanged. | None — `serviceKeys.ts` (`2026-11-25-tenant-encryption-kms-unavailable-policy.md` D42) bridge continues to be honored for custom `tenantEncryptionService` replacements. |
| **10** | ACL Feature IDs | FROZEN | None. | None — existing `query_index.reindex` / `search.view` / `search.global` / `search.manage` unchanged. |
| **11** | Notification Type IDs | FROZEN | None. | None. |
| **12** | AI Agent, Tool, UI Part & Override IDs | FROZEN / STABLE | None — `search_schema` / `stripSensitiveFields` / `isGroupByAllowed` continue reading `searchable`/`hashOnly`/`excluded` unchanged. | None. |
| **13** | CLI Commands | STABLE | None. | Additive new `query_index search-tokens:*` subcommands only; existing `rebuild`, `rebuild-all`, `reindex`, `purge` signatures preserved. **Startup / `init` preflight behavior change:** key-less installs (including `TENANT_DATA_ENCRYPTION=false`) with `OM_SEARCH_ENABLED=true` now fail fast (exit `78`) — covered under Emergency Security Exception below. |
| **14** | Generated File Contracts | STABLE | `search.generated.ts` export names & entry shapes unchanged (`phone_calls` added as `enabled: false` policy-only entry with `aclFeatures`). | `E.query_index.search_token` preserved via plain exported `export class SearchToken` (no `@Entity` decorator, detected by `entity-ids.ts`, silently ignored by MikroORM v7 `MetadataDiscovery` when `@Entity()` classes coexist); new generated entity IDs (`search_token_entity_type`, `search_token_field`, `search_token_backfill_state`) are additive; `tableInventory.generated.ts` updated. |

### Emergency Security Exception for §8 `search_tokens` Cutover & §13 Startup Key Guard (PR 2)

Modifying `search_tokens` in place (changing `token_hash text → bigint`, `entity_id text → uuid`, `entity_type text → smallint`, `field text → integer`, dropping surrogate `id` and raw `token` columns, replacing legacy indexes), refusing raw-token writes under `OM_SEARCH_STORE_RAW_TOKENS=true`, and failing fast at startup/`init` (exit `78`) when `OM_SEARCH_ENABLED=true` with no key source (including `TENANT_DATA_ENCRYPTION=false` installs that previously started without keys) constitute non-additive §8 / §13 changes. Per `BACKWARD_COMPATIBILITY.md` → *Emergency Security Exception*:

1. **Qualifying condition:** The existing `token_hash text` column stores unkeyed `SHA-256(token)` hashes (99.4% reversible via offline dictionary without encryption keys, exposing encrypted PII), and the `token text` column permits storing plaintext tokens directly. Retaining those columns or allowing key-less startups / `OM_SEARCH_STORE_RAW_TOKENS=true` writes would leave the vulnerability persisted at rest and defeat the 90% storage reduction (66.44 GB → 6.7 GB). Furthermore, `search_tokens` is a derived, rebuildable internal index (excluded from `data_exit`, zero production ORM callers — one test file, `search-tokens-uncorrelated.pg.test.ts`, is updated in Phase 2 — accessed via framework abstractions).
2. **Narrowest removal & no vulnerable opt-in:** After swap (`compact_v2`), no flag or config toggle can write unkeyed hashes or raw plaintext tokens into `search_tokens`, and `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` cannot bypass keyed hashing. The transitional `legacy_v1_with_shadow` reader exists strictly for online zero-downtime upgrade before `search-tokens:swap` runs and cannot be opted back into once swapped.
3. **Steps 4 & 5 satisfied:** This spec documents the full migration & backward compatibility contract, and PR 2 ships a comprehensive `UPGRADE_NOTES.md` entry covering client, module-author, and operator actions (including configuring `OM_SEARCH_TOKEN_INSTANCE_KEY` or `LOOKUP_HASH_PEPPER` on `TENANT_DATA_ENCRYPTION=false` installs).
4. **Dated entry & maintainer sign-off (PR 2 merge gate):** PR 2 MUST append a concise dated exception record at the end of `BACKWARD_COMPATIBILITY.md` (linking `UPGRADE_NOTES.md` and staying within `packages/create-app/src/lib/compatibility-context-budget.test.ts` byte caps!), carry the `security` label, and obtain explicit named sign-off from a core-team maintainer (`.github/core-team.json`) before merge.

### Deprecation Schedule (`earliest-removal=0.13.0`, Current Version `0.11.0`)

Every deprecated symbol carries `@deprecated ... earliest-removal=0.13.0` (satisfying `yarn deprecations:check` and keeping ≥1 full minor release `0.12.x` as bridge):
- `hashToken()` in `@open-mercato/shared/lib/search/tokenize` → migrate to `hashSearchToken()` in `@open-mercato/shared/lib/search/tokenKey`.
- `SearchConfig.hashAlgorithm` / `OM_SEARCH_HASH_ALGO` → fixed `HMAC-SHA256 → int8`; ignored on `compact_v2`.
- `SearchConfig.storeRawTokens` / `OM_SEARCH_STORE_RAW_TOKENS` → raw `token` column dropped; ignored with warning on `compact_v2`.
- `buildAggregateSearchFilter()` in `packages/core/src/modules/sales/api/utils.ts` → migrate to explicit field `$or` `$ilike` filters; `QueryEngine` bridges `search_text` filters across all kept fields through `0.12.x`.
- `entity_indexes.doc.search_text` property (`packages/core/src/modules/query_index/lib/document.ts`) → retained in `entity_indexes.doc` (never written to `search_tokens`!) through `0.12.x` so `HybridQueryEngine`'s `OM_SEARCH_ENABLED=false` / `hasTokens === false` fallback and existing `indexer.test.ts` / `search-text-decrypted-aggregate.test.ts` remain unbroken until `0.13.0`.
- Transitional `legacy_v1_with_shadow` SQL branches in `tokenLookup.ts`, `engine.ts`, `not-ilike.ts`, `token.strategy.ts`, `availability.ts`, and `search-tokens.ts` → `@deprecated earliest-removal=0.13.0`, removable after operators complete the `search-tokens:swap` cutover.

### Operator Upgrade Procedure (`UPGRADE_NOTES.md` Plan)

1. **Pre-upgrade check (all deployments):** Ensure an encryption key source is configured (`VAULT_*`, `OM_KMS_DRIVER`, `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, `TENANT_DATA_ENCRYPTION_KEY`, `LOOKUP_HASH_PEPPER`, or `OM_SEARCH_TOKEN_INSTANCE_KEY`). Startup now fails fast (exit `78` in `init`/preflight) if `OM_SEARCH_ENABLED=true` and no key is configured — including `TENANT_DATA_ENCRYPTION=false` deployments (set `OM_SEARCH_TOKEN_INSTANCE_KEY` or `LOOKUP_HASH_PEPPER`, or disable search with `OM_SEARCH_ENABLED=false`). Remove `OM_SEARCH_STORE_RAW_TOKENS=true` if previously enabled for debugging.
2. **Fresh installations & empty databases:** Run `yarn db:migrate` as normal. The migration checks `pg_attribute` for idempotency, runs an unlocked `SELECT EXISTS (SELECT 1 FROM search_tokens LIMIT 1)` check, and only when empty sets `lock_timeout = '5000ms'`, acquires `LOCK TABLE search_tokens IN ACCESS EXCLUSIVE MODE`, re-checks emptiness (double-checked lock), and creates the compact v2 schema + dictionaries + 3 indexes immediately (< 10 ms). No backfill step needed.
3. **Existing installations with populated `search_tokens`:**
   - **Step A (deploy & migrate — online, < 1 s):** Deploy PR 2 and run `yarn db:migrate`. The migration creates `search_token_entity_types`, `search_token_fields`, `search_token_backfill_state`, and shadow table `search_tokens_v2` (with `search_tokens_v2_entity_idx`), leaving legacy `search_tokens` live for reads while live writes dual-write to both tables. Respects `#11815` preflight timeout cleanly.
   - **Step B (backfill & build indexes — online, resumable):** Run `yarn mercato query_index search-tokens:backfill` (defaults to `--partitions 1 --batch 500`; safe to Ctrl+C and resume with `--resume`; optionally shard across parallel workers with `--partitions N --partition-index i` followed by `yarn mercato query_index search-tokens:build-indexes` once all workers complete). Live search continues on legacy `search_tokens` at 100% availability while concurrent live mutations are protected against stale backfill overwrites (lock-before-read protocol and final catch-up sweep). Unscoped single-process runs automatically build the covering lookup and presence indexes on `search_tokens_v2` using `CREATE INDEX CONCURRENTLY` at completion.
   - **Step C (verify & atomic swap — < 50 ms lock):** Run `yarn mercato query_index search-tokens:status` to confirm `phase: ready_to_swap`, then run `yarn mercato query_index search-tokens:swap`. Running containers auto-detect the swap and switch reads/writes to compact `search_tokens`.
   - **Step D (verify parity & reclaim disk):** Smoke-test list and Cmd+K search, then run `yarn mercato query_index search-tokens:drop-legacy` (or pass `--drop-legacy` in Step C) to drop `search_tokens_legacy` and reclaim ~90% of `search_tokens` disk space immediately without `VACUUM FULL`.
   - **Rollback before Step D:** Follow the maintenance rebuild in [Upgrade Notes](../../UPGRADE_NOTES.md#compact-keyed-search_tokens-storage-and-zero-downtime-shadow-cutover-11831). Keep reads and writes stopped while restoring the names and rebuilding the legacy projection from current source records. Force a new shadow backfill before a second cutover.
4. **Future key rotation (`entities rotate-encryption-key`):** Set `TENANT_DATA_ENCRYPTION_OLD_KEY` (or keep Vault + fallback dual-read active), rotate encrypted data, run **`yarn mercato query_index reindex --tenant <id> --force`** (required to re-encrypt `entity_indexes.doc` AES-GCM ciphertext AND rebuild `search_tokens` under the new tenant HKDF key!), confirm via `yarn mercato query_index search-tokens:status --tenant <id>` that 0 rows remain on the old `key_version` and no `keyVersionCollisionWithOldKey` warning is active, then unset the old key. Use `yarn mercato query_index search-tokens:rekey --global` (for `OM_SEARCH_TOKEN_INSTANCE_KEY` / null-tenant rotations) or `--tenant <id>` (for token-only tenant catch-up; pass `--resume=false` to ignore saved checkpoints and rescan from the beginning) where `entity_indexes.doc` does not need re-encryption.
5. **Custom / standalone app module authors:** Declare `enumFields`, `longTextFields`, `literalSearchFields`, or `nonSearchableMetadataFields` in module `search.ts` if custom entities need non-default behavior (policy-only entities MUST set `enabled: false` and owning `aclFeatures`); run `yarn generate`, and update both `apps/mercato/.env.example` and `packages/create-app/template/.env.example` directly when adding env vars (verified by `template-env-parity.test.ts`; run `yarn template:sync:fix` for mirrored `src/**` files).

---

## Implementation Plan

Delivered as **two stacked implementation PRs within one release boundary**:

### Phase 1 (PR 1 — Zero DB Schema Change, Zero Reindex, Target: `main`)

Goal: Ship the extensible `SearchFieldPolicy` contract, plaintext SQL `ILIKE` bypasses in both query engines, reader `tenant_id =` & `tokenizeStrictQuery` prep, single-SQL `UNION ALL` merge in `customers`, and the complete keyed `HMAC-SHA256 → int8` / HKDF / rotation helper API in `@open-mercato/shared` (unwired from the live DB table). Zero migrations, zero reindex, 100% backward-compatible.

1. **Step 1.1 — Extend `SearchFieldPolicy` & global registry (`packages/shared/src/modules/search.ts`, `lib/search/config.ts`, `lib/search/fieldPolicy.ts`):**
   - Add optional `enumFields`, `longTextFields`, `literalSearchFields`, `nonSearchableMetadataFields` to `SearchFieldPolicy` and optional `tokenParentSource` to `SearchEntityConfig`.
   - Move `_searchModuleConfigs` onto `globalThis[Symbol.for('@open-mercato/shared/search-module-configs')]` with cached derived field-policy lookup rebuilt on `registerSearchModuleConfigs()`.
   - Add `parseScopedFieldList`, live PR 1 env vars (`OM_SEARCH_ENUM_FIELDS`, `OM_SEARCH_LITERAL_SEARCH_FIELDS`), default exact-match field sets (strictly separate from substring `DEFAULT_BLOCKLIST`), and `resolveEntitySearchFieldPolicy(entityType, config)` (reading registered configs regardless of `enabled: false`).
   - Add explicit `packages/shared/package.json` export entries (`./lib/search/fieldPolicy`, `./lib/search/tokenKey`, `./modules/search`).
2. **Step 1.2 — Declare core module policies (`customers/search.ts`, `sales/search.ts`, `phone_calls/search.ts`):**
   - Create `packages/core/src/modules/phone_calls/search.ts` declaring `enabled: false`, `aclFeatures: ['phone_calls.view']`, `literalSearchFields: ['external_call_id', 'external_conversation_id', 'provider_key']`, and `enumFields: ['direction', 'status', 'ingest_status']`.
   - Update `packages/core/src/modules/sales/search.ts` to declare `literalSearchFields` (`order_number`, `quote_number`, `invoice_number`, `credit_memo_number`) and `enumFields` on sales document entities.
   - Update `packages/core/src/modules/customers/search.ts` to declare `enumFields`, `longTextFields`, `nonSearchableMetadataFields`, and `tokenParentSource` on `customer_person_profile` and `customer_company_profile`, plus policy-only entries for `customers:customer_entity` (`enabled: false, aclFeatures: ['customers.people.view']`) and `customers:customer_interaction` (`enabled: false, aclFeatures: ['customers.activities.view']`).
   - Run `yarn generate` so `search.generated.ts` picks up `phone_calls/search.ts`, and verify `global-search-acl.test.ts` passes with zero leakage into global Cmd+K / Meilisearch / Vector.
3. **Step 1.3 — Plaintext SQL `ILIKE` bypasses & full-word query tokenization in BOTH query engines (`HybridQueryEngine` & `BasicQueryEngine`):**
   - In `packages/shared/src/lib/query/engine.ts` (`BasicQueryEngine`): add `resolveEncryptedCustomFieldKeys(entity, tenantId)` reading `custom_field_defs.config_json.encrypted` (matching `HybridQueryEngine`'s fail-closed semantics).
   - In both `packages/core/src/modules/query_index/lib/engine.ts` (`HybridQueryEngine`) and `BasicQueryEngine`:
     - When `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS=false`, bypass `search_tokens` → direct SQL `ILIKE` for any field classified in `enumFields` or `literalSearchFields` **iff proven plaintext** via runtime `encryption_maps` (`getEncryptedFieldNames(..., { ignoreRuntimeHealth: true })` wrapped in `try/catch`, regardless of `hashField`, including parent `customer_entity` map for CRM profiles) or `custom_field_defs.config_json.encrypted !== true` (`cf:*`). Automatically keep `search_tokens` if encrypted or if map resolution throws / returns `null`, and preserve `meta.ciphertextSearchWarnings` across result replacement.
     - Delete the hardcoded `phoneCallLiteralSearchFields` (`query_index/lib/engine.ts:93,2402-2411`), now driven by `SearchFieldPolicy.literalSearchFields`.
     - Replace all `tokenizeText` read sites — all 8 sites in `HybridQueryEngine` (`query_index/lib/engine.ts:906,932,1306,1993,2217,2320,2421,3556`), all 6 sites in `BasicQueryEngine` (`shared/lib/query/engine.ts:622,649,679,754,1309,2154`), and both sites in `packages/shared/src/lib/query/not-ilike.ts` (`:45,60`) — with full-word query tokenization (`tokenizeStrictQuery` on short fields; non-prefix-pruning `tokenizeQuery` / `{ ...config, enablePartials: false }` on `longTextFields` / multiline CFs so queries like `"anna annabelle"` do not prune `"anna"`).
4. **Step 1.4 — Reader `tenant_id =` prep, strict org scope & `customer_accounts` migration (`tokenLookup.ts`, `not-ilike.ts`, `customer_accounts/api/admin/users.ts`):**
   - Replace `tenant_id IS NOT DISTINCT FROM` (and `organization_id IS NOT DISTINCT FROM NULL`) with index-usable `tenant_id = $1` / `tenant_id IS NULL` and explicit 5-state `organization_id`/`organizationIds` handling (short-circuiting `organizationIds.length === 0` to `{ matched: true, ids: [] }` and omitting the filter when `null`/`undefined`) in `packages/shared/src/lib/search/tokenLookup.ts`, `packages/shared/src/lib/query/not-ilike.ts`, and `packages/core/src/modules/query_index/lib/search-tokens.ts`. Also use non-prefix-pruning query tokenization in `tokenLookup.ts` when queried `fields` include any `longTextFields` column (e.g. `inbox_ops/api/proposals/route.ts:63`, `messages/lib/searchLookup.ts:14`, `customers/api/*/route.ts`).
   - Refactor `packages/core/src/modules/customer_accounts/api/admin/users.ts:397-429` from hand-rolled `search_tokens` SQL + `tokenizeText` onto `findEntityIdsBySearchTokens` (`tokenizeStrictQuery` + `tenant_id =`).
5. **Step 1.5 — Single-SQL `UNION ALL` cross-source merge in `customers` (`tokenLookup.ts`, `customers/api/utils.ts`):**
   - Implement `findEntityIdsBySearchTokensAcrossSources` in `packages/shared/src/lib/search/tokenLookup.ts` executing one `UNION ALL` SQL query joining mapped profile tables before `GROUP BY resolved_entity_id HAVING count(distinct token_hash) >= wordCount` (with identifier validation and strict 5-state tenant/org scoping on both `search_tokens` and joined tables).
   - Update `lookupSearchTokensAcrossSources` in `packages/core/src/modules/customers/api/utils.ts` to use `findEntityIdsBySearchTokensAcrossSources`, eliminating `mapScopedEntityIds`'s extra round-trip.
6. **Step 1.6 — Keyed `HMAC-SHA256 → int8` / HKDF / `key_version` / rotation helper API (`packages/shared/src/lib/search/tokenKey.ts` & `packages/shared/src/lib/encryption/kms.ts`):**
   - Export bounded `deriveTenantDekWithSecret(secret, keyId)` (backed by the shared `derivedTenantKeys` `BoundedTtlMemo`, async `crypto.pbkdf2`, 15 min TTL / 1,000 cap — never `createDerivedKeyKmsService()`) and the decoupled `globalThis` `registerDekInvalidationListener` / `notifyDekInvalidated` hook from `packages/shared/src/lib/encryption/kms.ts`.
   - Implement `SEARCH_TOKEN_KEY_CACHE_TTL_MS`, `deriveSearchTokenKey`, `deriveSearchTokenKeyVersion`, `hashSearchToken`, `hashSearchTokenCandidates`, `resolveSearchTokenWriteKey` (passing `{ secret: true }` / normalizing both KMS throws and `null` DEKs to `EncryptionUnavailableError`, mode-aware null-tenant precedence failing closed on Vault/`driver:*` without env fallthrough), `resolveSearchTokenReadKeys` (using `deriveTenantDekWithSecret` for `TENANT_DATA_ENCRYPTION_OLD_KEY`), `assertSearchTokenKeyConfigured` (branching explicitly on `describeKmsMode(kms)`: `mode === 'disabled'` requires explicit env key; `mode !== 'disabled'` requires `mode !== 'none' && kms.isConfigured?.() !== false` including `'custom'`, never `kms.isHealthy()`), `clearSearchTokenKeyCache`, and `SearchTokenKeyConfigurationError` strictly via `serviceKeys.ts` / `resolveReadDeks` / `resolveWriteDek` (never `.getDek()`, `.getTenantDek()`, or `.createTenantDek()`), with `globalThis` bounded TTL cache and fail-closed KMS error propagation.
   - Do **not** wire into live DB writes/reads in PR 1.
   - Mirror **only live PR 1 env vars** (`OM_SEARCH_ENUM_FIELDS`, `OM_SEARCH_LITERAL_SEARCH_FIELDS`) by editing **both** `apps/mercato/.env.example` and `packages/create-app/template/.env.example` directly and verifying with `packages/create-app/src/lib/template-env-parity.test.ts` (note: `yarn template:sync:fix` does not read `.env.example`). Phase-2-only env vars (`OM_SEARCH_LONG_TEXT_PARTIALS`, `OM_SEARCH_LONG_TEXT_FIELDS`, `OM_SEARCH_TOKEN_INSTANCE_KEY`, `OM_SEARCH_TOKEN_OLD_INSTANCE_KEY`, `OM_SEARCH_MAX_CROSS_TENANT_SCOPES`) are added in PR 2 (Step 2.7) so `main` never advertises no-op switches.
7. **Step 1.7 — Phase 1 unit, PostgreSQL & integration tests + validation gate:**
   - Unit + security tests for `tokenKey.ts` (64-bit collision sanity, per-tenant HKDF isolation, instance key for NULL tenant, missing-key fail-fast, `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` cannot disable keyed hashing, KMS cache hit + cold outage fail-closed, dual-read rotation with mixed-key multi-word word-slot verification, ~0% 3–4-char dictionary decode regression).
   - Unit + `.pg.test.ts` tests for `SearchFieldPolicy` resolution, `entityType@field` env overrides, exact-match vs `DEFAULT_BLOCKLIST`, policy-only `enabled: false` + `global-search-acl.test.ts` non-leakage, runtime `encryption_maps` (including `hashField` columns) + `cf:*` `config_json.encrypted` bypass/fallback in **both** `HybridQueryEngine` and `BasicQueryEngine`, `sales` doc-number suffix/separator search, `phone_calls` declarative bypass, `customer_accounts` token lookup, `organizationIds: []` fail-closed & `organizationIds: null` all-org semantics, and `customers` single-SQL `UNION ALL` cross-source merge (`"Discuss pricing"`).
   - Run full `validation.commands` gate from `.ai/agentic.config.json`.

#### Phase 1 File Manifest

| File | Action | Purpose |
|---|---|---|
| `packages/shared/src/modules/search.ts` | Modify | Additive `SearchFieldPolicy` fields, `SearchTokenParentSource`, `globalThis` config registry |
| `packages/shared/src/lib/search/config.ts` | Modify | Scoped field list parsing (`entityType@field`), live PR 1 env vars (`OM_SEARCH_ENUM_FIELDS`, `OM_SEARCH_LITERAL_SEARCH_FIELDS`) |
| `packages/shared/src/lib/search/fieldPolicy.ts` | Create | Exact-match default/module/env policy resolver (separate from `DEFAULT_BLOCKLIST`; reads `enabled: false` policy entries) |
| `packages/shared/src/lib/search/tokenKey.ts` | Create | Per-tenant HKDF, `HMAC-SHA256 → int8`, `key_version`, mode-aware dual-read, `globalThis` cache, `describeKmsMode` startup assertion |
| `packages/shared/src/lib/encryption/kms.ts` | Modify | Export bounded `deriveTenantDekWithSecret()` (backed by `derivedTenantKeys` TTL memo) & `globalThis` `registerDekInvalidationListener`/`notifyDekInvalidated` hook |
| `packages/shared/src/lib/search/tokenLookup.ts` | Modify | `tenant_id =` / `IS NULL`, strict 5-state org scoping, `findEntityIdsBySearchTokensAcrossSources` single-SQL `UNION ALL`, non-pruning long-text query tokenization |
| `packages/shared/src/lib/search/availability.ts` | Modify | Migrate `presenceCache`/`presentTables` to `globalThis` |
| `packages/shared/src/lib/query/engine.ts` | Modify | `BasicQueryEngine` plaintext `enumFields`/`literalSearchFields` bypass, `resolveEncryptedCustomFieldKeys`, full-word query tokenization (all 6 sites) |
| `packages/shared/src/lib/query/not-ilike.ts` | Modify | `tenant_id =` / `IS NULL`, full-word query tokenization (both sites) |
| `packages/shared/package.json` | Modify | Explicit export entries for new `./lib/search/*` subpaths and `./modules/search` |
| `packages/core/src/modules/query_index/lib/engine.ts` | Modify | `HybridQueryEngine` declarative plaintext bypass (replacing hardcoded `phone_calls` list), full-word query tokenization (all 8 sites) |
| `packages/core/src/modules/query_index/lib/search-tokens.ts` | Modify | Normalize `tenant_id IS NOT DISTINCT FROM` → `=` / `IS NULL` (non-breaking) |
| `packages/core/src/modules/customers/api/utils.ts` | Modify | Single-SQL `UNION ALL` cross-source merge via `findEntityIdsBySearchTokensAcrossSources` |
| `packages/core/src/modules/customers/search.ts` | Modify | Declare `enumFields`, `longTextFields`, `nonSearchableMetadataFields`, `tokenParentSource`, and `enabled: false` + `aclFeatures` policy entries for `customer_entity` & `customer_interaction` |
| `packages/core/src/modules/sales/search.ts` | Modify | Declare `literalSearchFields` (doc numbers) & `enumFields` |
| `packages/core/src/modules/phone_calls/search.ts` | Create | Declare `enabled: false`, `aclFeatures: ['phone_calls.view']`, `literalSearchFields` & `enumFields` for `phone_calls:phone_call` |
| `packages/core/src/modules/customer_accounts/api/admin/users.ts` | Modify | Migrate hand-rolled SQL + `tokenizeText` onto `findEntityIdsBySearchTokens` |
| `apps/mercato/.env.example` & `packages/create-app/template/.env.example` | Modify | Edit both files directly for live PR 1 env vars (`OM_SEARCH_ENUM_FIELDS`, `OM_SEARCH_LITERAL_SEARCH_FIELDS`); verify with `template-env-parity.test.ts` |
| `packages/shared/src/lib/search/__tests__/{tokenKey,fieldPolicy,tokenLookup}.test.ts` + `packages/core/src/modules/{query_index,customers,sales}/__tests__/*` | Create / Modify | Full Phase 1 unit, security, and `.pg.test.ts` coverage |

---

### Phase 2 (PR 2 — Single-Reindex Cutover, Stacked on PR 1)

Goal: Enforce the full tokenization policy, deprecate legacy unkeyed/raw options, introduce compact `search_tokens` + `smallint`/`integer` dictionaries (`search_token_entity_types`/`search_token_fields`) + covering/narrow-entity/compact-presence indexes + `key_version`, cut over all 23 reader/writer/preflight sites to `int8`/`uuid`/`integer`/`smallint`/HKDF, ship the resumable shadow-table backfill + live dual-write + concurrent index build + atomic swap + rekey CLI pipeline outside `yarn db:migrate`, and land full integration/parity/security tests + `UPGRADE_NOTES.md`.

1. **Step 2.1 — Tokenization policy enforcement, `NON_DECOMPOSING_FOLDS`, deprecations & system exclusions:**
   - `packages/shared/src/lib/search/tokenize.ts`: add `'\u0259': 'e'` and `'\u018f': 'E'` to `NON_DECOMPOSING_FOLDS` (automatically picked up by `tokenContainment.ts`); mark `hashToken()` `@deprecated` (`earliest-removal=0.13.0`); add `tokenizeIndexField` respecting per-field `enablePartials`.
   - `packages/shared/src/lib/search/config.ts`: add `OM_SEARCH_LONG_TEXT_FIELDS`, `OM_SEARCH_LONG_TEXT_PARTIALS` (default `false`), and `OM_SEARCH_MAX_CROSS_TENANT_SCOPES` (default `500`); mark `hashAlgorithm` / `OM_SEARCH_HASH_ALGO` and `storeRawTokens` / `OM_SEARCH_STORE_RAW_TOKENS` `@deprecated` (`earliest-removal=0.13.0`); emit once-per-process startup warnings when configured under `compact_v2`.
   - `packages/shared/src/lib/entities/system-entities.ts`, `query_index/lib/search-tokens.ts`, & `query_index/lib/reindexer.ts`: add `query_index:entity_index_job`, `query_index:indexer_error_log`, `query_index:indexer_status_log`, `query_index:search_token_entity_type`, `query_index:search_token_field`, and `query_index:search_token_backfill_state` to `RESERVED_SYSTEM_ENTITY_TYPES`, exclude all `RESERVED_SYSTEM_ENTITY_TYPES` in `TOKEN_EXCLUDED_ENTITY_TYPES`, and guard `reindexer.ts:288` with `isReservedSystemEntityType(entityType)`.
   - `packages/core/src/modules/query_index/lib/{document,indexer,batch,search-tokens}.ts`:
     - Stop writing `search_text` into `search_tokens` (capturing 100% of the 97.2M-row savings) while keeping `entity_indexes.doc.search_text` marked `@deprecated` (`earliest-removal=0.13.0`) so `HybridQueryEngine`'s `OM_SEARCH_ENABLED=false` / `hasTokens === false` fallback and existing `indexer.test.ts` / `search-text-decrypted-aggregate.test.ts` stay intact through `0.12.x`.
     - Add a batched `custom_field_defs` query (`key`, `kind`, `config_json`) to `batch.ts:219-234` (matching `indexer.ts:166-180`) so batch reindexing and backfill enforce whole-word-only tokenization on `longTextFields` and `cf:*` with `kind === 'multiline'` (`value_multiline`, unless `OM_SEARCH_LONG_TEXT_PARTIALS=true`) and preserve every `cf:*` column with `config_json.encrypted === true`.
     - Omit plaintext `enumFields` and `nonSearchableMetadataFields` (icons/colors) from `search_tokens`, strictly preserving every column encrypted at runtime via `encryption_maps` (`getEncryptedFieldNames(..., { ignoreRuntimeHealth: true })` wrapped in `try/catch` to fail closed on error, regardless of `hashField`, including parent `customer_entity` map) or `custom_field_defs.config_json.encrypted === true`.
     - Pass `parentCopiedFields` for `customer_person_profile` / `customer_company_profile` so parent copies are omitted from profile `search_tokens` while `entity_indexes.doc` stays intact.
     - Guard non-UUID `recordId` (`UUID_RE`) at token writer boundary (skip cleanly with once-per-entity-type debug log).
   - Remove icon/color fields from `buildSource` in `customers/search.ts:862-863`, `staff/search.ts:254-264`, `resources/search.ts:144-154` (intentionally stops indexing UI icons/colors across Meilisearch and Vector stores as well as `search_tokens`).
2. **Step 2.2 — Compact schema, dictionary tables, backfill state, migrations, RLS & `data_exit`:**
   - Add `SearchTokenEntityType`, `SearchTokenField`, `SearchTokenBackfillState` `@Entity()` classes and convert `SearchToken` to a **plain exported class (no `@Entity` decorator)** in `packages/core/src/modules/query_index/data/entities.ts` (preserving `E.query_index.search_token` via `entity-ids.ts`, silently ignored by MikroORM v7 `MetadataDiscovery` when `@Entity()` classes coexist).
   - Author lightweight `query_index` SQL migration (`Migration20261208000000_query_index_compact_search_tokens.ts`): checks `pg_attribute` (`token_hash` type `bigint`) first for strict idempotency; creates `search_token_entity_types`, `search_token_fields`, `search_token_backfill_state` (no physical FKs on `search_tokens`); runs an unlocked `SELECT EXISTS (SELECT 1 FROM search_tokens LIMIT 1)` check first and only when empty sets `lock_timeout = '5000ms'`, acquires `LOCK TABLE search_tokens IN ACCESS EXCLUSIVE MODE`, and re-checks emptiness (double-checked lock) — on empty `search_tokens`, replaces table in-place with compact v2 + 3 indexes + `phase = 'completed'`; on populated legacy `search_tokens`, skips `ACCESS EXCLUSIVE` completely and creates `search_tokens_v2` + `search_tokens_v2_entity_idx` + `phase = 'dual_write'` without touching the legacy table (respects `#11815`). Update `packages/core/src/modules/query_index/migrations/.snapshot-open-mercato.json` (removing `search_tokens` and adding the 3 new ORM tables; leave inert legacy `.snapshot-openmercato.json` untouched).
   - In `packages/core/src/modules/query_index/database.ts`, add `storageTables` declarations **only** for the 3 non-ORM tables (`search_tokens`, `search_tokens_v2`, `search_tokens_legacy`) using exact `{ schema: 'public', table: '...', tenantColumn: 'tenant_id', tenantType: 'uuid', tenantNullable: true, classification: 'mixed', reason: '...' }` entries (letting `generate-rls-table-inventory.mjs` auto-discover `search_token_entity_types` (`'global'`), `search_token_fields` (`'global'`), and `search_token_backfill_state` (`'mixed'`) with zero collision!).
   - Run `yarn build:packages` first (the script imports compiled `dist/`), then regenerate `packages/shared/src/lib/db/tableInventory.generated.ts`, update `packages/enterprise/src/modules/data_exit/lib/secretsDenylist.ts` (`DENIED_TABLES`) and `packages/core/src/modules/query_index/data-exit.ts`, and update `packages/core/src/__tests__/hot-path-indexes.test.ts` + `packages/core/src/modules/query_index/__tests__/search-tokens-uncorrelated.pg.test.ts`.
3. **Step 2.3 — Dictionary cache, storage-mode detector, and startup/KMS/Turbo/preflight wiring:**
   - Create `packages/shared/src/lib/search/dictionary.ts` and `packages/shared/src/lib/search/storageMode.ts` (explicit entries in `packages/shared/package.json`).
   - Add `OM_SEARCH_*` to `turbo.json` (`passThroughEnv` at lines `72, 81, 86` for `db:migrate`, `reinstall`, `initialize`). In `packages/starter/src/env-setup.mjs`, add `OM_SEARCH_TOKEN_INSTANCE_KEY`, `OM_SEARCH_TOKEN_OLD_INSTANCE_KEY`, `LOOKUP_HASH_PEPPER`, and `OM_SEARCH_ENABLED` to `encryptionSettings` (line `62`), and allow `OM_SEARCH_TOKEN_INSTANCE_KEY` / `LOOKUP_HASH_PEPPER` to satisfy `encryptionConfigured` (line `68`) **only** when `TENANT_DATA_ENCRYPTION` is explicitly disabled (`false`/`0`/`no`/`off`) so fresh installs with encryption enabled still auto-generate `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`.
   - Wire `assertSearchTokenKeyConfigured(kmsService)` into `packages/core/src/bootstrap.ts` (guarded by `process.env.NEXT_PHASE !== 'phase-production-build'` so `yarn build:app` succeeds without runtime secrets, memoized per env fingerprint, honoring `OM_SEARCH_ENABLED=false`), `packages/cli/src/lib/init-encryption-preflight.ts` (exit `78`, bypassing `!isEncryptionEnabled` and `policy === 'plaintext'` warn-only short-circuits when `OM_SEARCH_ENABLED !== 'false'`), and `packages/starter/src/encryption-preflight.mjs` (+ identical mirrored `scripts/dev-encryption-preflight.mjs` and `packages/create-app/template/scripts/dev-encryption-preflight.mjs` — keep all three files Node-stdlib-only at top level, preserving `fs.realpathSync` checks and byte-identity; gate `assertSearchTokenKeyConfigured` on `applicationRows > 0` at `:252` so fresh `'empty'`/`3D000` installs run `fillFreshInstallEncryptionKey` first, and include `OM_SEARCH_TOKEN_INSTANCE_KEY`/`LOOKUP_HASH_PEPPER` in `FILE_KEY_NAMES` at `:37`); exclude `search_tokens`, `search_tokens_v2`, and `search_tokens_legacy` from BOTH preflight's `SELECT DISTINCT tenant_id` scan (`:195`) AND its text-column ciphertext cursor scan (`:210-250`).
   - Invoke `notifyDekInvalidated(tenantId)` across all four invalidation paths (`HashicorpVaultKmsService.invalidateDek` override in `kms.ts`, `FallbackKmsService.invalidateDek` in `kms.ts:298`, `SelectedKmsDriverService.invalidateDek` in `kms-driver.ts:371`, and `TenantDataEncryptionService.invalidateDek` in `tenantDataEncryptionService.ts:1309`) so key invalidation immediately evicts derived HMAC keys without circular imports.
4. **Step 2.4 — Cut over all writers & orphan cleanup (`search-tokens.ts`, `indexer.ts`, `batch.ts`, `stale.ts`, `token.strategy.ts`):**
   - Update `replaceSearchTokensForRecord`, `replaceSearchTokensForBatch` (including the second `!rows.length` delete branch at `search-tokens.ts:602-606` with `smallint` dict ID lookup + early return, `UUID_RE` filter on `ids`, and dual-delete on `search_tokens_v2`), and `deleteSearchTokensForRecord` to resolve write HKDF key + dictionary IDs, update unchanged-tally compare select from `['field', 'token_hash', 'token']` to `['field', 'token_hash', 'key_version']`, and write compact `(token_hash int8, created_at, tenant_id, organization_id, entity_id uuid, field int4, entity_type int2, key_version int2)` with no `id`/`token`.
   - In `legacy_v1_with_shadow` mode, live writes dual-write to both legacy `search_tokens` and compact `search_tokens_v2` (acquiring the same lightweight per-entity `pg_advisory_xact_lock` on `search_tokens_v2` as backfill so concurrent edits cannot race), and deletes remove from both.
   - Update `stale.ts` (`purgeOrphans`, `retireScopedCatalogueRows`) for `smallint` `entity_type` (early-return if no dict ID; widen `CatalogueRetirementDatabase.entity_type` to `string | number`), `uuid` `entity_id` (`surviving.entity_id = <targetTable>.entity_id::text`, qualifying `search_tokens_v2.*` during dual-purge rather than hardcoded `search_tokens.*`, and filtering `excludeRecordIds` via `UUID_RE` to prevent `22P02`), and dual-purge on `search_tokens_v2` during `legacy_v1_with_shadow`.
   - Update `TokenSearchStrategy.purge()` (`token.strategy.ts:308-319`) for `smallint` `entity_type` (early-return if no dict ID) and `legacy_v1_with_shadow` dual-purge on `search_tokens_v2`.
5. **Step 2.5 — Cut over all readers & DI wiring (`tokenLookup.ts`, `availability.ts`, `BasicQueryEngine`, `HybridQueryEngine`, `not-ilike.ts`, `TokenSearchStrategy`, `packages/search/src/di.ts`, `customers`, `sales`, direct callers):**
   - Pre-resolve `storageMode`, `readKeys` (skipping `resolveSearchTokenReadKeys` when every `$ilike` filter takes a plaintext bypass), and all candidate `(entity, field)` dictionary IDs (base + `customFieldSources` + `joins` + `orFilters`) asynchronously in `BasicQueryEngine`, `HybridQueryEngine`, and `prepareNotIlikeFilters` **before** invoking synchronous SQL builders (`buildSearchTokensSub`, `applySearchTokens`, `buildTokenExclusion`, `bindNotIlikeValueSource`).
   - Switch `tokenLookup.ts` (`findEntityIdsBySearchTokens`, `findEntityIdsBySearchTokensAcrossSources`, compatibly widening `SearchTokenDatabase` column types to `entity_type: string | number`, `field: string | number`, `token_hash: string | bigint` so existing typed callers stay source-compatible), `availability.ts`, `BasicQueryEngine`, `HybridQueryEngine`, `not-ilike.ts`, and `TokenSearchStrategy` to compact `int8` (`sql.val` arrays) / `integer` / `smallint` + per-tenant/instance HKDF read keys + single-word `SELECT DISTINCT` & multi-word `CASE` dual-read + superadmin `tenantId === undefined` support + `legacy_v1_with_shadow` bridge + automatic cache invalidation (storage-mode, dictionary, and presence caches) & single retry on swap.
   - Use **type-aware `recordIdColumn` comparison** in `HybridQueryEngine`, `BasicQueryEngine`, and `not-ilike.ts`: omit `::text` ONLY when `recordIdColumn` is a known `uuid` base PK column (`b.id`); emit `SELECT st.entity_id::text FROM search_tokens ...` when `recordIdColumn` is `text` (`ei.entity_id`, `custom_field_values.record_id`, or non-UUID PKs) so PostgreSQL never throws `42883` (`text = uuid`) while preserving covering index-only scans!
   - Add `search_text` all-kept-fields bridge in `HybridQueryEngine` & `BasicQueryEngine`; deprecate `buildAggregateSearchFilter` in `sales/api/utils.ts` (`earliest-removal=0.13.0`) and migrate all 9 call sites (8 config routes + `packages/core/src/modules/sales/lib/makeStatusDictionaryRoute.ts`, covering 12 HTTP routes) to explicit field `$or` `$ilike` filters.
   - Remove `'search_text'` prepending in `customers/api/utils.ts:117` and drop redundant parent fields from child profile sources in `customers/api/people/route.ts` and `customers/api/companies/route.ts`, while **keeping** enum field names (`status`, `lifecycle_stage`, `source`) across `people`, `companies`, and `deals` routes so tenant-encrypted enum columns stay searchable.
   - In `packages/search/src/di.ts:185-193`, extend `TokenStrategyConfig` additively with optional `encryptionService`/`kmsService` and pass `encryptionService` (resolved at `:177`) + `tryResolve(container, 'kmsService')` into `new TokenSearchStrategy(db, { encryptionService, kmsService })`. Wire the 3-arm `UNION ALL` (`tenant direct` + `tenant tokenParentSource` incl. superadmin `requestedEntityTypes === undefined` + `tenant_id IS NULL` global catalogue with instance key) + `word_slot` `count(distinct word_slot)` scoring in `TokenSearchStrategy.search` + `search_token_entity_types` join when `indexDocFilter` or `custom_entities_storage` needs text names. (Note: `packages/core/src/modules/ecommerce/lib/storefrontSearch.ts:147-150` stays compatible via `tokenizeQuery().hashes.length > 0` / `.tokens.length > 0`.)
   - Pass container `tenantEncryptionService`/`kmsService` into `findEntityIdsBySearchTokens` callers (`auth/users`, `customer_accounts/admin/users`, `messages`, `checkout/transactions`, `inbox_ops/proposals`, `customers`) without creating extra containers.
6. **Step 2.6 — Resumable shadow backfill, concurrent index build, atomic swap, drop-legacy, status & rekey CLI (`query_index/cli.ts`, `lib/search-tokens-backfill.ts`, `events.ts`):**
   - Implement `lib/search-tokens-backfill.ts`: keyset pagination and idempotent replacement in `search_tokens_v2`, `system:query_index:search_token` setup provisioning for Vault/OpenBao, live-write lost-update guard (shared per-record `pg_advisory_xact_lock` before the fresh source read, including zero-token and missing-record cleanup, plus a bounded final catch-up sweep), per-partition cursor persistence in `search_token_backfill_state`, skipping legacy tally-compare and `entity_indexes` writes, invalid-index-stub recovery via **`DROP INDEX CONCURRENTLY IF EXISTS`** + default `CREATE INDEX CONCURRENTLY`, atomic swap transaction (`ALTER TABLE "search_tokens_legacy" RENAME CONSTRAINT "search_tokens_pkey" TO "search_tokens_legacy_pkey"` + `ALTER INDEX IF EXISTS` for the 4 non-PK legacy indexes + 3 new index renames, with `lock_timeout` + retries), `query_index.search_token.swapped` / `query_index.search_token.rekeyed` events, and bounded keyset-paginated per-tenant `rekey` sweep.
   - Register all 6 `search-tokens:*` subcommands with explicit `databaseAccess` declarations in `packages/core/src/modules/query_index/cli.ts` and wire `query_index/events.ts`.
   - In `entities rotate-encryption-key` (`packages/core/src/modules/entities/cli.ts:1157-1169`), **retain** `yarn mercato query_index reindex --tenant <id> --force` as the required command (because `entity_indexes.doc` ciphertext must also be re-encrypted) and append `yarn mercato query_index search-tokens:status --tenant <id>` for `key_version` verification (syncing all `packages/core/src/modules/entities/i18n/*.json` locales if `entities.rotation.reindex` text changes).
7. **Step 2.7 — Docs, `UPGRADE_NOTES.md`, `BACKWARD_COMPATIBILITY.md`, `.env.example`, and `create-app` sync:**
   - Update **both** `apps/mercato/.env.example` and `packages/create-app/template/.env.example` directly with Phase 2 env vars (`OM_SEARCH_LONG_TEXT_PARTIALS`, `OM_SEARCH_LONG_TEXT_FIELDS`, `OM_SEARCH_TOKEN_INSTANCE_KEY`, `OM_SEARCH_TOKEN_OLD_INSTANCE_KEY`, `OM_SEARCH_MAX_CROSS_TENANT_SCOPES`) + deprecation comments for `OM_SEARCH_HASH_ALGO`, `OM_SEARCH_STORE_RAW_TOKENS`, and clean stale `#5383`/`search_text` comments; verify parity with `packages/create-app/src/lib/template-env-parity.test.ts` (and run `yarn template:sync:fix` for mirrored `apps/mercato/src/modules/example/**` test updates).
   - Add the `UPGRADE_NOTES.md` entry (fresh install, existing upgrade runbook, `TENANT_DATA_ENCRYPTION=false` key setup, key rotation, deprecations, rollback with PK constraint + 4 legacy index renames).
   - Add a **concise** dated Emergency Security Exception entry (§8 `search_tokens` cutover + §13 startup key guard, linking `UPGRADE_NOTES.md`) at the end of `BACKWARD_COMPATIBILITY.md` (with maintainer waiver line pending human sign-off on PR 2), staying strictly within `packages/create-app/src/lib/compatibility-context-budget.test.ts` byte caps.
   - Update `packages/search/AGENTS.md`, `packages/search/src/modules/search/README.md`, `packages/shared/AGENTS.md`, and `apps/docs/docs/framework/database/hybrid-search.mdx` / `query-index.mdx`.
8. **Step 2.8 — Update existing tests & add full integration/parity/security coverage:**
   - Update ALL existing raw-SQL / ORM / mock `search_tokens` & preflight tests:
     - **Playwright specs (+ template mirrors via `yarn template:sync:fix`):** `TC-SEARCH-014.spec.ts`, `TC-QIDX-4731-token-presence.spec.ts`, `TC-QIDX-5723-tenant-global-catalogue.spec.ts`, `TC-PHONE-HUB-007-calls-list-search-tokens.spec.ts`, `TC-SALES-10676-converted-order-search.spec.ts` (lines `96, 268` raw SQL + `order_number` literal bypass), `TC-ECOM-016-storefront-search-suggest.spec.ts` (lines `80-83` raw SQL), `apps/mercato/src/modules/example/__integration__/TC-EXAMPLE-002-query-index-failure.spec.ts` (+ `packages/create-app/template/...` mirror), and `apps/mercato/src/modules/example/__integration__/TC-EXAMPLE-004-encryption.spec.ts` (+ `packages/create-app/template/...` mirror).
     - **PostgreSQL `.pg.test.ts` suites:** `tokenLookup.pg.test.ts`, `availability-probe.pg.test.ts`, `search-tokens-uncorrelated.pg.test.ts`, `token-strategy-partial-match.pg.test.ts`, `tenant-global-pipeline.pg.test.ts`, `stale-orphan-tokens.pg.test.ts`, `negated-text.pg.test.ts`, `reindex-key-unavailable.pg.test.ts`.
     - **Unit & preflight suites:** `packages/core/src/modules/query_index/__tests__/search-tokens-*.test.ts` (especially `search-tokens-record-unchanged-skip.test.ts`, `search-tokens-unchanged-skip.test.ts`), `search-field-blocklist.test.ts`, `stale-orphan-tokens.test.ts`, `search-plaintext-narrowing.test.ts`, `reindexer-entity-guard.test.ts`, `packages/search/src/__tests__/{token-strategy-query-hashes,index-doc-filter}.test.ts`, `packages/shared/src/lib/search/__tests__/tokenLookup.test.ts`, `packages/shared/src/lib/query/__tests__/engine.test.ts`, `channels.route.test.ts`, `packages/starter/src/__tests__/encryption-preflight{,.pg}.test.mjs` (line `97`), and `packages/cli/src/lib/__tests__/init-encryption-preflight.test.ts` (lines `95-98`).
   - Add new self-contained PostgreSQL & Playwright integration tests (see Testing Strategy below).
9. **Step 2.9 — Full validation gate (exact `.ai/agentic.config.json` order + repo guards):**
   - Run `yarn build:packages` → `yarn generate` → `yarn build:packages` → `yarn i18n:check-sync` → `yarn i18n:check-values --baseline` → `yarn i18n:check-usage` → `yarn i18n:check-hardcoded` → `yarn deprecations:check` → `yarn agents:check-budget` → `yarn typecheck` → `yarn test` → `yarn build:app` (verifying `NEXT_PHASE` guard passes without runtime keys), plus `compatibility-context-budget.test.ts`, `template-env-parity.test.ts`, and targeted Playwright + `.pg.test.ts` suites.

#### Phase 2 File Manifest

| File | Action | Purpose |
|---|---|---|
| `packages/shared/src/lib/search/{dictionary,storageMode}.ts` | Create | `smallint`/`integer` dict cache/upsert + storage-mode detection & swap retry |
| `packages/shared/src/lib/search/{tokenize,config,tokenLookup,availability}.ts` | Modify | `NON_DECOMPOSING_FOLDS` `ə`/`Ə`, Phase 2 env vars & deprecations, compact v2 reads + dual-read + superadmin `tenantId === undefined` |
| `packages/shared/src/lib/query/{engine,not-ilike}.ts` | Modify | Async pre-resolution, compact v2 `int8`/`integer`/`smallint`, type-aware `st.entity_id` vs `st.entity_id::text`, dual-read, `search_text` fallback |
| `packages/shared/src/lib/entities/system-entities.ts` | Modify | Exclude `query_index` log/job/dict/state entity types from reindex |
| `packages/shared/src/lib/encryption/{kms,kms-driver,tenantDataEncryptionService}.ts` | Modify | Invoke `notifyDekInvalidated(tenantId)` from all 4 `invalidateDek` paths (`HashicorpVaultKmsService`, `FallbackKmsService`, `SelectedKmsDriverService`, `TenantDataEncryptionService`) |
| `packages/shared/package.json` | Modify | Explicit exports for `./lib/search/dictionary`, `./lib/search/storageMode` |
| `turbo.json`, `packages/core/src/bootstrap.ts`, `packages/cli/src/lib/init-encryption-preflight.ts`, `packages/starter/src/{encryption-preflight,env-setup}.mjs` (+ 2 mirrored preflight scripts) | Modify | Add `OM_SEARCH_*` to `turbo.json` `passThroughEnv`; update `env-setup.mjs`; startup fail-fast `assertSearchTokenKeyConfigured` (`NEXT_PHASE` guarded, `describeKmsMode` check) + skip `search_tokens*` in BOTH `DISTINCT tenant_id` and ciphertext cursor scans |
| `packages/core/src/modules/query_index/data/entities.ts` | Modify | Plain exported `class SearchToken` (no `@Entity`) + `@Entity()` `SearchTokenEntityType`, `SearchTokenField`, `SearchTokenBackfillState` |
| `packages/core/src/modules/query_index/migrations/Migration20261208000000_query_index_compact_search_tokens.ts` + `.snapshot-open-mercato.json` | Create / Modify | Idempotent fresh-instant (with `LOCK TABLE`) / existing-shadow migration + snapshot (leave inert `.snapshot-openmercato.json` untouched) |
| `packages/core/src/modules/query_index/lib/{search-tokens,document,indexer,batch,stale,reindexer,engine,search-scope}.ts` | Modify | Full policy, batched `custom_field_defs` in `batch.ts`, compact writers/readers, `!rows.length` delete branch, `key_version` tally select, live dual-write with advisory lock, `UUID_RE` + qualified table orphan sweep, `isReservedSystemEntityType` reindexer guard, type-aware `entity_id::text` |
| `packages/core/src/modules/query_index/lib/search-tokens-backfill.ts` | Create | Resumable shadow backfill with advisory-lock live-write guard & bounded catch-up sweep, `DROP INDEX CONCURRENTLY IF EXISTS` + concurrent index builder, atomic swap (`ALTER TABLE ... RENAME CONSTRAINT` for PK + 4 non-PK legacy index renames), drop legacy, status, bounded keyset rekey |
| `packages/core/src/modules/query_index/{cli,events,database,data-exit}.ts` | Modify | 6 CLI commands (`databaseAccess`), 2 singular system events, RLS `storageTables` (3 non-ORM tables only), `data_exit` exclusions |
| `packages/search/src/{di,strategies/token.strategy,lib/index-doc-filter}.ts` | Modify | Inject `encryptionService`/`kmsService` in `di.ts:185-193`; 3-arm `UNION ALL` (tenant + `tokenParentSource` incl. superadmin `requestedEntityTypes === undefined` + global catalogue), `word_slot` rotation scoring, dict join, `purge` dual-delete |
| `packages/core/src/modules/customers/api/{utils,people/route,companies/route,deals/route,deals/aggregate/route}.ts` & `search.ts` | Modify | Drop `search_text` (`utils.ts`) & redundant profile parent fields (`people/route.ts`, `companies/route.ts`); keep enum field names across `people`, `companies`, `deals` for encrypted-enum support; clean icon/color from `buildSource` |
| `packages/core/src/modules/sales/api/utils.ts`, 8 config routes (`adjustment-kinds`, `channels`, `delivery-windows`, `payment-methods`, `price-kinds`, `shipping-methods`, `tags`, `tax-rates`), & `lib/makeStatusDictionaryRoute.ts` | Modify | Deprecate `buildAggregateSearchFilter`, migrate all 9 call sites (12 HTTP routes) to explicit field `$or` `$ilike` filters |
| `packages/core/src/modules/{auth/api/users/route,customer_accounts/api/admin/users,messages/lib/searchLookup,inbox_ops/api/proposals/route,entities/cli,entities/i18n/*.json,staff/search,resources/search}.ts` & `packages/checkout/src/modules/checkout/api/transactions/route.ts` | Modify | Thread key deps, retain `query_index reindex --force` + add `search-tokens:status` reminder (sync i18n), remove icon/color from `buildSource` |
| `packages/shared/src/lib/db/tableInventory.generated.ts` & `packages/enterprise/src/modules/data_exit/lib/secretsDenylist.ts` | Modify | RLS table inventory (regenerated after `yarn build:packages`) + `DENIED_TABLES` guard |
| `packages/core/src/__tests__/hot-path-indexes.test.ts`, `packages/core/src/modules/query_index/__tests__/*`, `apps/mercato/src/modules/example/__integration__/TC-EXAMPLE-{002,004}*.spec.ts` (+ template mirrors), `TC-ECOM-016`, `TC-SALES-10676`, & preflight tests | Modify | Assert compact covering/narrow/presence indexes; update raw-SQL/ORM/mock unit, PG, Playwright (+ template mirrors), and preflight tests |
| `BACKWARD_COMPATIBILITY.md`, `UPGRADE_NOTES.md`, `apps/mercato/.env.example`, `packages/create-app/template/.env.example`, `packages/{search,shared}/AGENTS.md`, `packages/search/src/modules/search/README.md`, `apps/docs/docs/framework/database/{hybrid-search,query-index}.mdx` | Modify | Concise compatibility record (within byte budget), upgrade guide, Phase 2 env vars (edited in both `.env.example` files directly + `template-env-parity.test.ts`), docs |

---

## Integration Test Coverage & Testing Strategy

All integration tests MUST be self-contained (create required fixtures via API/helpers, clean up in `finally`, never depend on seeded/demo data; see `.ai/qa/AGENTS.md`):

### Unit & Cryptographic Security Tests (`yarn test`)
1. **64-bit collision check (`tokenKey.test.ts`):** hash ≥ 250k synthetic vocabulary tokens under `HMAC-SHA256 → int8` (matching benchmark vocabulary scale) and assert **0 collisions**; verify signed `int8` range (`[-2^63, 2^63-1]`) and lossless decimal string serialization (no JS `number` truncation).
2. **Per-tenant & cross-installation isolation (`tokenKey.test.ts`):** identical token under tenant A vs tenant B vs `null` tenant vs different installation keys produces distinct `int8` hashes; identical `(tenant, key, token)` is deterministic; never reuses raw DEK directly as HMAC key.
3. **Offline dictionary decode security regression (`tokenKey.test.ts`):** generate 1,000 keyed `HMAC-SHA256 → int8` hashes from common 3–4-char strings and PII words; assert an attacker hashing all 3–4-char strings + vocabulary without the tenant key decodes **~0%** (expect 0 matches; vs 99.4% under legacy unkeyed `hashToken`).
4. **Missing-key fail-fast & KMS outage fail-closed (`tokenKey.test.ts`):** startup assertion throws `SearchTokenKeyConfigurationError` when no key source exists (never silent unkeyed fallback); cached key survives transient KMS blip; cold cache miss under KMS outage throws `EncryptionUnavailableError` (503).
5. **Key rotation dual-read & `key_version` (`tokenKey.test.ts`):** verifies `key_version` in `1..32767`; verifies single-word and multi-word dual-read finds rows indexed under old key, new key, or mixed keys without false positives on partial-word overlap; after retiring old key, only new-key rows match.
6. **Tokenization policy & `NON_DECOMPOSING_FOLDS` (`fieldPolicy.test.ts`, `tokenize.test.ts`, `search-tokens.test.ts` *(new)*):** verifies exact-match `enumFields` does not block `resource_*` or `status_notes`; `longTextFields` + `cf:*` `multiline` emit whole words only (`OM_SEARCH_LONG_TEXT_PARTIALS=false`) and restore prefixes when `true`; runtime `encryption_maps` (with real `TenantDataEncryptionService` covering feature-toggle and runtime-health states separately, plus thrown-error fail-closed) and `cf:*` `config_json.encrypted` auto-preserve tokens; `ə`/`Ə` folds to `e`/`E` in both `tokenize.ts` and `tokenContainment.ts`; `search_text`, icons/colors, parent copies, and indexer logs/jobs produce 0 rows; non-UUID `recordId` is skipped safely without error.
7. **Deprecated env/function bridges & dual-module `globalThis` isolation (`config.test.ts`, `tokenize.test.ts`, `tokenKey.test.ts`):** `OM_SEARCH_STORE_RAW_TOKENS=true` logs warning and never writes raw tokens on `compact_v2`; `OM_SEARCH_HASH_ALGO=md5` warns and uses `HMAC-SHA256 → int8` on `compact_v2`; `hashToken()` stays callable as `@deprecated`; `jest.isolateModules` verifies `globalThis` registries/caches (`_searchModuleConfigs`, key cache, dictionary cache, presence cache, `onDekInvalidated` hook) stay shared across duplicate module instances (`.ai/lessons/global-registries-in-publishable-packages-must-use.md`).
8. **Repo guards:** `hot-path-indexes.test.ts`, `global-search-acl.test.ts`, `encryption-key-getter-callers.test.ts`, `secrets-and-scope-guard.test.ts`, `data-exit-declarations.test.ts`, `template-env-parity.test.ts`, `compatibility-context-budget.test.ts`, `module-decoupling.test.ts`, `yarn deprecations:check`, `yarn agents:check-budget`, `yarn i18n:check-hardcoded`.

### PostgreSQL & Playwright Integration Coverage

| Test Suite | Affected Paths Covered | Assertions |
|---|---|---|
| `packages/shared/src/lib/search/__tests__/tokenLookup.pg.test.ts` *(updated)* | `findEntityIdsBySearchTokens`, `findEntityIdsBySearchTokensAcrossSources` | Compact `int8`/`uuid`/`integer`/`smallint` lookup; single-SQL `UNION ALL` cross-source phrase (`"Discuss pricing"`); `EXPLAIN` verifies covering index-only scan on `(tenant_id, token_hash, ...)` with `tenant_id =`; non-prefix-pruning query tokenization on `longTextFields` (`"anna annabelle"`); single-word & multi-word dual-read rotation with old + new keys + anti-false-positive case; superadmin `tenantId === undefined` cross-tenant + `NULL`-tenant lookup; all 5 `organizationId`/`organizationIds` states (`[]` returns empty, `null`/`undefined` omits org filter); strict cross-tenant & cross-org denial. |
| `packages/shared/src/lib/search/__tests__/availability-probe.pg.test.ts` *(updated)* | `createSearchTokenAvailability` | Compact `search_tokens_presence_idx (entity_type smallint, tenant_id, organization_id)` hit & miss via `pg_stat_user_indexes.idx_scan > 0`; unknown entity type returns `false` with 0 table probes. |
| `packages/core/src/modules/query_index/__tests__/search-tokens-shadow-cutover.pg.test.ts` *(new)* | Shadow migration, live dual-write, resumable backfill + advisory-lock live-write guard, tiny-batch multi-page catch-up & rekey, concurrent index build, atomic swap, drop-legacy | Seeds populated legacy v1 `search_tokens` → runs shadow migration (`phase = 'dual_write'`) → verifies live search works on legacy while concurrent CRUD mutations dual-write to `search_tokens_v2` → pauses backfill after candidate enumeration and commits a concurrent edit, hard delete, and rewrite yielding zero tokens in separate cases, then verifies fresh tokens or an empty shadow as appropriate → interrupts backfill mid-partition and resumes cleanly via `search_token_backfill_state` → runs tiny-batch multi-page catch-up sweep (`batchSize = 2`) → drops invalid stub via `DROP INDEX CONCURRENTLY IF EXISTS`, builds & validates all 3 indexes (`CREATE INDEX CONCURRENTLY`, `indisvalid = true`) → runs atomic swap (verifying PK constraint + 4 non-PK legacy indexes renamed) → verifies live process auto-flips from cached `legacy_v1_with_shadow` to `compact_v2` without restart → drops `search_tokens_legacy` → runs tenant key rotation (`query_index reindex --force` + tiny-batch multi-page `search-tokens:rekey`) and verifies `key_version` convergence to 100% new version. |
| `packages/core/src/modules/query_index/__tests__/search-plaintext-bypass.pg.test.ts` *(new)* | `HybridQueryEngine` & `BasicQueryEngine` plaintext `enumFields` & `literalSearchFields` bypasses + encrypted fallback + `not-ilike` | Exercises both engines with `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS=false`: plaintext `status`/`pipeline_stage`/`order_number` (`1207`, `ZK 1/2026`) bypass tokens via SQL `ILIKE` (and succeed even if KMS is unavailable); verifies type-aware `ei.entity_id` (`text`) and `custom_field_values.record_id` (`text`) never throw `42883`; verifies non-prefix-pruning long-text query (`"anna annabelle"`); verifies `meta.ciphertextSearchWarnings` survives result replacement; once a runtime `encryption_maps` row (with or without `hashField`) or `custom_field_defs.config_json.encrypted=true` is added for the same column, both engines automatically switch back to `search_tokens` (0 ciphertext `ILIKE`). |
| `packages/core/src/modules/query_index/__integration__/TC-QIDX-11831-compact-search-parity.spec.ts` *(new Playwright)* | `GET /api/customers/{people,companies,deals}`, `GET /api/sales/{orders,quotes,invoices,credit-memos,channels}`, `GET /api/auth/users` (including superadmin cross-tenant), `GET /api/customer_accounts/admin/users`, `GET /api/messages`, `GET /api/search/search/global` | Self-contained encrypted fixtures polling authoritative `search_tokens` persistence for each source entity type separately (returning diagnostic strings, per `.ai/lessons/integration-routing-tests-must-establish-the-route-they-claim-to-cover.md`) before asserting: (1) cross-source person + profile + `cf:` phrase search (`"Discuss pricing"` class); (2) long-text whole-word hit vs partial-prefix non-hit; (3) document-number trailing-digit & separator search (`ORDER-20261207` → `1207`); (4) `ə`/`Ə` diacritic folding; (5) sales config `?search=` after dropping `search_text` from `search_tokens`; (6) strict cross-organization & cross-tenant isolation plus superadmin cross-tenant user search; (7) direct DB check confirming `search_tokens` holds `int8` keyed hashes (different across two tenants for the same word), `integer` `field > 0` and `smallint` `entity_type`/`key_version > 0`, and zero `search_text`/icon/enum plaintext rows. |
| Existing Playwright specs *(updated & verified)* | `TC-SEARCH-006`, `TC-SEARCH-014`, `TC-QIDX-4731-token-presence`, `TC-QIDX-5723-tenant-global-catalogue`, `TC-PHONE-HUB-007-calls-list-search-tokens`, `TC-SALES-10676-converted-order-search`, `TC-ECOM-016-storefront-search-suggest`, `TC-EXAMPLE-002-query-index-failure` (+ template mirror), `TC-EXAMPLE-004-encryption` (+ template mirror), `TC-CRM-8883-query-isolation`, `TC-API-MSG-001`, `TC-INBOX-010` | Pass cleanly on compact v2 schema; `TC-SEARCH-014` verifies Cmd+K returns 1 navigable profile row for `customer_entities.display_name` with zero parent-copy tokens in `search_tokens`; `TC-QIDX-5723` verifies tenant-global catalogues (`tenant_id IS NULL`) remain searchable alongside tenant entities under per-tenant + instance HKDF keys; `TC-EXAMPLE-002`/`004` template mirrors synced via `yarn template:sync:fix`. |

- **Superadmin cross-tenant search parity:** Set the tenant page size to two, place matching users beyond the first tenant page and in the null-tenant scope, and verify complete counts, stable paginated ordering and tenant-scoped caller isolation.

### Benchmark Verification Gate (Post-PR 2 Pre-Release)
- Measure on the synthetic 100k-entity benchmark dataset: total `search_tokens` size (~6.7 GB target), synthetic parity suite against baseline (minus decided policy changes: plaintext enums, long-text partials, profile duplicates; verifying 179/179 cross-source `"Discuss pricing"` matches recovered), cold/warm latency on synthetic benchmark queries (1-word name, 2-word name, 3 words, 10 hot words), write WAL per record, and full shadow backfill wall time + live search availability (target 100% HTTP 200).

---

## Risks & Impact Review

### Data Integrity Failures
- **Interrupted shadow backfill or crash mid-batch:** `search_token_backfill_state` stores keyset cursors per partition, and each batch deletes any prior stale `search_tokens_v2` rows for that batch's `entity_id`s before inserting — making `--resume` strictly idempotent with zero duplicate or missing rows.
- **Concurrent edits and deletes during shadow backfill:** All shadow writes and deletes share the per-record transaction-scoped advisory lock during `legacy_v1_with_shadow`. Backfill acquires that lock before re-reading authoritative inputs at READ COMMITTED, then replaces or clears the shadow rows. A mutation that commits before the lock is acquired is visible to the fresh read. A live index mutation acquiring the lock later applies its update after the backfill. The final keyset catch-up uses the same sequence. Index builds remain concurrent.
- **Interrupted index build leaving invalid Postgres index stub:** `search-tokens:build-indexes` drops invalid stubs (`indisvalid = false`) non-blockingly via `DROP INDEX CONCURRENTLY IF EXISTS` before creating indexes, and `search-tokens:swap` refuses to execute unless `pg_index.indisvalid = true` for all 3 indexes on `search_tokens_v2`.
- **Non-UUID `entity_id` rows:** Validated with `UUID_RE` before any compact `search_tokens` write/read (including `stale.ts` `excludeRecordIds`) so `bigint`/`text`-PK system tables (`rule_execution_logs`, `workflow_events`, `notification_types`) never cause PostgreSQL `22P02` aborts.

### Cascading Failures & Side Effects
- **Consumers querying `field = 'search_text'` after dropping `search_text` tokens:** Handled by a query-engine compatibility bridge (omitting `field` filter when `field === 'search_text'`), keeping `entity_indexes.doc.search_text` deprecated until `0.13.0` for non-token fallback, and updating `sales`'s 9 `buildAggregateSearchFilter` routes directly.
- **Global Cmd+K search for `customer_entities.display_name` after dropping profile parent copies:** Handled by declarative `SearchEntityConfig.tokenParentSource` 3-arm `UNION ALL` in `TokenSearchStrategy` (with `word_slot` scoring and `tenant_id IS NULL` global catalogue arm), preserving `TC-SEARCH-006`, `TC-SEARCH-014`, and `TC-QIDX-5723` without coupling `packages/search` to `customers`.
- **KMS / Vault unavailability during cold cache miss:** Fails closed with `EncryptionUnavailableError` (503 on authenticated routes, generic 500 on public auth routes) rather than writing unkeyed hashes or returning ciphertext; 15-minute derived-key cache insulates hot tenants from brief KMS blips, and pure plaintext-bypass queries skip key resolution.
- **Multi-replica schema flip on `search-tokens:swap`:** Replicas caching `legacy_v1_with_shadow` converge within the 5 s TTL and auto-invalidate storage-mode, dictionary, and presence caches + retry once on PG type/column mismatch (`42883`/`42703`/`22P02`) with zero cross-process event-bus coupling.
- **Enterprise `database_usage` module attribution:** Converting `SearchToken` to a plain TS class removes `search_tokens` from MikroORM metadata (`packages/enterprise/src/modules/database_usage/lib/inventory.ts:190-235`), moving its ~6.7 GB from `query_index`-attributed module storage to unattributed database storage (non-crashing; teaching `database_usage` to read `storageTables` is an independent follow-up).

### Tenant & Data Isolation Risks
- **Per-tenant & 2-domain cryptographic boundary (`#11995`):** Every tenant's search-token HMAC keys are derived via HKDF with `salt = 'tenant:<tenantId>'` from that tenant's distinct KMS DEK, and further separated into two HKDF domains (`info = 'om-search-token-v1'` for plaintext fields vs `info = 'om-search-token-encrypted-v1'` for encrypted base and custom PII fields when `TENANT_DATA_ENCRYPTION` is enabled). Two tenants storing identical plaintext — or a plaintext column and an encrypted PII column within the same tenant — produce unrelated `int8` hashes; compact/shadow writers fail closed before `DELETE`/`INSERT` if `TENANT_DATA_ENCRYPTION` is enabled and `encryptedFields` is `null`/`undefined`.
- **SQL tenant/org isolation:** Every reader query filters `tenant_id = $tenantId` (or `tenant_id IS NULL` exclusively for declared tenant-global catalogues, or explicit bounded per-tenant keys for superadmin `tenantId === undefined`) and strict 5-state `organization_id` scope (`organizationIds: []` short-circuits to empty); `customers` `UNION ALL` pins `tenant_id` and `organization_id` on BOTH the `search_tokens` arm and the joined profile table.
- **Shared global resources (`search_token_entity_types`, `search_token_fields`):** Store schema/field identifiers only (never record values), denied from `data_exit`, never exposed via API. Enterprise RLS `tableInventory.generated.ts` classifies `search_tokens`, `search_tokens_v2`, `search_tokens_legacy`, and `search_token_backfill_state` as `'mixed'` (`tenant_id uuid nullable`) and `search_token_entity_types` / `search_token_fields` as `'global'`.
- **Noisy-neighbor protection:** `maxFieldChars` (20k), `maxTokensPerField` (5k), `maxTokensPerRecord` (20k), `maxQueryTerms` (10), `OM_SEARCH_MAX_CROSS_TENANT_SCOPES` (500), and whole-word long-text limits bound per-record write fan-out and query postings.

### Migration & Deployment Risks
- **Zero-downtime deployment & `#11815` preflight timeout:** `yarn db:migrate` never copies or drops populated `search_tokens` rows (< 1 s DDL). Backfill runs asynchronously outside `db:migrate` while live search remains on legacy `search_tokens`, and `encryption-preflight.mjs` skips `search_tokens*` in BOTH its `DISTINCT tenant_id` scan and its text-column ciphertext cursor scan so restarts during backfill never seq-scan `search_tokens` or unindexed `search_tokens_v2`.
- **Mixed-binary rolling deploy:** Deploying PR 2 containers before running `search-tokens:backfill` / `search-tokens:swap` is safe because all readers/writers operate in `legacy_v1_with_shadow` mode until swap.
- **Lock contention during `search-tokens:swap`:** `ACCESS EXCLUSIVE` lock is held only for metadata `ALTER TABLE RENAME` + `ALTER INDEX RENAME` (< 50 ms) with explicit `SET LOCAL lock_timeout = '5000ms'` and retry loop so a long-running query never causes a cascading lock queue outage.
- **Breaking contract protection:** PR 1 is 100% additive; PR 2 ships `@deprecated` bridges (`earliest-removal=0.13.0`), `UPGRADE_NOTES.md`, and the documented `BACKWARD_COMPATIBILITY.md` §8/§13 Emergency Security Exception for explicit maintainer sign-off.

### Operational Risks
- **Monitoring & detection:** `search-tokens:status` exposes storage mode, backfill cursor progress, dictionary utilization (`entity_types`: `count / 32767`; `fields`: `count / 2,147,483,647`), `key_version` skew and `keyVersionCollisionWithOldKey`, and legacy table presence. Structured logs (`createLogger`) and `reportError` surface KMS unavailability (`query_index.search_token_key_unavailable`), dictionary capacity warnings (`entity_type` ≥ 25,000; `field` ≥ 1,500,000,000), and deprecated env usage.
- **Blast radius:** Misconfigured key blocks preflight/init cleanly (`SearchTokenKeyConfigurationError`, exit 78 on populated databases) and fails Next.js server `bootstrap()` (`/api/healthz` `503 degraded`, skipped during Next.js `phase-production-build`) instead of silently degrading search privacy.
- **Storage growth:** Dictionary tables are bounded by distinct schema/custom-field names (hundreds on typical deployments vs 32,767 `smallint` limit on `search_token_entity_types` and 2,147,483,647 `integer` limit on `search_token_fields`); `search_tokens` shrinks ~90% and grows 5.5× slower per record write.

### Risk Register

#### 1. KMS Unavailability Blocking Cold-Tenant Search Reads
- **Scenario**: Vault or an explicitly selected `OM_KMS_DRIVER` experiences an outage while a tenant's derived search-token HMAC key is not yet in the 15-minute process cache.
- **Severity**: High
- **Affected area**: `TokenSearchStrategy`, `findEntityIdsBySearchTokens`, `HybridQueryEngine`, `BasicQueryEngine`, and `query_index` writers for cold tenants.
- **Mitigation**: Keep derived HKDF keys in a bounded 15-minute `globalThis` cache (`SEARCH_TOKEN_KEY_CACHE_TTL_MS`, aligned with `tenantDataEncryptionService.ts:70`) so hot tenants continue serving; skip key resolution on pure plaintext-bypass queries; fail closed with `EncryptionUnavailableError` (503 on authenticated routes, generic 500 on public auth routes) on cold miss; skip token writes with `reportError` so reindex recovers after KMS restoration; never fall back to unkeyed hashing.
- **Residual risk**: Cold tenants cannot run token-backed search during a KMS outage; accepted under the platform's security-over-availability KMS policy (`2026-11-25-tenant-encryption-kms-unavailable-policy.md`).

#### 2. Plaintext `ILIKE` Bypass Hitting a Tenant-Encrypted Column
- **Scenario**: A tenant adds a custom `encryption_maps` row (with or without `hashField`) or sets `custom_field_defs.config_json.encrypted = true` on an `enumFields` or `literalSearchFields` column (e.g., `source`, `order_number`, `cf:category`), and a query engine mistakenly runs SQL `ILIKE` against ciphertext, silently returning 0 rows.
- **Severity**: High
- **Affected area**: `HybridQueryEngine`, `BasicQueryEngine`, and `query_index/lib/search-tokens.ts`.
- **Mitigation**: Both engines and token writers consult runtime `encryption_maps` (`getEncryptedFieldNames(..., { ignoreRuntimeHealth: true })` wrapped in `try/catch`, regardless of `hashField`, plus parent `customer_entity` map for CRM profiles) and `custom_field_defs.config_json.encrypted` (added to `BasicQueryEngine` in PR 1 and batched in `batch.ts` in PR 2). On lookup failure (thrown error or `null`), both paths fail closed (retain tokens, disable bypass). Verified by `search-plaintext-bypass.pg.test.ts`.
- **Residual risk**: Stale `policyMemo` / `resolveEncryptedLikeFieldSet` TTL (5–60 s) right after a live `encryption_maps` edit; matches existing framework behavior and clears automatically on TTL expiry or `forgetEncryptionPolicyMemo`.

#### 3. Lock Queue Amplification During `search-tokens:swap`
- **Scenario**: `ALTER TABLE search_tokens RENAME` waits for `ACCESS EXCLUSIVE` behind a long-running query, queuing incoming reads and writes behind the lock wait.
- **Severity**: High
- **Affected area**: All live search queries and `query_index` token writes during the swap instant.
- **Mitigation**: Wrap the swap transaction in `SET LOCAL lock_timeout = '5000ms'` (configurable via `--lock-timeout-ms`) with bounded retries (`--retries 3`) and backoff; never hold the lock while building indexes (which default to `CREATE INDEX CONCURRENTLY`) or dropping `search_tokens_legacy` (dropped outside the swap transaction).
- **Residual risk**: On an extremely busy system with continuous >5 s queries on `search_tokens`, the swap command may need to be retried during a low-traffic window; live traffic remains unaffected on timeout.

#### 4. Stale Storage-Mode Cache Across Multiple App Replicas After Swap
- **Scenario**: Replica A executes `search-tokens:swap`, while Replica B's cached storage mode is still `legacy_v1_with_shadow` and sends a text-hash query against the newly swapped `int8` `search_tokens` table.
- **Severity**: Medium
- **Affected area**: Multi-replica web/worker deployments at the exact moment of cutover.
- **Mitigation**: Cap `legacy_v1_with_shadow` cache TTL to 5 s, and catch PostgreSQL type/column mismatch errors (`42883`, `42703`, `22P02`) inside `storageMode.ts` to invalidate storage-mode, dictionary, and presence caches and transparently retry the operation once in `compact_v2`.
- **Residual risk**: At most one transparently retried query per replica at the instant of swap; negligible latency spike (< 5 ms).

#### 5. 64-Bit Hash Collisions or `key_version` Collision During Rotation
- **Scenario**: (a) Two distinct tokens within the same tenant produce the same signed 64-bit truncated HMAC (`int8`); or (b) an old and new key hash to the same 15-bit `key_version` (`1/32767 ≈ 0.003%`).
- **Severity**: Low
- **Affected area**: Search precision (false candidate) and `search-tokens:rekey` change detection.
- **Mitigation**: (a) Birthday bound is $p \approx n^2 / 2^{65}$ ($10^{-8}$ at 615k distinct tokens, $0.00027\%$ at 10M; 0 collisions measured on the 100k-entity benchmark); plaintext columns additionally apply `tokenContainment` narrowing, and encrypted collisions only surface a benign extra candidate. (b) `search-tokens:rekey --tenant <uuid> --force` (or `--global --force`) rewrites all scoped records regardless of `key_version`, and dual-read matches by `token_hash` (never filtering on `key_version`).
- **Residual risk**: Benign false-positive candidate on an encrypted field at extreme cardinality (>100M distinct tokens within one tenant); accepted as standard 64-bit blind-index math.

#### 6. Dictionary Capacity Exhaustion (`search_token_entity_types` `smallint` / `search_token_fields` `integer`)
- **Scenario**: A multi-tenant deployment registers >32,767 distinct entity types in `search_token_entity_types` (`smallint`), or unbounded dynamic fields in `search_token_fields` (`integer`, 2.14B capacity).
- **Severity**: Low (`search_token_fields` promoted to `integer` at 0 B heap/index overhead; `search_token_entity_types` remains `smallint` for ORM-registered entities)
- **Affected area**: Dictionary ID allocation for newly introduced entity types or field keys.
- **Mitigation**: `search_token_fields.id` and `search_tokens.field` use `integer` (`1..2,147,483,647`, warning at 1,500,000,000); `search_token_entity_types.id` uses `smallint` (`1..32,767`, warning at 25,000). `search-tokens:status` monitors `count`, `max(id)`, and sequence `last_value`, and writers fail closed before wraparound.
- **Residual risk**: Keeping `entity_type` as `smallint` avoids growing tuples from 96 B → 104 B; custom-entity registration quotas should remain bounded if tenant-defined custom entities are indexed into `search_tokens`.

#### 7. Residual Deterministic Frequency & Co-Occurrence Leakage
- **Scenario**: An attacker with database read access inspects `search_tokens` without encryption keys and observes posting-list cardinalities and token co-occurrence within a single tenant.
- **Severity**: Low
- **Affected area**: Confidentiality of encrypted-field frequency distributions against a privileged DB reader.
- **Mitigation**: Per-tenant 2-domain HKDF eliminates offline dictionary reversal (~0% decode vs 99.4% today), cross-tenant correlation, cross-installation correlation, and intra-tenant plaintext-to-encrypted oracle correlation (`#11995`, see Risk #8); dropping plaintext enums and `search_text` further reduces high-frequency statistical markers.
- **Residual risk**: Intra-domain deterministic frequency/co-occurrence leakage is an inherent property of deterministic searchable indexes and is explicitly accepted as documented in Decision 5.

#### 8. Intra-Tenant Known/Chosen-Plaintext Oracle Against Encrypted PII (Closed by `#11995`)
- **Scenario**: A database reader with access to plaintext tables — or an attacker able to inject chosen plaintext values into an unencrypted searchable field in the same tenant — attempts to use plaintext-column `search_tokens.token_hash` rows as a known/chosen-plaintext oracle against encrypted PII `token_hash` rows in that tenant without holding the tenant DEK.
- **Severity**: Low (mitigated by `#11995`; previously High before the 2-domain HKDF split)
- **Affected area**: Confidentiality of encrypted base (`encryption_maps`) and custom (`custom_field_defs.config_json.encrypted`) PII columns in tenants that also index plaintext columns into `search_tokens`.
- **Mitigation**: Implemented the **2-domain HKDF split (`#11995`)**: plaintext fields derive HMAC keys with `info = 'om-search-token-v1'` (`SEARCH_TOKEN_HKDF_INFO`) while encrypted base and custom fields derive distinct keys with `info = 'om-search-token-encrypted-v1'` (`SEARCH_TOKEN_ENCRYPTED_HKDF_INFO`) when `TENANT_DATA_ENCRYPTION` is enabled, sharing one 15-bit `key_version = deriveSearchTokenKeyVersion(plaintextKey)` via paired `SearchTokenKeySet` cached as one LRU entry per `(scope, DEK)` (`DEFAULT_KEY_CACHE_MAX_ENTRIES = 1,000` preserved). Under Option (A), `resolveSearchTokenReadKeys` returns both domains per DEK by default (`[plaintext, encrypted]`, 2 keys steady-state / 4 during rotation) with word-slot `CASE` deduplication and an optional `domains` filter (used by `status`/`rekey` 15-bit collision checks). Compact/shadow writers always resolve encrypted base columns when `TENANT_DATA_ENCRYPTION` is enabled (no enum/metadata candidate short-circuit) and fail closed before `DELETE`/`INSERT` if `encryptedFields` is `null` or `undefined`, preventing encrypted PII from ever falling back to the plaintext domain.
- **Residual risk**: Closed for cross-domain plaintext-to-encrypted correlation; intra-domain deterministic frequency/co-occurrence leakage remains covered by Risk #7. Early pre-release staging databases migrated before `#11995` should refresh compact tokens across all tenants and global records in place via `yarn mercato query_index search-tokens:backfill --force` (or rebuild projections and tokens via `yarn mercato query_index reindex --force`), or per scope via `yarn mercato query_index search-tokens:rekey --tenant <uuid> --force` / `yarn mercato query_index search-tokens:rekey --global --force`.

---

## Final Compliance Report — 2026-12-07

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `BACKWARD_COMPATIBILITY.md`
- `packages/search/AGENTS.md`
- `packages/shared/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/core/src/modules/customers/AGENTS.md`
- `packages/core/src/modules/sales/AGENTS.md`
- `packages/cli/AGENTS.md`
- `packages/create-app/AGENTS.md`
- `.ai/specs/AGENTS.md`
- `.ai/docs/pr-workflow.md`
- `.ai/lessons.md` (matching records: `request-path-work-runs-per-call.md`, `write-open-mercato-specifications-in-english.md`, `concurrent-index-migrations-must-recover-from-invalid-build-stubs.md`, `keep-fallible-document-preparation-outside-encryption.md`, `standalone-template-env-examples-must-mirror-security.md`, `new-shared-deep-import-paths-should-get-explicit-export.md`, `global-registries-in-publishable-packages-must-use.md`, `check-pending-compatibility-disclosures-as-a-union.md`, `integration-routing-tests-must-establish-the-route-they-claim-to-cover.md`, `query-diagnostics-must-survive-result-replacement.md`, `shared-security-default-changes-require-a-complete.md`, `resolve-script-entrypoints-through-symlinks.md`)

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | No direct ORM relationships between modules | Compliant | Cross-module links use FK IDs and declarative `SearchEntityConfig.tokenParentSource` only; no cross-module ORM imports. |
| root `AGENTS.md` | Filter by `tenant_id` and `organization_id` | Compliant | Every token lookup, `UNION ALL` join, and global search query enforces strict `tenant_id` and 5-state `organization_id` scoping (`organizationIds: []` fails closed). |
| root `AGENTS.md` | Never edit generated files by hand; run `yarn generate` | Compliant | `search.generated.ts`, `entities.ids.generated.ts`, and `tableInventory.generated.ts` regenerated via scripts/CLI. |
| root `AGENTS.md` | Structured logging (`createLogger`) and `reportError` on recorded catch errors | Compliant | All key-unavailable, probe-failure, and capacity catches log via `createLogger` and invoke `reportError`. |
| root `AGENTS.md` | Design System / UI rules | N/A | Backend/storage/CLI specification; no UI components or pages modified. |
| root `AGENTS.md` | Integration tests self-contained, shipped in same change | Compliant | `TC-QIDX-11831-compact-search-parity.spec.ts` and `.pg.test.ts` suites create & tear down own fixtures in Phase 1/Phase 2 PRs. |
| `BACKWARD_COMPATIBILITY.md` | Audit all 14 contract categories; `@deprecated` + `earliest-removal=X.Y.Z` + ≥1 minor bridge + `UPGRADE_NOTES.md` + Emergency Security Exception | Compliant | All 14 categories audited; `earliest-removal=0.13.0` on all deprecations; §8 `search_tokens` + §13 startup key-guard Emergency Security Exception documented for PR 2 maintainer sign-off. |
| `packages/shared/AGENTS.md` | Zero domain imports in `@open-mercato/shared`; no `any`; explicit `package.json` exports; `globalThis` for shared registries; use `requireWriteDek` / `serviceKeys.ts` (never raw `getDek`) | Compliant | `tokenKey.ts`, `fieldPolicy.ts`, `dictionary.ts`, `storageMode.ts` are domain-free, strictly typed, exported explicitly in `packages/shared/package.json`, use `globalThis`, and route through `serviceKeys.ts` / `resolveReadDeks` / `resolveWriteDek`. |
| `packages/shared/AGENTS.md` | Use `parseBooleanWithDefault`, `parseCommaSeparatedList`, `[internal]` error prefix | Compliant | Env parsing reuses shared helpers; internal errors prefixed with `[internal]`. |
| `packages/core/AGENTS.md` | Migration workflow (include migration + `.snapshot-open-mercato.json`, never run `yarn db:migrate` against local DB unasked); `createModuleEvents` `as const`; singular naming | Compliant | Lightweight migration + `.snapshot-open-mercato.json` updated; events use singular `query_index.search_token.{swapped,rekeyed}` with `as const`; CLI subcommands declare explicit `databaseAccess`. |
| `packages/core/AGENTS.md` → Encryption | Honour runtime `encryption_maps` and `custom_field_defs.config_json.encrypted`; no hand-rolled AES/KMS | Compliant | Reuses `KmsService` and `TenantDataEncryptionService`; standard Node `crypto.hkdfSync` + `createHmac` for blind-index MAC only; fail-closed on missing/unavailable keys (`OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` cannot disable keyed hashing). |
| `packages/search/AGENTS.md` | `fieldPolicy` backward compatibility (`searchable`, `hashOnly`, `excluded`, `shouldIndex`, `filterResults`, `aclFeatures` preserved) | Compliant | New `SearchFieldPolicy` fields are strictly additive; policy-only entries set `enabled: false` + `aclFeatures` (passing `global-search-acl.test.ts` with zero Cmd+K/Meilisearch/Vector leakage); `shouldIndex` and `filterResults` gates preserved. |
| `packages/cli/AGENTS.md` | Keep `.snapshot-open-mercato.json` in sync; preserve existing CLI commands; keep standalone/monorepo parity | Compliant | Snapshot synced; 6 new `search-tokens:*` commands are additive; `encryption-preflight.mjs` kept byte-identical across all 3 copies. |
| `packages/create-app/AGENTS.md` | Mirror `.env.example` changes into `packages/create-app/template/.env.example` & `src/**` mirrors via `yarn template:sync:fix` | Compliant | Both `.env.example` files edited directly in Phase 1 (live PR 1 vars only) and Phase 2 and verified by `template-env-parity.test.ts`; mirrored `apps/mercato/src/modules/example/**` test updates synced via `yarn template:sync:fix`; `BACKWARD_COMPATIBILITY.md` kept within `compatibility-context-budget.test.ts`. |
| `.ai/lessons/request-path-work-runs-per-call.md` | Reuse `ctx.auth` & request container; zero per-call `em.fork()` / `information_schema` / `pbkdf2Sync` on request paths | Compliant | Documented in Architecture §5 with exact statement counts; HKDF keys & dict IDs cached on `globalThis`. |
| `.ai/lessons/write-open-mercato-specifications-in-english.md` | Write spec and review reports in English | Compliant | Entire specification and reports written in English. |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API & CLI contracts | Pass | Compact 8-column `search_tokens` (plain TS class, logical `smallint` `entity_type` and `integer` `field` dictionary IDs), dictionary tables, and `search_token_backfill_state` match every SQL query, TypeScript signature, and CLI command. |
| API contracts match UI/UX section | Pass | No HTTP response shape or UI screen changes; deferred UI enum filters clearly separated. |
| Risks cover all write & cutover operations | Pass | Covers backfill crash/resume, concurrent dual-write lost-update guard, concurrent index build & stubs, swap lock timeout & all 5 legacy index renames, multi-replica cache flip, KMS outage, plaintext bypass on encrypted fields, collisions, dictionary capacity, and residual frequency leakage. |
| Commands/events defined for state changes | Pass | Domain writes retain existing undoable commands; cutover CLI commands are idempotent/resumable with explicit `databaseAccess` and emit singular `query_index.search_token.{swapped,rekeyed}`. |
| Cache strategy covers all hot read paths | Pass | Derived HMAC keys, dictionary IDs, storage mode, `SearchFieldPolicy`, presence probe, and encryption policy caches all declare scope, TTL, miss behavior, and invalidation. |
| Two-PR delivery aligns with single-reindex invariant | Pass | PR 1 makes zero DB schema changes, advertises only live PR 1 env vars, and requires zero reindex; PR 2 lands all reindex-requiring policy, schema, and keyed-hash changes together in one release boundary. |

### Non-Compliant Items

None.

### Verdict

- **Fully compliant**: Approved — ready for implementation (Phase 1 PR 1 followed by stacked Phase 2 PR 2 within the same release boundary).

---

## Changelog

### 2026-12-15

- Updated the inventory generator, validation and snapshot paths after the move to shared infrastructure in #12650.

### 2-Domain HKDF Split (#11995) — 2026-12-08

- Documented and finalized the implemented **2-domain HKDF split (`#11995`)**, closing the former pre-release `#12a` intra-tenant known/chosen-plaintext oracle caveat across Concerns, Decision D5, Architecture Section 2, Caching Strategy, API/CLI Contracts, and Risks:
  - Plaintext fields use `info = 'om-search-token-v1'` (`SEARCH_TOKEN_HKDF_INFO`), while encrypted base and custom fields use `info = 'om-search-token-encrypted-v1'` (`SEARCH_TOKEN_ENCRYPTED_HKDF_INFO`) when `TENANT_DATA_ENCRYPTION` is enabled.
  - Paired `SearchTokenKeySet` derivation/resolution (`deriveSearchTokenKeySet`, `resolveSearchTokenWriteKeySet`, `resolveSearchTokenReadKeySets`) shares one 15-bit `key_version = deriveSearchTokenKeyVersion(plaintextKey)` across both domains and stores one paired LRU entry per `(scope, DEK)` so `DEFAULT_KEY_CACHE_MAX_ENTRIES = 1,000` is preserved.
  - Option (A) dual-domain reads: `resolveSearchTokenReadKeys` returns both domains per DEK by default (`[plaintext, encrypted]`, 2 keys steady-state / 4 during rotation) with word-slot `CASE` deduplication for multi-word queries and an optional `domains` filter (used by `search-tokens:status` and `search-tokens:rekey` 15-bit `key_version` collision checks to avoid false positives).
  - Compact/shadow writes fail closed before `DELETE`/`INSERT` when `TENANT_DATA_ENCRYPTION` is enabled and `encryptedFields` is `null`/`undefined` (with base encrypted-column resolution never short-circuited and `custom_field_defs.config_json.encrypted` gated on `isTenantDataEncryptionEnabled()`), ensuring encrypted PII is never hashed under the plaintext domain.

### Independent review — 2026-12-08

- Preserve cross-tenant search results by paging all authorized scopes. Serialize shadow backfill source reads with live token writes and deletes, and verify empty-token and hard-delete cases.

### Pre-Implementation Audit & Specification Review — 2026-12-08
- **Audit (`om-pre-implement-spec`) & Review (`om-auto-review-pr`, Iterations 1–3):** Resolved all 12 Iteration 1 findings (5 Blockers/Critical, 4 Majors/Important, 3 Medium/Minor) and all 6 Iteration 2 findings (1 Blocker, 3 Majors, 2 Minors) from full codebase verification against `origin/main` (`e650abe817`):
  - **KMS / Encryption / Preflight:** Made `null`-tenant (`system:query_index:search_token`) key resolution mode-aware (`describeKmsMode` / `isVaultAddressConfigured`) so Vault/`driver:*` fails closed on both throws and `null` returns (no env fallthrough) and avoids `DerivedKmsService` shadowing `LOOKUP_HASH_PEPPER`; added OpenBao setup provisioning note; replaced `createDerivedKeyKmsService()` (10k-entry throwing closure `Map`) with exported bounded `deriveTenantDekWithSecret()` in `kms.ts`; added decoupled `globalThis` `registerDekInvalidationListener`/`notifyDekInvalidated` hook across all 4 `invalidateDek` paths (`HashicorpVaultKmsService`, `FallbackKmsService`, `SelectedKmsDriverService`, `TenantDataEncryptionService`); branched `assertSearchTokenKeyConfigured(kms)` cleanly on `describeKmsMode(kms)` (`mode === 'disabled'` requires explicit env key; `mode !== 'disabled'` requires `mode !== 'none' && kms.isConfigured?.() !== false` including `'custom'`, never `NoopKmsService.isHealthy()`); added `OM_SEARCH_*` to `turbo.json` `passThroughEnv` and `packages/starter/src/env-setup.mjs` (gating `encryptionConfigured` on `TENANT_DATA_ENCRYPTION` explicitly disabled so fresh installs keep auto-generating `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`); gated `encryption-preflight.mjs`'s key check on `applicationRows > 0` (preserving fresh-install `fillFreshInstallEncryptionKey` ordering) and skipped `search_tokens*` from BOTH `DISTINCT tenant_id` and text-column ciphertext cursor scans; updated `init-encryption-preflight.ts` short-circuit & preflight test plans.
  - **Codebase Accuracy & Wiring:** Corrected `resolveSearchTokenIndexGates` path (`packages/core/src/modules/query_index/lib/search-entity-policy.ts:67-70`), `TenantDataEncryptionService.getEncryptedFieldNames` throw-on-error contract (`try/catch` fail-closed), `module-entities.ts` vs MikroORM v7.1.14 `MetadataDiscovery` mechanics (plus Enterprise `database_usage` attribution note), compatible `SearchTokenDatabase` widening in `tokenLookup.ts`, and `.env.example` manual parity (`template-env-parity.test.ts` vs `yarn template:sync:fix`). Added `packages/search/src/di.ts` `TokenSearchStrategy` DI injection, superadmin `requestedEntityTypes === undefined` `tokenParentSource` arm condition, and `purge()` dual-delete.
  - **Phase 2 Completeness & Concurrency:** Kept `query_index.search_token.swapped` as a standard local/audit system event (removing non-functional `crossProcessBroadcast` / `subscribers/search_tokens_swapped.ts`; multi-replica cutover relies cleanly on `storageMode.ts`'s 5 s TTL + immediate cache invalidation & single retry on `42883`/`42703`/`22P02`); fixed `search_tokens_pkey` swap/rollback to use `ALTER TABLE ... RENAME CONSTRAINT`; added batched `custom_field_defs` lookup in `batch.ts`, `!rows.length` delete branch in `search-tokens.ts:602-606`, qualified `search_tokens_v2.*` anti-join in `stale.ts`, `isReservedSystemEntityType` guard in `reindexer.ts:288`, and non-prefix-pruning `longTextFields` tokenization in `tokenLookup.ts`; specified `DROP INDEX CONCURRENTLY IF EXISTS`, bounded keyset pagination on catch-up/`rekey`, and `pg_advisory_xact_lock` during `legacy_v1_with_shadow` dual-write.
  - **Tests, Docs & Precision:** Added unlisted raw-SQL Playwright specs (`TC-EXAMPLE-002`, `TC-EXAMPLE-004` + template mirrors, `TC-ECOM-016`, `TC-SALES-10676`), unit/preflight/budget tests (`compatibility-context-budget.test.ts`, `search-tokens-*.test.ts`, `encryption-preflight{,.pg}.test.mjs`, etc.), and lesson-mandated tests (`jest.isolateModules`, tiny-batch multi-page sweep, per-source polling); aligned Step 2.9 validation order & RLS `build:packages`-first build order; corrected `sales` (8 config routes + `makeStatusDictionaryRoute.ts` = 9 call sites / 12 HTTP routes), `customers` child profile wording, `23` sites count, `orm.schema.create()`, and `packages/search/src/modules/search/README.md`.

### Review — 2026-12-07
- **Checklist verdict:** Pass (all 5 Critical, 6 High, 8 Medium, and 3 Minor findings from adversarial review resolved)
- **§1 Scope cohesion:** Cohesive (fresh-context review verified compact storage, tokenization policy reduction, and per-tenant keyed hashing form one single-reindex capability across two stacked PRs; no split warranted; 4 tightening edits applied)
- **Critical issues fixed:**
  - Replaced `@Entity({ virtual: true })` (which crashes `@mikro-orm/core@7.1.14` `getPkGetter` and collides with `generate-rls-table-inventory.mjs`) with a plain exported `class SearchToken` (preserving `E.query_index.search_token` via `entity-ids.ts`, silently ignored by MikroORM v7 `MetadataDiscovery`) and scoped `query_index/database.ts` `storageTables` strictly to the 3 non-ORM tables (`search_tokens`, `search_tokens_v2`, `search_tokens_legacy`).
  - Added type-aware `recordIdColumn` comparison (`SELECT st.entity_id::text` for `text` columns like `ei.entity_id` and `custom_field_values.record_id`, `st.entity_id` for `uuid` PKs) to prevent PostgreSQL `42883` (`text = uuid`).
  - Redesigned `TokenSearchStrategy.search()` as a 3-arm `UNION ALL` (tenant direct + tenant `tokenParentSource` + `tenant_id IS NULL` global catalogue with instance key) using `word_slot` `count(distinct word_slot)` scoring so global catalogues work under per-tenant keying and rotation never double-counts matches.
  - Defined the superadmin cross-tenant `scope.tenantId === undefined` lookup contract (`GET /api/auth/users?search=`) with bounded `OM_SEARCH_MAX_CROSS_TENANT_SCOPES` expansion.
  - Required `enabled: false` + valid owning `aclFeatures` on policy-only `search.ts` entries (`phone_calls:phone_call`, `customers:customer_entity`, `customers:customer_interaction`) to prevent Cmd+K/Meilisearch/Vector leakage and satisfy `global-search-acl.test.ts`.
- **High/Medium/Minor issues fixed:**
  - Defaulted `search-tokens:build-indexes` to `CREATE INDEX CONCURRENTLY`, added live-write lost-update guard (`created_at >= batchReadAt` + catch-up sweep) to backfill, removed physical FK constraints on `search_tokens` to avoid `MultiXact` contention, kept `query_index reindex --force` in `entities rotate-encryption-key` (protecting `entity_indexes.doc` ciphertext), kept `entity_indexes.doc.search_text` deprecated until `0.13.0`, guarded `bootstrap.ts` against `NEXT_PHASE === 'phase-production-build'`, enforced `{ secret: true }` against `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext`, included §13 key-less startup fail-fast in the Emergency Security Exception, specified async pre-resolution in `not-ilike.ts`/QueryEngines, enforced strict 5-state `organizationId`/`organizationIds` scoping, renamed events to singular `query_index.search_token.{swapped,rekeyed}`, added `databaseAccess` to all 6 CLI subcommands, kept enum field names in `customers/api/*/route.ts` for encrypted-enum support, updated `stale.ts`/`search-tokens.ts`/`encryption-preflight.mjs`, deferred Phase-2-only `.env.example` vars out of PR 1, and cleaned Mermaid quotes and internal shorthand.

### 2026-12-07
- Initial specification authored for `#11831` incorporating finalized Decisions 1–8 and the 2-PR single-reindex delivery plan, grounded against `origin/main` (`e650abe817f25cfa24d367f59dab7d5303f58e90`).
