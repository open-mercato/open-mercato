# Upgrade Notes

## Record access extension seams: contract surface

**Additive, no database migration.** Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md). Summary entry in `BACKWARD_COMPATIBILITY.md` §DI.

- `_access` record rendering convention (`RecordAccessMeta`: `canEdit`, `fields` with `editable` / `read_only` / `masked` / `hidden`) (`@open-mercato/shared/lib/access/types`, rendered by `CrudForm` (`initialValues._access`) and `DataTable` (per-row `_access`)): ADDITIVE-ONLY: a record without `_access` renders unchanged; `read_only` disables the field with a lock, `masked` shows the server value read-only and is never submitted, `hidden` removes the field (and an emptied group), `canEdit: false` makes the form read-only with a notice and disables `edit`/`delete` row actions; `_access` itself is never submitted
- `useRecordAccess(record)`, `withRecordAccessMeta(values, record)` (`@open-mercato/ui/backend/access/useRecordAccess`): STABLE signature and returned `{ hasAccessMeta, canEdit, levelOf, isHidden, isReadOnly, isMasked }`; MAY add fields
- `RowActionItem.disabled` (`@open-mercato/ui/backend/RowActions`): ADDITIVE optional field
- `section:backend.organization-switcher` component handle (app `src/components/BackendHeaderChrome.tsx` (`ORGANIZATION_SWITCHER_HANDLE`)): STABLE handle id; default is the app's `OrganizationSwitcher`; props `{ initialOrganizationId?, initialTenantId? }` are ADDITIVE-ONLY
- A registered hook that does not match its interface throws `AccessHookContractError`.
- `accessScopeQueryHook`, `accessScopeFieldHook` (`@open-mercato/shared/lib/access`): STABLE, additive, optional. Resolved softly; with neither registered every read path is unchanged. Their interfaces `AccessScopeQueryHook` and `AccessScopeFieldHook`, plus `AccessSubject`, `RowAccessDecision`, `RowAccessTerm`, `FieldUse`, `FieldAccessLevel` and `RecordAccessMeta` (§2), are STABLE: unions are additive-only and new interface members stay optional. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md).
- `rbacService.resolveEffectiveOrganization?(input)` (types `ResolveEffectiveOrganizationInput`, `EffectiveOrganizationResolution` in `@open-mercato/shared/lib/access`): STABLE, additive, optional method; OSS `RbacService` does not implement it. When present, `resolveFeatureCheckContext` delegates to it (input `{ auth, tenantId, cookieOrganizationId, headerOrganizationId, requiredFeatures, method }`, output `{ organizationId, allowedOrganizationIds, adjusted, outsideScope? }`); when absent the decision is unchanged. `FeatureCheckContext` gains optional `adjusted` / `outsideScope`, and `resolveFeatureCheckContext` accepts an optional `method`. Request header `x-om-effective-organization` (uuid, invalid values ignored) and response header `x-om-organization-adjusted: 1` (reads only) are additive and appear only when an override acts; error codes 409 `ORGANIZATION_SELECTION_ADJUSTED` (writes) and 403 `ORGANIZATION_OUTSIDE_SCOPE` are returned only on the override's decision. `bindRouteFeatureContext` / `getRouteFeatureContext` (`RouteFeatureContext`), `InterceptorContext.effectiveOrganizationId` (optional, request-scope interceptors), `registerApiRequestHeaderProvider` (`@open-mercato/ui/backend/utils/api`) and `PageAccessProvider` / `usePageAccessContext` (`@open-mercato/ui/backend/access/PageAccessContext`) are STABLE, additive. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S3, §S4.
- `QueryOptions.accessSubject?: AccessSubject` (`@open-mercato/shared/lib/query/types`): STABLE, additive, optional. Ignored unless an `accessScopeQueryHook` is registered; then both query engines require it for governed entities (`AccessSubjectRequiredError`), reject `omitAutomaticTenantOrgScope` on a governed entity for a non-system subject, and AND the decision's terms into every scoping site (root, joined aliases, count). UMES `reapplyScopeGuards` gains an optional fourth `original` argument and keeps the original subject. `BasicQueryEngine` and `HybridQueryEngine` constructors gain an optional trailing `accessScopeQueryHook` resolver. `makeCrudRoute` passes the subject on list/export and appends an `access:` cache-key segment only for restricted decisions. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S1.
- Field access (`accessScopeFieldHook`): `AccessScopeFieldHook.maskValue?(entityId, field)` is STABLE, additive, optional; `projectRows` must be idempotent. When a field hook is registered, both query engines call `validateQuery` for callers that pass `accessSubject` (filter, search and sort fields; `collectQueryFieldUse` / `validateQueryFieldAccess` in `@open-mercato/shared/lib/query/field-access`), and `makeCrudRoute` validates the ORM fallback branch and projects list, detail and export responses after enrichers, `afterList` and `after` interceptors. A denied query answers 403 `{ error, code: 'ACCESS_FIELD_QUERY_DENIED' }` (new, additive error code; i18n key `api.errors.fieldQueryDenied`). On PUT, a top-level body field whose value equals the hook's `maskValue` is dropped before the write. `BasicQueryEngine` and `HybridQueryEngine` constructors gain an optional trailing `accessScopeFieldHook` resolver. With no field hook registered, responses and SQL are unchanged. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S5.
- Search record access (`@open-mercato/shared/modules/search`): `SearchOptions.accessSubject?`, `SearchOptions.accessRestrictions?` (type `SearchAccessRestriction`), `SearchStrategy.supportsAccessTerms?`, `SearchServiceOptions.resolveAccessHooks?` / `resolveEntityTable?` / `resolveSearchableEntityTypes?` (type `SearchAccessHooks`), an optional fourth `PresenterEnricherFn` argument (`PresenterEnricherContext`), `VectorDriver.supportsAccessTerms?` with `VectorDriverQuery.filter.accessRestrictions?`, `SearchIndexerOptions.resolveExcludedIndexFields?`, and `LogicalRankedSearchInput.buildAccessPredicate?` (token provider contract) are STABLE, additive, optional. With no `accessScopeQueryHook` registered, or an `unrestricted` decision, `SearchService` passes options through unchanged and the token/pgvector SQL is identical. With a hook, the subject comes from `accessSubject` or is derived from `viewer.auth`; without either, governed entity types return no results. Strategies without `supportsAccessTerms` (Meilisearch fulltext, chromadb, qdrant) never receive restricted or denied types. Changing a provider's `excludedIndexFields` requires reindexing the entity type through the existing reindex job. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S2.
- Request-scope `after` interceptors: the API dispatcher now runs `after` hooks of `scope: 'request'` interceptors (same matching and ordering as `before`) on 2xx responses only. JSON object bodies may be rewritten (`merge`/`replace`) or replaced with a new status via the additive `InterceptorAfterResult.statusCode?` (200-599; request scope only, route-scope runners ignore it; a non-2xx status ends the chain). Streaming and other non-JSON responses pass through untouched; hooks are told via the additive `InterceptorContext.responseKind?: 'json' | 'stream' | 'other'` and their result is ignored. Response headers and cookies are preserved. `runApiInterceptorsAfter` gains an optional `scope` argument and `runRequestScopeAfterInterceptors` (`@open-mercato/shared/lib/crud/request-after-interceptors`) is new; both STABLE, additive. Without a request-scope `after` hook the dispatcher never reads the response body. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S7.
- Background access subject and activation: the job payload key `accessSubject` with `withAccessSubject` / `readAccessSubject` / `accessSubjectSchema` (`@open-mercato/shared/lib/access/job`), `StreamExportInput.accessSubject?`, `StartDataSyncRunInput.accessSubject?`, `SyncEngine.runExport`'s optional fourth `options` argument, `accessSubject?` on the bulk deal job payloads, and `GeneratorPlugin.required?` (`@open-mercato/shared/modules/generators`) are STABLE, additive, optional. Workers without a carried subject fall back to the job owner or a named system subject; with no `accessScopeQueryHook` registered reads are unchanged. A `generators.ts` that fails to load now logs a warning instead of being skipped silently; one whose source contains `required: true` fails `yarn generate`. `yarn mercato db migrate` grants default role features of newly enabled modules once per tenant through the `module_configs` ledger `auth` / `default_role_features_applied` (opt out with `OM_AUTO_GRANT_MODULE_ROLE_FEATURES=false`); `sync-role-acls` is unchanged. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S9, §Activation.
- `AccessScopeFieldHook.governs?(entityId)` is STABLE, additive, optional. With a field hook registered, a query on a governed entity without `accessSubject` raises `AccessSubjectRequiredError` (both engines; entities governed by the query hook count as governed when the field hook has no `governs`).
- `AccessHookContractError` (code `ACCESS_HOOK_CONTRACT`, `@open-mercato/shared/lib/access`) is new: an Awilix registration under `accessScopeQueryHook` / `accessScopeFieldHook` that resolves to a non-null value not matching the interface fails closed instead of being ignored. A registration resolving to `null` stays inert.
- `ResolveEffectiveOrganizationInput.legacyFeatureSets?` is additive; the provider's `allowedOrganizationIds` is always intersected with the caller's base organization scope.
- `VectorIndexServiceOptions.resolveExcludedIndexFields?` is additive, optional. `GET /api/customers/deals/aggregate` answers 403 `ACCESS_FIELD_QUERY_DENIED` when a field hook makes `valueAmount` unreadable. With any query hook registered, analytics sources whose record entity cannot be resolved return no data: declare `recordEntityId` in `analytics.ts`.

## Module role features granted once on migrate; background access subject

**Behavior change, no database migration.** Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S9, §Activation.

- **Role features on `yarn mercato db migrate`:** after migrations apply, every tenant receives the `setup.defaultRoleFeatures` of modules it has not received them from yet (built-in and existing custom roles). A per-tenant ledger in `module_configs` (`module_id = 'auth'`, `name = 'default_role_features_applied'`) records what was granted per module and role. Features recorded there are never granted again, so a feature an administrator removed stays removed; a feature a module adds to its defaults later is granted once on the next migrate. RBAC and navigation caches of a tenant that gained features are invalidated, and each grant is logged with module, role and features.
- **Baseline on the first run:** a tenant without a ledger row records every enabled module whose default features any role already holds, without granting anything. Only modules none of whose default features is held anywhere are granted — so a module enabled in the same deploy still gets its defaults.
- **Opt out:** set `OM_AUTO_GRANT_MODULE_ROLE_FEATURES=false`. The step is also skipped when there are no tenants or the `auth`, `configs` or `directory` module is disabled, and it never fails the migration. `yarn mercato auth sync-role-acls` keeps its full-merge behavior.
- **Background jobs:** jobs enqueued from a request may carry `accessSubject` (`withAccessSubject` / `readAccessSubject` from `@open-mercato/shared/lib/access/job`). Search reindex reads as the system subject `search-reindex`; data sync export as the run owner or the system subject `data-sync-export`; bulk deal updates skip deals the requesting user cannot read (`failedItems[].message = 'access_denied'`) when a record access provider is registered. Custom workers that read governed entities through `queryEngine` should pass `accessSubject`, or they fail with `AccessSubjectRequiredError` once a provider is registered.
- **Generator plugins:** a module `generators.ts` that fails to load now prints a warning instead of being skipped silently. Plugins declaring `required: true` fail `yarn generate` with the load error.

## Customer portal second-factor sign-in branch

Portal sign-in can now be interrupted by a second factor. Without the enterprise `security` module (`OM_ENABLE_ENTERPRISE_MODULES_SECURITY` unset) nothing changes: no gate is registered and the routes answer exactly as before.

With it enabled, `POST /api/customer_accounts/login`, `POST /api/customer_accounts/magic-link/verify` and `POST /api/customer_accounts/invitations/accept` answer a user who has enrolled a factor, or falls under portal MFA enforcement, with `200 { ok: true, mfa_required: true, mfa_step: 'challenge' | 'enroll', challenge_id, available_methods, redirect }`. That response sets no `customer_auth_token` / `customer_session_token` cookies; it sets a short-lived `customer_mfa_pending` cookie instead. If the registered gate fails, the routes answer `503` rather than issuing a session.

- API clients and custom portal sign-in pages must check `mfa_required` before reading `user`, and send the browser to `redirect` to finish sign-in. A client that ignores the branch gets no session.
- The first-party portal login, magic-link and invitation pages already follow `redirect`.
- When the gate intercepts, `customer_accounts.login.success` is emitted after the factor is verified, not at password or link check. Subscribers that count sign-ins see the event once, at completion.
- Issue portal sessions through `issueCustomerSessionResponse` from `@open-mercato/core/modules/customer_accounts/lib/sessionIssuance` (cookie names, lifetimes and flags in one place). `CustomerSessionService.createSession` is now `@internal`; calling it directly skips the second factor.
- Modules can provide their own gate by registering `customerAuthSecondFactorGate` in DI (types in `customer_accounts/lib/secondFactorGate.ts`). Gates that use the enterprise pending challenge flow must implement `evaluateContinuation(input)` to decide whether to issue a session or require enrollment after successful verification. Modules can add sections to the portal-user detail page through the `customer_accounts.portal-user.detail:sections` spot.

No database migration is required for OSS installations; enterprise installations apply the `security` module migrations as usual.

## CRM deal types (#7700)

**Additive (`customers`).** Deals gain an optional classification, `dealType`, picked from a new built-in dictionary (Settings → Deal types). Spec: `.ai/specs/2026-10-22-crm-deal-types.md`.

**Action:** run `yarn db:migrate`, then run the upgrade action `customers.seed-deal-types` once from each **root** organization.

- **Migration.** `Migration20261207120000_customers` adds the nullable column `customer_deals.deal_type` (`text`) and builds the partial index `customer_deals_type_idx` concurrently, outside a transaction. Existing deals stay `NULL` ("Unspecified"). No query-index rebuild is needed: `deal_type` is a base-table column, so filters read it from `customer_deals` directly.
- **Default vocabulary.** New tenants get the four defaults (`new_business`, `upsell`, `cross_sell`, `renewal`) at their initial organization during setup. For existing tenants, run `customers.seed-deal-types` from each root organization. Upgrade actions need the optional `upgrade_actions` module (`@open-mercato/upgrade-actions`) enabled in the app and `UPGRADE_ACTIONS_ENABLED`; without them, add the entries in Settings → Deal types at each root organization. `yarn mercato seed:defaults --module customers` also seeds them, but it runs every customers default seeder for every organization of every tenant, and those seeders reset the colors and icons of built-in dictionary entries (customer statuses, lifecycle stages, sources and address types) to their defaults. Use it only when that is acceptable for every tenant. Child organizations inherit their root's entries and can add their own; a run from a child records a completion and writes nothing. A root that already has `deal_type` entries keeps them unchanged and gets no defaults; a root that already has a `deal_type` kind setting is left untouched.
- **Organization promoted to root.** The runner records one completion per organization, so a child that ran the action and later became a root will not run it again. Add the entries in Settings → Deal types at that organization. Do not reach for `seed:defaults` to repair a single root: it reaches every tenant (see above).
- **New optional fields and parameters.**
  - `POST` / `PUT /api/customers/deals` accept `dealType` (or `deal_type`): absent keeps the value, `null` or blank clears it, over 150 characters or containing NUL answers `400`.
  - `GET /api/customers/deals` items add `deal_type`; `GET /api/customers/deals/{id}` adds `deal.dealType`.
  - The deals list and `GET /api/customers/deals/aggregate` accept repeated `dealType` (exact, case-sensitive tokens; commas are literal; at most 32 values) and `dealTypeEmpty` (`true` = untyped, `false` = typed). The list also accepts advanced-filter rules on `deal_type`; negations include untyped deals.
  - `dealTypeEmpty=true` together with `dealType` answers `400`. On the list the envelope carries the new contradiction code `deal_type_empty_with_tokens`; clients that switch over `code` should handle it. The aggregate keeps its `{ error }` envelope.
  - The AI tool `customers.list_deals` accepts an optional `dealType`; `customers.list_deals` and `customers.get_deal` return `dealType`.
- **Behaviour change: undoing a deal creation.** Undo of `customers.deals.create` now emits the same deletion side effects as deleting the deal, so cached deal lists, aggregates and the search index drop the undone deal. This applies to every deal, typed or not.
- **Reserved dictionary kinds.** The stored kind `deal_type` and the route kind `deal_types` now belong to the platform, as `activity_type` and `deal_loss_reason` do. Before this release neither could be read or written over HTTP; entries could only exist if an extension called the `customers.dictionaryEntries.create` command directly. Existing rows are never modified: `deal_type` entries at a root become its deal-type vocabulary, a `deal_type` kind setting counts as already initialized, and `deal_types` rows stay unreachable as before. Both spellings are hidden from tag-category dialogs. **An extension that stored its own data under `deal_type` or `deal_types` must move it to its own kind before upgrading.**
- **Custom `deal-types` dictionaries.** The hyphenated custom kind `deal-types` is not reserved. Existing `deal-types` dictionaries and their tag assignments keep working unchanged, next to the built-in deal types.
- **Rollback.** Keep the column: `down()` drops only the index, and older versions ignore `deal_type`. Seeded dictionary entries and the `deal_type` kind setting can stay as well.

## PostgreSQL search-token provider package extraction (#11895)

**Additive, no database migration.** Runtime PostgreSQL search-token storage-mode detection, dictionary lookup/allocation, positive/negative query predicates, ranked token search, and writer/maintenance SQL now live in the dedicated MIT package `@open-mercato/search-token-provider-postgres` (`open-mercato/postgres`), behind the logical server contract `@open-mercato/shared/lib/search/tokenProvider`. Spec: `.ai/specs/2026-12-07-search-token-providers.md`. Compatibility record: [PostgreSQL Search-Token Provider (2026-12-09)](#postgresql-search-token-provider-2026-12-09).

- **Existing deployments & upgrades:** No schema migrations, no backfill beyond `#11831`, and no new environment variables are required. Existing imports from `@open-mercato/shared/lib/search/{tokenLookup,availability,dictionary,storageMode}` stay supported as thin host facades, and all `mercato query_index search-tokens:*` commands and `query_index.search_token.{swapped,rekeyed}` events keep their existing behavior across `legacy_v1`, `legacy_v1_with_shadow`, and `compact_v2`.
- **App registration (optional for existing apps, included in stock app & template):** Apps may register `@open-mercato/search-token-provider-postgres` explicitly in `src/providers/search-token.ts` exporting `searchTokenProviders` (generated into `.mercato/generated/search-token-providers.generated.ts` by `yarn generate` and wired in `src/bootstrap-common.ts`). Apps without `src/providers/search-token.ts` continue to use the stock PostgreSQL provider by default; a malformed explicit registration fails fast at bootstrap with `SearchTokenProviderError`.
- **Standalone apps upgrading manually:** Add `"@open-mercato/search-token-provider-postgres"` to `package.json`, copy `src/providers/search-token.ts` and the `setSearchTokenProviderManifestLoader` line in `src/bootstrap-common.ts`, and run `yarn generate`. Deploy web, workers, scheduler, and CLI with matching package versions.

## Compact keyed `search_tokens` storage and zero-downtime shadow cutover (#11831)

**Database migration & Emergency Security Exception (§8, §13).** `search_tokens` moves from unkeyed `SHA-256` text hashes + raw `token` text (~66 GB at scale) to a compact per-tenant HKDF-keyed `HMAC-SHA256 → int8` schema (`token_hash bigint`, `entity_id uuid`, `field integer`, `entity_type smallint`, `key_version smallint`, covering `INCLUDE (entity_id)` index) backed by dictionary tables `search_token_entity_types`, `search_token_fields`, and resumable state table `search_token_backfill_state`. Spec: `.ai/specs/2026-12-07-search-tokens-compact-storage.md`.

- **Breaking changes for custom modules & direct-SQL consumers (Emergency Security Exception):** Direct SQL against `search_tokens` breaks after cutover because surrogate `id` and raw `token` columns are removed, `token_hash` changes from `text` to signed `bigint`, `entity_id` changes from `text` to `uuid`, and `entity_type` (`smallint` → `search_token_entity_types.id`) / `field` (`integer` → `search_token_fields.id`) use dictionary FK IDs instead of text names (migrate custom queries to `findEntityIdsBySearchTokens` / `findEntityIdsBySearchTokensAcrossSources` or `QueryEngine`). **Observable tokenization policy changes:** plaintext low-cardinality `enumFields` and UI icon/color metadata are omitted from `search_tokens` (use structured filters or SQL `ILIKE` bypasses; encrypted columns always keep tokens), and `longTextFields` / multiline custom fields index whole words only unless `OM_SEARCH_LONG_TEXT_PARTIALS=true` is enabled.
- **Fresh installs (`search_tokens` empty):** `yarn db:migrate` replaces `search_tokens` in place immediately into `compact_v2` with zero backfill needed.
- **Existing populated deployments (online shadow cutover):**
  1. Ensure every running environment with `OM_SEARCH_ENABLED=true` has a usable search-token key source (Vault/KMS, `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, `TENANT_DATA_ENCRYPTION_KEY`, `LOOKUP_HASH_PEPPER`, or `OM_SEARCH_TOKEN_INSTANCE_KEY`). **Deployments with `TENANT_DATA_ENCRYPTION=false` and `OM_SEARCH_ENABLED=true` MUST set `OM_SEARCH_TOKEN_INSTANCE_KEY` or `LOOKUP_HASH_PEPPER`** (or set `OM_SEARCH_ENABLED=false`) before upgrading — preflight/startup scripts (`dev-encryption-preflight.mjs`, `init-or-migrate.sh`) and `mercato init` fail fast (exit `78`) on populated databases when no key source is configured, and Next.js server `bootstrap()` throws `SearchTokenKeyConfigurationError` (failing `/api/healthz` with `503 degraded`).
  2. Run `yarn db:migrate`. On a non-empty `search_tokens` table, the migration leaves `search_tokens` serving reads, creates `search_tokens_v2` (with only `search_tokens_v2_entity_idx (entity_type, entity_id)` so live dual-write deletes stay indexed while keeping bulk backfill fast), and enables `legacy_v1_with_shadow` dual-writes automatically.
  3. Run `yarn mercato query_index search-tokens:backfill --batch 500` (defaults to `--partitions 1` for a single linear scan; safe to interrupt and re-run with `--resume`). To shard across parallel worker processes, pass `--partitions N --partition-index i` (`0 <= i < N`) on each worker and run `yarn mercato query_index search-tokens:build-indexes` once all partitions complete. Unscoped single-process runs automatically run `search-tokens:build-indexes` using `CREATE INDEX CONCURRENTLY` and mark `phase = 'ready_to_swap'`.
  4. Verify progress with `yarn mercato query_index search-tokens:status` (confirm all 3 shadow indexes are valid and `phase = ready_to_swap`).
  5. Cut over atomically with `yarn mercato query_index search-tokens:swap` (acquires brief `ACCESS EXCLUSIVE` lock with configurable `--lock-timeout-ms 5000 --retries 3`, renames legacy table/PK/indexes to `search_tokens_legacy*`, promotes `search_tokens_v2` → `search_tokens`, and live processes auto-flip to `compact_v2` without restart).
  6. After validating search traffic, reclaim disk space with `yarn mercato query_index search-tokens:drop-legacy --yes` (or pass `--drop-legacy` to `search-tokens:swap`).
- **Key rotation:** After tenant DEK rotation (`entities rotate-encryption-key`), continue running `yarn mercato query_index reindex --tenant <id> --force` (to re-encrypt `entity_indexes.doc` as well). For instance-key rotation (`OM_SEARCH_TOKEN_INSTANCE_KEY` + `OM_SEARCH_TOKEN_OLD_INSTANCE_KEY`), run `yarn mercato query_index search-tokens:rekey --global` (or `--tenant <uuid>` for token-only tenant catch-up; defaults to `--partitions 1`, supports `--partitions N --partition-index i` for parallel worker sharding, and accepts `--resume=false` to ignore saved rekey checkpoints and rescan from the beginning). Before retiring `OM_SEARCH_TOKEN_OLD_INSTANCE_KEY` or any old tenant DEK, run `yarn mercato query_index search-tokens:status` (or `--tenant <id>`) and verify both that `0` rows remain on the old `key_version` and that no `keyVersionCollisionWithOldKey` warning is reported (if the old and new keys collide on the 15-bit `key_version`, re-run `search-tokens:rekey` — which automatically forces a full rewrite — until it completes cleanly).
- **Two-domain HKDF isolation (#11995):** `search_tokens` derives two separate HKDF-SHA256 domains per tenant — plaintext fields (`om-search-token-v1`) and encrypted PII base/custom fields (`om-search-token-encrypted-v1`) — closing intra-tenant known/chosen-plaintext correlation while sharing one `key_version`. Early pre-release staging databases migrated before #11995 should refresh compact tokens across all tenants and global records in place via `yarn mercato query_index search-tokens:backfill --force` (or rebuild projections and tokens via `yarn mercato query_index reindex --force`), or per scope via `yarn mercato query_index search-tokens:rekey --tenant <uuid> --force` / `yarn mercato query_index search-tokens:rekey --global --force`.
- **Rollback before dropping legacy:** Stop application and worker traffic, including writes, and take a database backup. The legacy table stops receiving updates at cutover. In one transaction, rename the compact table to `search_tokens_v2` and rename its three indexes from `search_tokens_{covering_lookup,entity,presence}_idx` to `search_tokens_v2_*`. Restore `search_tokens_legacy` as `search_tokens`, rename its primary key constraint (`search_tokens_legacy_pkey` → `search_tokens_pkey`) and four non-primary indexes from `search_tokens_legacy_{lookup,entity,tenant_token_hash,presence}_idx` to `search_tokens_{lookup,entity,tenant_token_hash,presence}_idx`, reset the `__migration__` row to `phase = 'dual_write', completed_at = null, error_message = null`, and delete all non-`'__migration__'` state rows including stale backfill and `rekey:%` rows (`DELETE FROM search_token_backfill_state WHERE scope_key <> '__migration__'`). Clear the restored legacy tokens while traffic is stopped, then run `yarn mercato query_index reindex --force` with the rollback image, without tenant or entity filters, to rebuild from current records. On Enterprise RLS deployments booting the pre-PR-2 rollback image, also drop `search_tokens_v2` and `search_token_backfill_state` (or remain on the upgraded image in `legacy_v1_with_shadow` mode) so `assertTenantTableInventory` passes; if you dropped those tables, delete `'Migration20261208000000_query_index_compact_search_tokens'` from `mikro_orm_migrations_query_index` and re-run `yarn db:migrate` (idempotent) before starting a second cutover. Verify job completion and search parity before resuming traffic. Before a second cutover, stop writers again, clear `search_tokens_v2` to remove tokens for records deleted while the rollback image ran, and optionally drop `search_tokens_v2_{covering_lookup,presence}_idx` (keeping `search_tokens_v2_entity_idx` for live dual-write deletes) so the second backfill inserts without secondary-index maintenance overhead before `search-tokens:build-indexes` recreates them. Bring up only writers that support dual-write, run `search-tokens:backfill` (or `search-tokens:backfill --force`) with the upgraded image, and verify `ready_to_swap` again.
- **Separated-role databases:** Separated-role installs without `ALTER DEFAULT PRIVILEGES` must ensure the runtime database role holds DML `GRANT`s (`SELECT, INSERT, UPDATE, DELETE`) on the new/recreated `search_tokens` tables (`search_tokens`, `search_tokens_v2`, `search_token_entity_types`, `search_token_fields`, and `search_token_backfill_state`) and `USAGE` on the dictionary identity sequences after migration or rollback.
- **New env vars:** `OM_SEARCH_LONG_TEXT_PARTIALS` (default `false`), `OM_SEARCH_LONG_TEXT_FIELDS`, `OM_SEARCH_TOKEN_INSTANCE_KEY`, `OM_SEARCH_TOKEN_OLD_INSTANCE_KEY`, `OM_SEARCH_MAX_CROSS_TENANT_SCOPES` (default `500`). Refresh `scripts/dev-encryption-preflight.mjs` in standalone apps.
- **Deprecations (`earliest-removal=0.13.0`):** `hashToken()` (`@open-mercato/shared/lib/search/tokenize`), `SearchConfig.hashAlgorithm` / `OM_SEARCH_HASH_ALGO`, `SearchConfig.storeRawTokens` / `OM_SEARCH_STORE_RAW_TOKENS` (ignored on `compact_v2`; raw tokens are never stored), `AGGREGATE_SEARCH_FIELD` / `attachAggregateSearchField` / `rebuildAggregateSearchField` (`query_index/lib/document`), and `buildAggregateSearchFilter()` (`sales/api/utils` — migrate to `buildFieldSearchFilter` with explicit `$or` `$ilike` fields).

## Server-side authorization and execution checks

No database migration. [Batch specification](.ai/specs/2026-12-07-server-side-security-boundaries.md).

- Manual workflow transitions require `workflows.instances.advance`. Context changes also require `workflows.instances.update_context`. Continue to use the task and signal endpoints for the corresponding waits. Execution-changing edits must reauthorize retained grants. An ungranted workflow remains tied to its creator for unattended execution. Child workflows are limited to 16 levels and cannot revisit an ancestor.
- Browser listeners for `workflows.instance.milestone_reached` receive milestone metadata without the `data` field. Update custom listeners before deploying to read details using an authorized workflow API. Review any downstream handling of previously streamed workflow data. Server subscribers still receive the full event.
- CRUD filters outside the route projection now return 400, and an unavailable unmapped sort falls back to the configured default. Downstream routes can declare public filter-only fields in `list.advancedFilterFields`. Custom fields remain supported where enabled and registered in the request scope.
- Search index recreation requires access to the whole tenant. Organization-scoped clear and purge require provider support for `clearOrganization`. Reindex cancellation uses the same organization as the queued job. Search settings withhold progress and totals outside the viewer's scope. Sales clients must send status entries belonging to the target organization.
- A `409` from `POST /api/search/reindex` can omit the formerly required `lock` object when the running fulltext job is outside the caller's permitted organization scope. Clients must check that `response.lock` exists before reading `startedAt`, action, elapsed time or counts; otherwise display the generic conflict error without progress details. Deploy that client change before this backend change. Operators must audit custom progress consumers and previously retained cross-organization progress. Returning the old foreign-job progress during a bridge or rollback would restore the disclosure; no compatibility flag is provided. Authorized job progress and the `409` status are unchanged. The narrow API-response Emergency Security Exception still requires named core-team acknowledgment in `BACKWARD_COMPATIBILITY.md`; this disclosure does not grant it.
- Message object data can be null when the viewer lacks the linked record type's permission. Declare a view feature or a record-aware preview for each custom linked record type. An access link alone does not grant linked-record permission. Staff reports require access to every linked project. Form submission tokens stop authorizing access when the invitation expires. If the owner extends an expired invitation, redeem it again.
- Inbox Ops outbound replies share the Messages quota and can return 429. If the Messages quota provider is unavailable, the route returns 503. Enable Messages for these deployments before using outbound replies.

## Encryption compatibility check: five-minute, configurable time budget (#11815)

No database migration.

- The check that runs before init, migrations and the role ACL sync no longer stops a query after 10 seconds (client 15 s, whole check 60 s). One budget of five minutes now applies, so large databases can start.
- New optional `OM_ENCRYPTION_PREFLIGHT_TIMEOUT_MS` (milliseconds, 1000-3600000). An invalid value blocks setup with exit status 78.
- **Behaviour change.** A genuinely stuck check (for example a held table lock) now reports after about five minutes instead of 10 seconds.
- What the check verifies is unchanged. Existing standalone apps pick it up by refreshing `scripts/dev-encryption-preflight.mjs` (dev and setup) and rebuilding their image; copy the new line into custom Compose environment blocks to override it.

## Customer group terms gain four Release 5 fields (#10005)

**Additive, with an override note (`customer_groups`).** `customer_group_terms` gains four nullable columns (null = inherit from the parent group, then the tenant default; no backfill): `terms_currency_code` (ISO 4217, three uppercase letters; `eur` is refused with `400`), `approval_policy` (`buyer` \| `merchant` \| `both`), `allow_quote_requests` and `requires_po_number`. `customerGroupsService.resolveTerms` now also resolves `termsCurrencyCode` (`string | null`), `approvalPolicy` (default `'buyer'`), `allowQuoteRequests` and `requiresPoNumber` (default `false`), each with its `sources` entry. On the existing `ResolvedTerms` / `ResolvedTermsSources` types these four fields are optional, so code written against the previous shape keeps compiling; the new `NormalizedResolvedTerms` / `NormalizedResolvedTermsSources` types carry all of them as required. `resolveTerms` accepts an optional `organizationId`: when no group sets `terms_currency_code`, it returns the organization's base currency and sets `sources.termsCurrencyCode` to the sentinel `'base_currency'`, which is not a group id. Explain-terms returns rows for the four fields and an additive per-field `source` (`group` \| `tenant_default` \| `base_currency`). Nothing reads the four fields yet; cart, checkout and the approval service start using them in later Release 5 steps.

`GET /api/customer_groups/customer-groups/{id}/terms` additionally returns `inherited`: per terms field, the value the group inherits when it leaves the field unset and its `source` (`group` with `sourceGroup`, `tenant_default` or `base_currency`).

**Action:** run `yarn db:migrate`. An app that **overrides** `customerGroupsService` through `entry.overrides.di` keeps type-checking and may keep returning the pre-Release 5 shape; the module's own consumers fill the four missing fields with their tenant defaults through `normalizeResolvedTerms`, which returns a `NormalizedResolvedTerms`. Overrides should still return the four new fields and their `sources` entries, and honour `organizationId` for the base-currency fallback. Code outside the module that reads the four fields from a possibly overridden service should call `normalizeResolvedTerms` first. Code that resolves `sources` values as group ids must skip `'base_currency'`. Callers of the shipped service need no change.

## Integration credentials that cannot be read: status fields, error code and replacement rule (#11585)

No database migration.

- `GET /api/integrations` and `GET /api/integrations/:id` add an optional `credentialsStatus`: `unreadable` (stored credentials that no key opens, or sealed while encryption is now off) or `unavailable` (the key is temporarily unavailable). `healthStatus` values are unchanged and stay `unconfigured` in both cases.
- `GET /api/integrations/:id/credentials` adds an optional `storedCredentialsUnreadableReason`: `undecryptable` or `sealed-while-disabled`.
- The `503` answers of the credentials routes, the integration health check and the S3 signed upload now carry `code: ENCRYPTION_UNAVAILABLE`. The English `error` text changed and is translated; match on `code`.
- **Behaviour change.** `PUT /storage-providers/s3/signed-upload/:token` answers `409` (`CREDENTIALS_UNDECRYPTABLE` or `CREDENTIALS_SEALED_WHILE_DISABLED`) instead of `400` "not configured" when the stored credentials cannot be opened.
- **Behaviour change.** `POST /api/integrations/:id/health` answers `409` with `code: CREDENTIALS_SEALED_WHILE_DISABLED` instead of `503` when the credentials were saved with encryption that is now turned off. Retrying does not help; the operator has to turn encryption back on.
- **Behaviour change.** Replacing unreadable credentials: keys the integration's schema does not declare no longer count, and an integration with no required field but with a secret field (for example Expo) needs at least one secret.
- `credentialsStatus: unavailable` and the matching banners need the credentials row itself to load. When the key store is down and nothing is cached, the integration list, detail and credentials requests answer the general `503 ENCRYPTION_UNAVAILABLE` and the admin pages show a load error.
- Credentials already sealed with a Vault key cannot be replaced while that key is unavailable, even with a full set; the save answers `503`. To rotate a leaked secret, revoke it at the provider and save the new one after the key store recovers.
- Autopay payer returns during a key outage, including one where the payment rows themselves cannot be read, show their own "temporarily unavailable" page (`503` with `Retry-After`). Unreadable credentials are reported to telemetry as `gateway_autopay.return_credentials_unavailable`, once per tenant and reason per process.

## One credentials row per mailbox channel (#11702)

Run `yarn db:migrate`. A user-owned channel (`communication_channels.user_id` set) now stores its credentials in its own `integration_credentials` row (new nullable column `credential_key`, the channel id) and reads and refreshes them only through `communication_channels.credentials_ref`. Before, all mailboxes of one user and provider shared one row, so connecting a second mailbox overwrote the first. Spec: `.ai/specs/2026-12-05-per-channel-mailbox-credentials.md`.

**Users.** The migration clears missing or out-of-scope credential references. It also clears the references of channels belonging to a user who ever connected two distinct mailboxes for the same provider, including a mailbox that was later disconnected or deleted. Affected channels become inactive with status `requires_reauth` and `last_error = credentials_shared_reconnect_required`. Reconnect each affected mailbox. For channels without a mailbox address, such as Discord, distinct channel IDs count as distinct mailboxes. Undoing a disconnect requires reconnect if the saved credentials cannot be verified as belonging to that channel.

**Operators.** Stop every web, worker and scheduler process of the previous version **before** `yarn db:migrate`; do not run a rolling upgrade. Previous code treats the new rows as duplicates of the user's shared row: a connect or token refresh there can write one mailbox's secrets into another mailbox's row and blank the rest.

**Rollback.** Do not revert the code alone: previous code reads by user scope, so a channel with its own row would silently use another mailbox's shared secrets. With all processes stopped, first run the following (there is no CLI command for down migrations), then deploy the previous version and reconnect these mailboxes:

```sql
update communication_channels set status = 'requires_reauth', is_active = false, credentials_ref = null
  where credentials_ref in (select id from integration_credentials where credential_key is not null);
drop index integration_credentials_key_uq;
drop index integration_credentials_user_lookup_idx;
update integration_credentials set deleted_at = coalesce(deleted_at, now()), credentials = '{}' where credential_key is not null;
create unique index integration_credentials_user_lookup_idx on integration_credentials (integration_id, organization_id, tenant_id, user_id) where user_id is not null and deleted_at is null;
alter table integration_credentials drop column credential_key;
delete from mikro_orm_migrations_integrations where name = 'Migration20261205120000_integrations';
delete from mikro_orm_migrations_communication_channels where name = 'Migration20261205120100_communication_channels';
```

**Known limits.** If a second mailbox was rejected as already connected through another provider, its secrets may still have overwritten the shared row; the migration cannot detect this, so reconnect that channel if it reads the wrong mailbox.

**Module authors.**
- Channel providers that read a user-owned channel's credentials themselves must use `resolveChannelCredentials` (`communication_channels/lib/channel-credentials`).
- `integrationCredentialsService.resolve/getRaw/save` no longer see instance rows, so they no longer return the credentials of a mailbox connected or reconnected after the upgrade. Read them with `resolveById(channel.credentialsRef, 'channel_<provider>', { tenantId, organizationId, userId })`.
- DI replacements of `integrationCredentialsService` need `resolveById`, `saveById`, and `saveInstance` for user-owned channels, and `hasInstance` to verify saved credentials when undoing a disconnect.
- Pass the new optional `credentialsRef` to `refreshCredentialsIfNeeded` for user-owned channels; without it refreshed tokens are not stored.
- `buildCredentialsFilter` now also filters on `credentialKey: null`.
- Tenant-wide channels (`user_id` null) are unchanged.

## Optimistic locking: reserved version zero for records created on first save (#11705)

Spec: `.ai/specs/2026-12-05-optimistic-lock-not-yet-saved-version.md`. No migration.

- **New, additive:** `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION` (`'1970-01-01T00:00:00.000Z'`) and `isNotYetSavedVersion` in `@open-mercato/shared/lib/crud/optimistic-lock-headers`, `optimisticLockConflictFromUniqueViolation` in `@open-mercato/shared/lib/crud/optimistic-lock-command`, and `buildUpsertOptimisticLockHeader` in `@open-mercato/ui/backend/utils/optimisticLock`. A settings/preference/override page sends the reserved version while no row exists, so a stale first save answers 409 instead of overwriting another admin's first save. `buildOptimisticLockHeader(null)` is unchanged: pages opt in one at a time.
- **Deprecated (same value, kept until at least 0.13.0):** `TERMS_NOT_YET_CREATED_LOCK_TOKEN` (`@open-mercato/core/modules/customer_groups/components/CustomerGroupTermsSection`) and `GLOBAL_SEARCH_NOT_YET_SAVED_VERSION` (`@open-mercato/search/modules/search/lib/global-search-config`). Import `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION` instead.
- **Behaviour change, `enforceRecordGoneIsConflict`:** a request whose expected version is exactly the reserved version no longer gets a 409 when the record is missing; the caller continues with its create (or its own 404). Any other version still answers 409. No first-party client sends the reserved version to these callers yet.
- **Feature toggle overrides:** `PUT /api/feature_toggles/overrides` accepts the reserved version: it creates the override when none exists and answers the standard 409 when one does, including when another admin's insert wins the race. A reserved-version "inherit" (remove) against a missing override is a no-op. The response gains `updatedAt` (the override's version after the save, `null` after a removal). Requests without the header behave as before.

## MCP reports unavailable encryption separately from an expired session (#11701)

An MCP `tools/call` whose `_sessionToken` cannot be verified because tenant encryption is unavailable now returns `code: ENCRYPTION_UNAVAILABLE` (audit outcome `error`) instead of `SESSION_EXPIRED` (`denied`). The call is still refused. Expired and revoked sessions, and the `x-om-session-token` header (HTTP 401), behave as before. Clients that treat every non-`SESSION_EXPIRED` code as fatal should treat this one as retryable.

`lookupSessionApiKeyWithSecret` is a new export of `api_keys/services/apiKeyService` that reports `ok`, `rejected` or `unavailable`. `findSessionApiKeyWithSecret` is unchanged. Code that mocks or wraps the old function to affect the MCP HTTP server must target the new one.

## `createModuleQueue` rejects `enqueue` for an externally routed queue (#11711)

`enqueue` on a queue created with `createModuleQueue` now throws `QueueProducerRouteError` (a `QueueDriverError`, code `invalid_route`) when `QUEUE_ROUTES` routes that queue to an external driver. Before, the job was written to Local or BullMQ, where no worker consumed it. Publish with `createRoutedQueueProducer`, or remove the queue from `QUEUE_ROUTES`. Drain old Local or BullMQ jobs before routing a queue: a handler that re-enqueues to its own queue with `createModuleQueue` throws while the route is set. `createQueue` is unchanged and is not checked.

## Queue payload encryption (#10178)

Workers can read sealed payloads and legacy jobs from Redis and the local queue store. Deploy
updated readers with a shared `QUEUE_PAYLOAD_ENCRYPTION_KEY` before setting
`QUEUE_PAYLOAD_ENCRYPTION_MODE=write` on producers. Existing jobs keep their stored format. See
the [queue rollout and rollback instructions](packages/queue/README.md#encrypt-persisted-job-payloads).

See the [queue payload compatibility specification](.ai/specs/2026-12-01-queue-payload-encryption.md#migration--backward-compatibility).

## Request-container memo flag compatibility (#2977)

`OM_REQUEST_CONTAINER_MEMO=on` now selects the audited process DI root from #8989 when `OM_PROCESS_CONTAINER_ROOT` is unset. An explicitly configured `OM_PROCESS_CONTAINER_ROOT` takes precedence, including `off`. Both options default to off. To use the alias with a copied `.env.example`, remove the explicit `OM_PROCESS_CONTAINER_ROOT=off` entry; otherwise that entry intentionally keeps the optimization disabled.

Registration definitions and audited infrastructure are reused across the process, including HTTP, CLI, workers and server-rendered pages. Every `createRequestContainer()` caller still receives its own EntityManager, query/data engines and command bus; caller-local registrations and units of work are never shared. Unmarked custom registrars, module DI overrides and custom event buses retain the complete legacy builder.

This replaces the unsafe prototype that shared one initialized container per HTTP request. `createRequestContainer({ fresh: true })` remains accepted; every call now provides that isolation without the option. Prefer `OM_PROCESS_CONTAINER_ROOT` for new deployments. No database migration, route, event or DI-key change is required.

<a id="kms-unavailable-phase3-vault-writes"></a>

## Tenant data encryption: no writes with the env fallback key while Vault is configured

Phase 3 of `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md`. No database migration. Compatibility record: [KMS-Unavailable Policy Phase 3](#kms-unavailable-policy-phase-3-2026-12-06).

**Behaviour change.** With Vault configured (a non-empty `VAULT_ADDR`) and `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` (or `TENANT_DATA_ENCRYPTION_KEY`) set, new values are sealed only with the tenant's Vault key. The key derived from the env fallback secret is now **read-only**: values sealed with it stay readable, but nothing new is sealed with it. Before, a write used the derived key whenever Vault was down, refused the token, or had no key for the tenant, and `OM_ENCRYPTION_UNAVAILABLE_POLICY` never engaged on these installs. Now:

- **Vault down, tenant key not held by the process:** writes of encrypted fields follow the policy, as on Vault-only installs: 503 `ENCRYPTION_UNAVAILABLE` with `Retry-After` under `reject` (the default). A tenant whose Vault key the process already holds (cached in the process-wide key maps for up to 15 minutes) keeps reading and writing. Reads of a cold tenant answer 503 for any value still sealed with its Vault key, never ciphertext; values sealed with the derived key still open.
- **Vault up, tenant has no Vault key yet** (every tenant that only ever wrote with the derived key, including tenants created between #11616 and the #11793 hotfix): the first write that sets an encrypted field creates the tenant's Vault key and re-seals every encrypted column of that row with it. A write that changes only unencrypted columns leaves derived-sealed values as they are.
- **Public sign-in routes** (signup, onboarding start, staff password reset, portal login) answer their generic error during an outage for a cold tenant, the same for existing and unknown addresses. Before, they succeeded through the derived key.
- **Vault recovers without a restart:** the first write after recovery is sealed with the Vault key. A process no longer keeps writing with a derived key it cached during the outage (#11704).

**Who is affected.**
- Vault + env fallback key installs (startup mode `vault+env-fallback`). They relied on the derived key to keep writing through a Vault outage; long outages now refuse writes for tenants whose key the process does not hold.
- `VAULT_ADDR` set with an empty `VAULT_TOKEN`. Before, the runtime silently ran on the derived key (mode `env-key`) while `mercato init` refused the configuration. Now it fails closed: with a fallback key the mode is `vault+env-fallback`, derived-sealed rows stay readable and no write key exists (503 under `reject`, plaintext under `plaintext`); without one no key is available at all. No `Retry-After` is sent, because retrying cannot help. The startup line reports `Configuration error: VAULT_ADDR is set, VAULT_TOKEN is empty.` and names only the variables, never their values. Fix: set `VAULT_TOKEN`, or unset `VAULT_ADDR` to run on the env key alone, then restart.
- Docker Compose (`docker-compose.fullapp.yml`, the starter and the create-app template copy) now refuses to start with `VAULT_ADDR` set and `VAULT_TOKEN` empty, under either policy: `VAULT_ADDR is set but VAULT_TOKEN is empty; set VAULT_TOKEN or unset VAULT_ADDR`. The default Compose setup (fallback key, no Vault variables) is unchanged.
- Tokens without `create` on the tenant-key path. They never needed it before, because the derived key was always "found". Now every tenant without a Vault key answers 503 on its first encrypted write while Vault is healthy, until the token is fixed.
- Expired, revoked or denied tokens (401/403), a `VAULT_KV_PATH` that points at no KV v2 route (`bad_route`), and rate limiting (429): Vault now counts each as unavailable. The KMS stops sending requests for `VAULT_RECOVERY_COOLDOWN_MS` (30 s by default), logs a distinct reason (`VAULT_READ_DENIED`, `VAULT_READ_BAD_ROUTE`, `VAULT_REQUEST_FAILED`), creates no key, and writes follow the policy. On Vault-only installs the KMS then reports unhealthy, so ops CLIs that abort on an unhealthy KMS also abort on a denied token. If you repair the policy for the same token, requests can resume after the cooldown. If you replace an expired or revoked token, update `VAULT_TOKEN` and restart the affected processes so their Vault clients load it. Before, a 403 counted as healthy, so a cold Vault-only read could return ciphertext and Vault + fallback writes ran on the derived key.
- A tenant key that was deleted or destroyed in Vault (`key_deleted`): no new key is created, because a deleted key may be a deliberate crypto-shred, and writes follow the policy. The log says which case it is. For a soft-deleted version, `vault kv undelete` makes the key, and the data sealed with it, usable again. For a destroyed version, only the original key restored from an approved backup, if one exists, opens that data. Only a 404 that says the secret is absent creates a key.

**Before upgrading (Vault + fallback installs).**
1. Check that the token the app uses can read and create tenant keys. With the app's `VAULT_ADDR` and `VAULT_TOKEN` in your shell, run `vault token capabilities <VAULT_KV_PATH>/tenant_key_00000000-0000-0000-0000-000000000000` (for the default `VAULT_KV_PATH`: `secret/data/tenant_key_…`). The answer must include `create` and `read` (or `root`). If it does not, extend the token's policy on `<VAULT_KV_PATH>/tenant_key_*` first. `mercato init` already checks this on a fresh install, but an existing install never had to create keys at runtime.
2. After the upgrade the web server logs the same capability check once at web server start, in the `vault+env-fallback` mode. It is a boot-time snapshot and refuses nothing. If it reports that Vault was unreachable, run the manual check from step 1.
3. Decide on the policy. Under the default `reject`, a long Vault outage refuses writes for tenants whose key the process does not hold. Under `plaintext`, those writes are now stored **without encryption** (before, they were sealed with the derived key): plaintext means plaintext on every install. The startup line for `vault+env-fallback` under `plaintext` says so, and each such write logs a throttled warning. Switch to `reject`, or keep `plaintext` knowingly. Rows stored as plaintext stay plaintext until their next write with a key. They also get no lookup hash (for example `primary_email_hash`), so lookups by an encrypted field do not find them until that write.

**After upgrading.**
- Every Vault + fallback tenant without a Vault key gets one on its first encrypted write. This is safe: a key is created only after Vault answered that it is absent (never after a refusal, a missing route, a deleted key or a timeout), with check-and-set 0, so an existing key is never overwritten; when two processes create at once, both adopt the same key. Reads never create a key; a tenant without a Vault key is remembered as absent for one cooldown, so reads send at most one Vault request per cooldown per process. With Vault alone, a value still sealed for a tenant whose key the process does not hold answers 503, never the stored ciphertext, whether the key is deleted or absent (for example after the KV metadata was purged or `VAULT_KV_PATH` points at another mount), as before this release.
- Derived-sealed data stays readable (dual-key read, Phase 1) and is re-sealed under the Vault key on its next write. There is no bulk repair command. `TENANT_DATA_ENCRYPTION_OLD_KEY=<fallback secret> yarn mercato entities rotate-encryption-key --tenant <tenantId>` (dry run first) re-seals the values it covers; a real run creates the missing Vault key when it re-seals the first value, and the dry run reports `no Vault key yet, created on the real run` or `no write key available (Vault unreachable or denied)`. It does not cover every store yet: it stops on some stock encryption maps, and integration credentials keep their inner blob on the old key, so re-enter credentials saved during an outage ([#11662](https://github.com/open-mercato/open-mercato/issues/11662)). Keep the fallback secret configured until no data needs it.
- A key created by another process (a queue worker, the MCP sidecar, another replica) becomes readable in this process within one cooldown; until then such reads answer 503 with `Retry-After`.
- During a Vault outage, integration credentials cannot be saved or replaced for a tenant whose key the process does not hold (503, stored credentials unchanged, [#11585](https://github.com/open-mercato/open-mercato/issues/11585)). The same applies to API-key creation and OAuth connect.
- An MCP chat session opened during a Vault outage for such a tenant stores no session secret: its tool calls answer `ENCRYPTION_UNAVAILABLE`, and `SESSION_EXPIRED` after recovery. Reopen the chat after Vault recovers. When the tenant of the MCP server's own API key has no key in hand, every MCP call answers a transport-level 503 (`-32603`) until Vault recovers, also for sessions of other tenants.
- The derived-key banner now reads `Env fallback tenant encryption key in use for reading only (Vault unavailable or has no key for a tenant)`, and the startup line for `vault+env-fallback` marks the env fallback key as read-only. Under `plaintext` it adds a line saying that encrypted fields are stored without encryption while Vault is unavailable.
- Rolling deploy: replicas still on the previous release may keep writing with the derived key until their cached key expires (up to 15 minutes); the upgraded ones read those rows.

**Rollback.** Reverting this release restores derived-key writes during Vault outages. Data written meanwhile stays readable, because dual-key read (Phase 1) remains. Vault keys created by this release stay in Vault and are preferred by the previous release's lookup. Rows stored as plaintext under `plaintext` stay plaintext until their next write with a key, under any version. The Compose refusal of `VAULT_ADDR` without `VAULT_TOKEN` goes away with the revert.

**Module authors.**
- Write through the DI encryption service using `requireWriteDek()` or `getWriteDek()`. Outside the app container, use `resolveWriteDek(kms, …)` with a KMS that implements the strict `resolveTenantWriteDek` contract below. The helper uses the legacy getters on custom clients that lack this method.
- The deprecated key getters (`TenantDataEncryptionService.getDek()`/`createDek()`, `KmsService.getTenantDek()`/`createTenantDek()`) keep the legacy selection, Vault key else derived key, until their removal (not before 0.14.0). So do a subclass that overrides `getDek()` and a replacement `tenantEncryptionService` that implements only `getDek`/`createDek`: during a Vault outage they may still write with the derived key and do not get this guarantee until they migrate. When a legacy getter hands out the derived key while Vault is configured, the process logs one warning: `A deprecated tenant key getter returned the env fallback key while Vault is configured`.
- `VaultKmsErrorCode` (`@open-mercato/kms-driver-vault`) gains `bad_route` and `key_deleted`; an exhaustive `switch` needs new cases or a default branch. `VaultKmsClient.resolveTenantWriteDek(tenantId, { createIfMissing })` is new. Under `OM_KMS_DRIVER=open-mercato/vault` a 404 for a missing route throws `bad_route` (503) instead of returning no key and attempting a write.
- A custom `KmsService` that implements `resolveTenantWriteDek` switches the encryption service to strict write keys: it MUST NOT return the env-derived key, MUST throw for a refused or failed lookup, and returns `null` only when no key exists.
- Pass the DI `tenantEncryptionService` to `createCredentialsService(em, encryptionService)` and `createSessionApiKey(…, { encryptionService })`, so saves use the process-wide key maps. Without it the credentials service resolves the service from the entity manager, and a session secret takes its key from the `kms` option or a KMS built for the call.
- `isVaultAddressConfigured()` (`@open-mercato/shared/lib/encryption/kms`) is the shared "Vault configured" test (a non-empty `VAULT_ADDR`).

<a id="kms-unavailable-phase2-policy"></a>

## Tenant data encryption: no silent plaintext when no key is available

Phase 2 of `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md`. No database migration.

**Behaviour change.** With tenant data encryption on and no usable tenant key (Vault unreachable, sealed or refusing the token, or no key configured), a write of an encrypted field used to store the value in plaintext. It is now refused: CRUD routes answer `503` with `code: ENCRYPTION_UNAVAILABLE` and, while Vault is configured but down, `Retry-After`. Commands are refused before their handler runs, so nothing is written. A tenant whose key is already cached keeps working during an outage. Reads with no cached key answer `503` instead of returning ciphertext, for any read that finds a value still sealed (detail routes and ORM loads included), under either policy; a signed-in staff session keeps working and each page shows its own error. Rows with no tenant and ops CLIs that already abort when the KMS is unhealthy are unchanged. Public sign-in routes keep a generic error: staff login, staff password reset, customer portal login and customer signup answer 500 `{ ok: false, error }` with the generic sign-in message and no `code` (never 503 `ENCRYPTION_UNAVAILABLE`); signup now uses that shared message instead of its own. Onboarding start keeps its own generic 500. Under a selected driver with a cold tenant key, staff login, portal login, staff reset and onboarding start still answer an existing account differently from an unknown one (documented residual). Search (`/api/search`, `/api/search/global`) answers 503 with no partial results when any strategy or visibility filter lacks a key. The action log, user e-mail resolution, the interactions list, the people and companies exclusion filters, the timesheets support filter and customer AI citations answer 503 instead of ciphertext or a silently changed result. A user-backed API key whose tenant key is unavailable gets the retryable 503 instead of 401. The index rebuild CLI keeps a record whose key is unavailable, indexes no search tokens for it and counts it in its summary.

**Who is affected:** installs that run with encryption on but no key (they now fail at `mercato init` and refuse writes), Vault installs during an outage (writes for tenants with no cached key are refused instead of landing in plaintext), and installs that select a KMS driver (a driver outage now refuses reads with no cached key as well).

**Operators.**
- To keep the old behaviour temporarily, set `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` on every process (web, workers, scheduler, CLI). It does not apply to a selected `OM_KMS_DRIVER`. Compose files forward the variable.
- `mercato init` now checks the key source before migrating (and before dropping with `--reinstall`): Vault health, token and the `read`/`create` capabilities on `<VAULT_KV_PATH>/tenant_key_*`, or a configured key. A failure exits 78 under `reject` and warns under `plaintext`. `init --skip-if-initialized` on an initialized database still exits 0.
- Every process prints one startup line with the KMS mode (`vault`, `vault+env-fallback`, `env-key`, `none`, `driver:<id>`) and the policy.
- Fresh installs: when `.env` was copied from `.env.example`, `mercato init`, `yarn setup` and `yarn dev` write a generated key into the empty `TENANT_DATA_ENCRYPTION_FALLBACK_KEY=` line, but only outside production, with no Vault, no `OM_KMS_DRIVER`, no `ALLOW_DERIVED_KMS_FALLBACK=true`, and a database with no tenant. This is the one exception to "an existing `.env` is never modified". On a database that already holds data, set the key the data was written with.
- A quoted empty key (`KEY=""` or `KEY=''`) is not filled; `init` exits 78 and asks for an unquoted empty line. A defined but blank `OM_KMS_DRIVER` blocks the fill and `init` exits 78 with the driver configuration error.
- `yarn dev:greenfield` and standalone `yarn setup --reinstall` on a keyless database that holds tenant data stop at the encryption preflight with nothing written or dropped: set the key in the app `.env` and run again. `yarn reinstall` and `mercato init --reinstall` fill the key before the drop. The launchers re-read the app `.env` after every `initialize` stage, so a filled key reaches the server; a key already in the environment is never replaced.
- Monorepo: `turbo.json` now passes `TENANT_DATA_ENCRYPTION*`, `VAULT_*`, `OM_KMS_*`, `OM_ENCRYPTION_*`, `ALLOW_DERIVED_KMS_FALLBACK` and `LOOKUP_HASH_PEPPER` to `initialize`, `reinstall` and `db:migrate`. If your shell or CI sets a key that differs from `apps/mercato/.env`, `init` now uses the shell value, the same one the server uses.
- `yarn dev:ephemeral` uses a generated in-memory key when the developer `.env` has none and never writes that file. The devcontainer keeps `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, `TENANT_DATA_ENCRYPTION_KEY` and `LOOKUP_HASH_PEPPER` across rebuilds; set the key in `.env`, not `.env.local`.
- Customer signup's `customer_accounts.user.created` subscribers run in a worker outside the write-key pin; during an outage under `reject` they fail after the 202 and follow the queue's retry.
- Background jobs that write encrypted data in a process that does not hold the tenant's Vault key fail during an outage and follow the queue's retry; a short outage can exhaust it. With Vault+fallback this is new in Phase 3, because writes no longer fall back to the derived key. Channel outbound delivery is the exception (#11842): it retries a key outage every 60 s for up to an hour, then gives up and the message stays `pending`.
- Custom API routes that let the error escape answer `503` with the untranslated message key and no `Retry-After` (the API dispatcher does not forward error headers).
- Clearing an encrypted value (an empty string, `{}` or `[]`) needs no key, so erasing integration credentials or disconnecting OAuth still works during an outage.
- First-tenant setup (`mercato init`, onboarding verification) provisions the tenant key before it writes anything. With no usable key under `reject` it throws `ENCRYPTION_UNAVAILABLE` and leaves no tenant, organization or user row; onboarding redirects to its error page as before and can be retried after the key store recovers.

**Module authors.**
- New encrypt paths MUST call `tenantEncryptionService.requireWriteDek(keyId)` instead of skipping on `isEnabled()`. It returns the key, `null` when the value may be stored as is (encryption off, or `plaintext` policy), or throws `EncryptionUnavailableError` (from `@open-mercato/shared/lib/encryption/encryptionUnavailableError`). A repository test fails on new `isEnabled()` gates in front of encrypt paths.
- A replacement `tenantEncryptionService` registered in DI does not need the Phase 2 methods. Without `requireWriteDek`, `runWithPinnedWriteDek`, `resolveWriteDecision` and `sealWithWriteDecision`, writes go through the `serviceKeys.ts` bridge: it takes the key from `getWriteDek`/`getDek`, provisions with `createDek` when that returns nothing, counts a throw as no key, and then follows the policy (`reject` → 503, `plaintext` → stored with a warning; secrets and a selected KMS driver always refuse). Limitations of the bridge: no write-key pin, so an outage that starts inside an operation can leave it partly written; under `reject` with no key an edit of an unrelated column on a row with encrypted fields is refused; a replacement without `getEncryptedFieldNames` gets no subscriber pre-check. Reads of a `getDek`-only replacement follow the key cache like the built-in service. The bridge stays until `getDek` is removed (not before 0.14.0); implement the four methods to get the full behaviour.
- `TenantDataEncryptionService` accepts an optional `strictProvider: true` constructor option. Only key rotation sets it (both `rotate-encryption-key` commands): a KMS error keeps its message and the service never writes plaintext under any policy. A service built with `opts.kms` alone follows the policy like any other.
- Read paths that catch decrypt errors MUST rethrow `EncryptionUnavailableError` (`isEncryptionUnavailableError`) and keep their own handling only for other errors, so the request answers 503 instead of returning ciphertext or a silently changed result. This applies to catches around `findWithDecryption`, `decryptEntityPayload` and search `filterResults` hooks.
- `KmsService` gains an optional `readKeyListingIsComplete` (set by the selected-driver host, forwarded by wrappers). Integration credentials that no key opens under a driver that lists read keys but has no key cache are now reported as `undecryptable` (re-enter them) instead of `no-dek`.
- Commands run with `auth: null` (workers, subscribers, CLIs) should set `ctx.tenantId` (new, optional on `CommandRuntimeContext`) or `organizationScope.tenantId`, so the command takes and pins the tenant key; without either the bus warns once per command id. The audit entry of such a command is now written under that tenant instead of tenant-less.
- Code that runs a command inside its own transaction lifetime must hold the write-key pin around it (`runWithPinnedWriteDek`).
- `CrudHttpError` accepts an optional `headers` option; `makeCrudRoute` forwards them.

<a id="kms-unavailable-phase1-dual-key-read"></a>

## Tenant data encryption: every read key opens stored data; unreadable credentials raise instead of `{}`

Phase 1 of `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md`. No migration. With Vault and `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` both configured, values sealed with the fallback-derived key during a Vault outage are readable again after recovery and are re-sealed under the current key on their next write. Write-key selection is unchanged in this release.

**Integration credentials (behaviour change).** `IntegrationCredentialsService.getRaw`, `resolve` and `saveField` throw `CredentialsEncryptionUnavailableError` where they returned `{}` for a sealed blob no key opens. Reason `undecryptable`: the current key was available but does not open the blob (changed or wrong key). Reason `no-dek`: the current key is unavailable, for example during a Vault outage (503).

- Admins: when the credentials form loads empty, re-enter every secret and save the full set. A save that is not a full replacement (a masked or unchanged secret, an empty payload, or a missing required field) answers `409 CREDENTIALS_UNDECRYPTABLE` and leaves the stored blob unchanged. `GET /api/integrations/:id/credentials` returns an additional boolean `storedCredentialsUnreadable`: true when credentials are stored but no available key opens them.
- Adapter and module authors: catch `CredentialsEncryptionUnavailableError` (or `isCredentialsUndecryptableError`) where you treated `{}` as "not configured". Code that loops over several tenants must catch per tenant; the shipping-carrier and inbound webhook endpoints now skip and report such a tenant. The inbound webhook endpoint and the shipping-carrier webhook answer `503` with `Retry-After` when no config verifies and one was skipped because its key is unavailable (`no-dek`), so the sender retries after the outage.
- Presets and setup code: use `inspectStoredCredentials(service, integrationId, scope, { via: 'getRaw' })` and write only when `state === 'absent'`. Presets that read before saving (`tillio`, `sync-shopify`) no longer overwrite unreadable credentials, also under `--force`; presets that save directly under `--force` still replace them.
- Integration health checks record such an integration as `unhealthy` (the scheduled probe keeps checking the others; the manual check answers `503` during a key outage). `GET /api/payment_gateways/providers` and `/providers/{providerKey}` report a gateway whose credentials no key opens as `missing_credentials` and answer `503` (code `payment_gateway_credentials_unavailable`) during a key outage; `paymentGatewayDescriptorService.listResolved`/`getResolved` throw `CrudHttpError` 503 then. `GET /api/gateway_autopay/return` answers `503` with `Retry-After: 30` during a key outage; the S3 signed upload answers `503` and releases its quota reservation, so the client requests a new signed upload. The `storage-s3` upload, download, list, signed-url and delete routes answer `503` with `Retry-After: 30` during a key outage and `409` (code `CREDENTIALS_UNDECRYPTABLE`) when no key opens the credentials and `409` (code `CREDENTIALS_SEALED_WHILE_DISABLED`) when they were sealed while encryption was on and it is now off. Other consumers that now receive the error instead of `{}`: payment gateway and shipping services, system e-mail, data sync, the other `storage-s3` consumers and the `gus-regon` and `sync-akeneo` routes, webhook integration settings, the agent-orchestrator OTel export, the CRUD-form outbox, the Discord interactions worker and the `tillio` readers.

**Other readers.** API-key session secrets, `mercato entities decrypt-database` (and `--check`) and the encryption preflight script try every read key. `findSessionApiKeyWithSecret` returns `null` instead of throwing when the key lookup throws. In Vault+fallback mode the query-index search guard now skips tokenizing the fields of a row that stay sealed, and the `search_text` aggregate together with any sealed field that feeds it (the tokens of the last healthy write are kept, also for a field no key ever opens, until that field is cleared or re-entered); run `yarn mercato query_index reindex` after an outage to restore search tokens for records written meanwhile.

**Before enabling `OM_KMS_DRIVER` (operators).** Values sealed with the fallback-derived key during a Vault outage are readable only in Vault+fallback mode. The explicit driver (`OM_KMS_DRIVER=open-mercato/vault`) never reads the fallback key. Back up the database and keep writers paused. With the tenant's Vault key available and the driver still unset, inject the fallback secret as `TENANT_DATA_ENCRYPTION_OLD_KEY` and run `yarn mercato entities rotate-encryption-key --dry-run` first. Use `--tenant <tenantId>` for isolated tenant repairs, or pass `--include-system` on an unscoped run to also rotate declared system-scoped records alongside tenants that share the previous root. The command also covers both credential layers, standalone custom fields and tenant-scoped session and web-search secrets. Address reported missing maps before rerunning rotation. Use the printed reindex commands, and retain the previous key until you complete the checks under "Selecting a KMS driver explicitly".

**Deprecated key getters (module authors).** `TenantDataEncryptionService.getDek()` and `createDek()` are `@deprecated`; the `KmsService.getTenantDek()`/`createTenantDek()` members are marked "do not call directly". All keep today's results until at least 0.14.0. Decrypt with `getReadDeks(keyId)` (or `resolveReadDeks(kms, keyId)`), trying each key in order; choose the key a write seals under with `getWriteDek(keyId)` (or `resolveWriteDek(kms, keyId, { createIfMissing })`). A custom `KmsService` may add the optional `getTenantReadDeks(tenantId)` to offer more read keys; without it only `getTenantDek` is used. A KMS that adds it should also implement `getCachedTenantDek(tenantId)`: integration credentials report a blob no key opens as `undecryptable` (re-enter in the form) only when that method returns the current key, and as `no-dek` (503) otherwise. `resolveTenantWriteDek` is consulted only by the `resolveWriteDek(kms, …)` helper in this release; `getWriteDek` keeps the legacy selection until the strict write resolver ships. New additive members: `TenantDataEncryptionService.getCurrentReadDek(keyId)` (the first read key, without listing the others), the `DecryptStatus` type and optional `status` arguments on `decryptEntityPayload`, `decryptIndexDocForSearch`, `decryptIndexDocCustomFields` and `DecryptCustomFieldOptions`. A replacement encryption service registered in DI should implement `getReadDeks` and `getWriteDek` (optionally `getCurrentReadDek`). One that only implements the deprecated `getDek()` keeps working until at least 0.14.0: custom-field, custom-entity, audit-log, contact-lookup, lookup-rehash and web-search secret paths fall back to that single key, so they cannot open values sealed under any other key. Saving web-search adapter settings fails when the enabled service has neither `getWriteDek` nor `getDek` (the secret was stored in plaintext before). A subclass that overrides `getDek()` is still used by entity-field encryption and decryption and by `getReadDeks()`, `getWriteDek()` and `getCurrentReadDek()`.

<a id="fail-closed-read-scope-audit-logs"></a>

## Audit-log reads take a required `ReadScope`; `list` / `count` deprecated

The audit-log services gain scoped read methods that require a branded `ReadScope` (`@open-mercato/shared/lib/auth/readScope`). A missing or empty scope can no longer read as "no restriction". Spec: `.ai/specs/2026-11-23-fail-closed-service-read-scope.md`. No database migration or configuration change is required.

- **New methods.** `ActionLogService.listScoped(scope, filters)`, `ActionLogService.countScoped(scope, filters)` and `AccessLogService.listScoped(scope, filters)`. The filter types `ActionLogScopedFilters` and `AccessLogScopedFilters` (exported from `@open-mercato/core/modules/audit_logs/data/validators`, together with `actionLogListQuerySchema`) no longer accept `tenantId`, `organizationId` or `organizationIds`. A `none` scope returns an empty page (or `0`) without querying.
- **Deprecated.** `ActionLogService.list` / `count` and `AccessLogService.list` keep their signature and behavior; they are removed no earlier than 0.13.0.

  ```ts
  // Before
  await actionLogService.list({ tenantId, organizationId, resourceKind: 'sales.order', resourceId })

  // After: request handlers
  import { resolveReadScope } from '@open-mercato/core/modules/directory/utils/readScope'
  const { scope } = await resolveReadScope({ container, auth, request: req, requestedOrganizationId })
  await actionLogService.listScoped(scope, { resourceKind: 'sales.order', resourceId })

  // After: a read that follows a record you already authorized
  import { recordReadScope } from '@open-mercato/shared/lib/auth/readScope'
  await actionLogService.listScoped(recordReadScope({ tenantId: order.tenantId, organizationId: order.organizationId }), { resourceKind: 'sales.order', resourceId: order.id })

  // After: workers and CLI (no request principal)
  import { systemScope } from '@open-mercato/shared/lib/auth/readScope'
  await actionLogService.listScoped(systemScope({ tenantId }), { resourceKind: 'sales.order' })
  ```

- **Access log, explicitly empty organization scope (D2).** `GET /api/audit_logs/audit-logs/access` now answers `200` with an empty page (`items: []`, `total: 0`) for an unrestricted caller whose organization scope is explicitly empty: a user whose home organization no longer exists (it used to see rows of that organization, or of any organization named in `?organizationId=`), or a user with no home organization and a malformed organization cookie (it used to see rows of every organization of the tenant). `actions` and `actions/export` already answer `403` for both.
  - Action for operators: give users whose home organization was deleted a live home organization (or repair the user record) so their audit reads work again.
  - Action for integrators: an empty `access` page for such a principal is expected; do not treat it as an outage. Status codes, parameters and response fields are unchanged.
- **Apps that replace the services in DI.** The three audit-log routes, the customers deal stage fallback and the warranty replacement-order undo check read through a bridge (`@open-mercato/core/modules/audit_logs/lib/readScopeBridge`). A registered `actionLogService` / `accessLogService` without `listScoped` keeps working: the bridge maps the scope onto the deprecated `list` (an empty page for `none`) and logs one warning per process. Add `listScoped` / `countScoped` before `list` is removed. Sales document history still calls the deprecated `list`.
- **Apps that subclass the services.** A subclass that overrides `list` without overriding `listScoped` keeps its override: the bridge detects it, calls `list` and logs one warning per process. The same holds for an `ActionLogService` subclass that overrides only `count`: the deprecated `list` still takes its total from `this.count(...)`. `ActionLogService.listByCorrelationKeys` keeps calling `list` when `list` or `count` is overridden. Move that logic to `listScoped` / `countScoped` before the removal.

## Message attachment participant access control (#11545)

Attachments owned by or assigned to `messages:message` now enforce the `messages.message-attachments` owner access resolver across all attachment routes (`/api/attachments/file/:id`, `/api/attachments/image/:id/...`, `/api/attachments`, `/api/attachments/library`, `/api/attachments/library/:id`, `/api/attachments/transfer`, `/api/attachments/structure/:id`) and direct readers (`ai_assistant`, `messages` link helpers). Previously, any authenticated same-organization user with an attachment UUID could download or inspect another user's private internal message attachment.

- **Who keeps access:** Message senders and active (non-deleted) recipients can read, render, and list metadata for their message attachments; only the sender can delete or reassign them. Explicitly `public` messages on external communication-channel threads remain readable to operators holding `messages.view` with channel access.
- **Who loses access:** Same-organization non-participants (including users with `attachments.view`, `attachments.manage`, `messages.manage`, or superadmin status) now receive `404` on direct file/detail requests and no longer see others' message attachments in library or record listings.
- **Client & operator action:** Run database migrations (`yarn db:migrate`) so `Migration20261202120000_attachments` backfills durable `access_resolver_requirements` on existing partitions holding message attachments, and regenerate registrations (`yarn build:packages && yarn generate`). Clients that pre-upload files before calling `POST /api/messages` should upload under `entityId: "attachments:library"` (matching the message composer) rather than a synthetic nonexistent `messages:message` record ID.

See [Message Attachment Participant Access Control](.ai/specs/2026-12-02-messages-attachment-access-control.md#migration--backward-compatibility).

## Staff message leave decisions enforce native permissions (#8884)

Approving or rejecting leave through message actions now requires the same
`staff.leave_requests.manage` permission as the native staff API. Having
`messages.actions` alone no longer permits a leave decision. Clients should handle
the existing 403 response and leave decisions to authorized managers. Operators
should review scoped role/user grants and grant the existing staff feature only to
intended decision makers. Custom roles and wildcard managers retain native RBAC
semantics; API keys use their own effective permissions rather than their owner’s
identity. No wire shape, schema or credential migration is required. Prior
unauthorized decisions are not undone automatically; audit historical approvals
and rejections as appropriate. See the [compatibility spec](.ai/specs/2026-11-06-staff-message-decision-authorization-8884.md).

## Rate limiting fails closed (checkout pay links)

**Behaviour change (`checkout`, Phase A pay links).** A checkout route whose rate
limit is declared `fail-closed` now answers `503` when no `rateLimiterService` is
registered, instead of logging an error and serving the request unthrottled. This
affects `POST /api/checkout/pay/[slug]/submit` and
`POST /api/checkout/pay/[slug]/verify-password`. Fail-open reads
(`GET /api/checkout/pay/[slug]` and the transaction status read) keep skipping the
check. A limiter that is registered but cannot decide already answered `503` under
`fail-closed`; that is unchanged.

The service is not registered when the `RATE_LIMIT_*` configuration is invalid, so a
deployment with a broken rate-limit configuration now rejects pay-link payments and
password checks until the configuration is fixed. The error log
"Rate limiter service is not registered — check RATE_LIMIT_* configuration" names the
cause. A deployment that disables rate limiting on purpose (`RATE_LIMIT_ENABLED=false`)
keeps serving these routes, even when another `RATE_LIMIT_*` setting such as
`RATE_LIMIT_STRATEGY` is invalid. `@open-mercato/shared/lib/ratelimit/config` gains
`readRateLimitEnabled()`, which reads that switch without validating the rest.

**Action:** before upgrading, check that the app boots with a valid `RATE_LIMIT_*`
configuration and registers `rateLimiterService` (the default memory strategy needs
no extra setup).

<a id="ai-grounded-answer-sources"></a>

## AI chat sources are grounded in what the answer presents

The in-app AI chat now shows under an answer only the records the model declared with the new `meta.cite_sources` tool that a tool returned in the same turn (**Sources**), plus a collapsed **Records read (N)** list of everything read, which is also the fallback when nothing is declared. Spec: `.ai/specs/2026-12-03-ai-answer-sources-from-record-reads.md`. No database migration.

- **Opting in.** An agent gets grounded sources when its `allowedTools` lists `meta.cite_sources` and at least one tool tagged `citations`. The first-party customers and catalog agents (plus the warranty, inbox, staff and EUDR tools) are opted in. `AiAgentDefinition.citations?: { enabled?, stopAfterDeclaration? }` is a new optional field; `enabled: false` keeps the previous behaviour.
- **`emitCitations` callers.** Signature and return value are unchanged. In an opted-in chat turn, a tool tagged `citations` now registers candidates instead of enqueueing a Sources part, so its records move from "always shown" to "Records read unless declared". Tools that are not tagged, and every non-chat surface (MCP, `/tools/execute`), keep enqueueing the per-call part. The new `{ candidatesOnly: true }` option skips that legacy part entirely.
- **Payloads.** `AiCitationsPartPayload` gains optional `read` and `readTotal`; run citations may carry a boolean `cited`; `McpToolContext` gains optional `citationCandidates`. The SSE stream gains one `data-ai-citations` chunk per turn; older clients ignore it. The component id `ai_assistant:citations` is unchanged.
- **UI.** `mergeConsecutiveCitationParts` is deprecated in favour of `collectMessageCitations`; the alias now merges every citations part of a message (not only consecutive ones) and moves the block after the other parts.
- **Prompts.** Remove "sources are shown / cite with [1]" sentences from custom agent prompts that allow `meta.cite_sources`; the runtime injects that guidance.
- **Rollback.** After reverting, stored turns with declared sources show only those; fallback-only turns show no Sources block (the data is still stored).

## CRM company hierarchy (#7700)

Run `yarn db:migrate`. The customers migration adds a nullable `customer_companies.parent_company_id` (foreign key to `customer_entities`, `ON DELETE RESTRICT`) and an index on `(parent_company_id, tenant_id, organization_id)`. Existing companies start as roots.

- The companies API accepts an optional `parentCompanyId` on create and update (`null` clears it). The parent must be a company in the same organization. Self-parenting and more than 32 ancestors return 400, an unknown parent returns 404, and a cycle returns 409 with code `company_hierarchy_conflict`, all with `fieldErrors.parentCompanyId`.
- Hierarchy writes and company deletes in one organization are serialized. A request that waits more than 5 seconds for that lock returns 409 `company_hierarchy_conflict` and can be retried.
- List items gain `parent_company_id` and `is_active`, and the list accepts `?parentCompanyId=` to return direct children. Company detail responses gain `profile.parentCompanyId`, `parentCompanyId` and `parentCompany`.
- New endpoint `GET /api/customers/companies/{id}/hierarchy` returns the ancestors and a page of direct children.
- Deleting a company that still has child companies returns the existing 422 `COMPANY_HAS_DEPENDENTS`, now listing the child companies.
- The exported `COMPANY_DETAIL_TAB_IDS` and `CompanyTabId` gain `'hierarchy'`; code that switches exhaustively over company tab ids needs the new case.

To roll back, redeploy the previous version and keep the migration; older versions ignore the new column.

<a id="security-scope-precedence-10604"></a>

## MFA enforcement and sudo precedence: narrower scopes can only tighten (#10604)

Enterprise `security` changes who may write tenant-wide settings and how overlapping scopes combine. No database migration is required.

- **Tenant-wide writes need tenant-wide authority.** Creating, updating, moving to, or deleting a `tenant`-scope MFA enforcement policy (`/api/security/enforcement`) now requires a super admin or an administrator whose ACL is not restricted to a subset of organizations (`organizations: null` or `__all__`); otherwise the route returns `403`. The same rule applies to sudo configurations with no `organizationId` (`/api/security/sudo/configs`): an organization-restricted administrator can only create, edit or delete configurations for organizations in its ACL. `SudoAuthScope` gains an optional `allowedOrganizationIds`; the sudo config commands fill it from `rbacService.loadAcl`, so command containers must resolve `rbacService`.
- **MFA enforcement combines scopes instead of taking the first match.** MFA is enforced when any applicable platform, tenant or organisation policy enforces it, so an organisation policy with `isEnforced: false` no longer exempts an organisation from a tenant mandate, and a tenant policy no longer opts out of a platform mandate. Allowed methods narrow from the broadest enforced list (a narrower list that shares no method with it is ignored), and the strictest deadline wins, where an enforced policy without a deadline means "enforce now". `getEffectivePolicyForUser`, `isEnforced` and `checkUserCompliance` all follow this rule. Tenants that relied on an organisation-level exemption will see MFA enforced for that organisation after upgrading; remove or relax the broader policy instead.
- **Sudo protection.** A disabled organisation or tenant sudo configuration no longer turns off step-up when a broader, administrator-created configuration for the same target is enabled, and an enabled narrower configuration can no longer weaken it: the strongest challenge method (`mfa` > `auto` > `password`) and the shortest TTL across every applicable enabled administrator configuration apply. `SudoProtectionResolution` gains an optional `ttlSeconds` (the effective TTL). Disabling or relaxing a developer-default target at tenant or organisation level still works as before.
- **MFA compliance listing follows organization scope.** `GET /api/security/users/mfa/compliance` lists only users of the organizations in an organization-restricted administrator's ACL. `MfaAdminAuthScope` gains an optional `allowedOrganizationIds`.

<a id="sso-domain-ownership-10684"></a>

## Enterprise SSO email domains require DNS ownership proof (#10684)

**Security behavior change, enforced by default.** An SSO email domain now routes users to an identity provider only after the configuration's organization proves control of it with a DNS TXT record. Previously any tenant administrator could list `victimcorp.com`, activate a configuration pointing at their own IdP, and capture the login page for every `@victimcorp.com` user (and block the real owner's activation with `409`). Spec: `.ai/specs/enterprise/2026-11-26-sso-verified-email-domains.md`.

What changes with enforcement on (the default, `OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION` empty):

- New table `sso_domain_proofs` (migration `Migration20261202110000_sso_domain_proofs`). Existing domains start **unverified**; nothing is auto-verified.
- `POST /api/sso/config/:id/activate` refuses a configuration without at least one verified domain (`400`, `sso.errors.noVerifiedDomainForActivation`). Already active configurations stay active but do not route until a domain is verified.
- Adding a domain no longer fails with `409 sso.errors.domainClaimed` when another active configuration lists it; exclusivity moved to the verified claim (one per domain per deployment, enforced by a partial unique index). Deactivation keeps verified claims; removing a domain or deleting the configuration releases them.
- `POST /api/sso/hrd` accepts the optional `tenantId` the login page already sends, answers `hasSso: true` only for an active configuration that owns the verified claim (and belongs to the selected tenant), and adds a short-lived signed `handoff`. The response shape is otherwise unchanged; an email whose domain is unverified or claimed by another tenant now gets `hasSso: false`.
- `GET /api/sso/initiate` requires `handoff` (the bundled login widget sends it). The OIDC callback rechecks that the bound domain is still verified and the configuration active. Direct links to `/api/sso/initiate?configId=...` stop working; same-origin browser clients that call HRD first can set `OM_SSO_LEGACY_INITIATION=true` temporarily (HRD then sets an HttpOnly binding cookie). The bridge is default-off and is planned for removal one minor release after this change.
- The login page no longer hides the password, remember-me and forgot-password controls when SSO is available; SSO is offered as a separate **Continue with SSO** action. `POST /api/auth/login` is unchanged (the stored `ssoRequired` flag is still not enforced by the built-in password handler).
- New admin APIs: `GET /api/sso/config/:id/domains` now also returns `verification` and `ownershipEnforced`; `POST /api/sso/config/:id/domains/challenge`, `POST /api/sso/config/:id/domains/verify`, and super-admin-only `POST /api/sso/domains/release` (`{ domain, reason }`). New events: `sso.domain.challenge_issued`, `sso.domain.verified`, `sso.domain.released`.

**Before upgrading an installation that uses SSO:**

1. Inventory active SSO configurations and their domains, and name an operator who can reach **Settings -> Single Sign-On** without SSO (a local password account, or another tested recovery route). Do not upgrade an SSO-only installation without one.
2. Either upgrade with `OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION=true` set on **every** app instance (pre-cutover behavior, proof management available), verify each domain on the Domains tab, then clear the variable everywhere and restart; or accept that unverified domains stop routing at upgrade and verify them right after.
3. Migrate any client that links straight to `/api/sso/initiate?configId=...`, or set `OM_SSO_LEGACY_INITIATION=true` for the transition.

Compatibility mode (`true`) re-opens the domain-squatting exposure; keep it only for the verification window. Release owners must confirm the same steps separately for the `release/v0.9.x` and `release/v0.10.x` backports.

<a id="sso-local-mfa-7530"></a>

## Enterprise SSO logins now complete local MFA (#7530)

With the Enterprise `security` module enabled, an OIDC SSO login for an account that has an enrolled local MFA factor no longer receives a full staff session at the callback. The callback sets only a 10-minute MFA-pending `auth_token`, clears `session_token`, and redirects to `/login?mfa=sso&challengeId=<id>`; the login page shows the existing challenge panel and `POST /api/security/mfa/verify` finalizes the session, exactly as for password login. Accounts without a local factor, and deployments without the `security` module, keep the previous behavior. The callback path and its normal success redirect are unchanged.

New, additive surfaces:

- `GET /api/security/mfa/challenge?challengeId=` (MFA-pending token only) returns the methods of an outstanding login challenge.
- `MfaVerificationService.describeChallenge(challengeId, { userId })` and the DI service `loginMfaAdmissionService` (`admit(identity, { source })`), the single MFA admission decision now shared by the `auth/login` interceptor and the SSO callback.
- `SsoConfig.mfaAssuranceAcrValues` / `mfaAssuranceAmrValues` (migration `Migration20261202100000_sso_mfa_assurance`, default empty). When set, the local challenge is skipped only if the verified ID token's `acr` is one of the accepted values and its `amr` contains every required value. Configure them in the SSO config **General** tab if your IdP already enforces MFA and you do not want a second local factor.
- `SsoService.handleOidcCallback` accepts an optional fourth `options` argument (`{ mfaAdmission }`) and may return `mfaChallenge: { challengeId }`; in that case `token` is the pending token and `sessionToken` is empty.

<a id="profile-email-change-notice-8678"></a>

## Profile email changes notify the previous address (#8678)

`PUT /api/auth/profile` already requires the current password for a real email change and revokes every session (#10543). It now also sends a notice to the previous address after the change commits, through the existing outbound email transport (`sendStaffCredentialEmail`, so superadmins use the instance provider). A delivery failure is logged and reported to telemetry with a sanitized error; the committed change still returns 200.

Accounts without a local password (SSO-provisioned users) now receive 403 with a message pointing them to their identity provider or administrator when they try to change their email or set a password from the profile form, instead of 400 "Current password is incorrect". Clients that branched on the 400 for such users should handle 403. Administrator edits through `auth.users.update` are unchanged. No database migration or configuration change is required; keep an outbound email transport configured to deliver the notice.

<a id="instigator-audit-10599"></a>

## Instigator audit chain is self-only without `audit_logs.view_tenant` (#10599)

`GET /api/agent_orchestrator/audit/by-instigator/:humanUserId` now returns 403 when the caller asks for another user's chain without `audit_logs.view_tenant` in every organization the read covers (wildcard grants count; a tenant-wide read needs a grant that is not organization-restricted). Reading your own chain still needs only `agent_orchestrator.identity.read`. This is the rule the audit_logs module already applies to other actors' entries. The default `employee` role holds only `audit_logs.view_self`, so it can no longer read other users' trails. No database migration is required.

<a id="agent-auto-approval-risk-10605"></a>

## Agent auto-approval reads action risk from the server, not the agent (#10605)

The agent auto-approval risk ceiling no longer trusts the `risk` an agent writes into its own proposal. Each action now counts at the higher of the agent's value and a server-side tier, read from the new optional `risk` field (`'low' | 'medium' | 'high'`) on `WorkflowSafeCommandDefinition` (`@open-mercato/shared/modules/workflows/safe-commands`) for the command the action type names. An action type no module declares counts as `high`. `AutoApprovalInput` gains an optional `trustedActionRisk` resolver; omitted, every action is server-undeclared. An explicit `actionRisk` now only raises the tier.

The platform's own workflow-safe commands (`catalog.products.update`, `customers.deals.update`, `customers.people.update`, `customers.companies.update`, `sales.orders.update`) declare `risk: 'medium'`, so proposals acting through them still auto-approve under the default ceiling. A caller that maps action types to commands passes the same `actionCommandMap` to `DispositionCtx` as to `executeProposal`, and the tier is read from the mapped command. Proposals whose actions have no server-side tier stop auto-approving under the default ceiling (`medium`) and go to a person. To keep unattended approval, declare `risk` on the workflow-safe commands your module registers, or raise the tenant ceiling to `high` at **Settings → Auto-approval** if that is an informed decision. No database migration is required.

## File-download routes keep their sandbox CSP; agent artifacts always download (#10615)

The app-wide `Content-Security-Policy` in `next.config.ts` replaces a CSP set by a route handler, so file routes that answer with `default-src 'none'; sandbox` lost it. `apps/mercato/next.config.ts` and the create-app template now re-declare that sandbox policy (with `nosniff`) for every shipped route that streams stored or user/agent-authored bytes, listed in `SANDBOXED_FILE_ROUTE_SOURCES`: attachments, agent artifacts, document attachments, forms submission attachments and public PDF, staff and warranty portal attachments, and the S3 download route. `GET /api/agent_orchestrator/artifacts/file/:id` now always answers with `Content-Disposition: attachment`; `?download=1` is still accepted and no longer changes anything.

Standalone apps should copy the `SANDBOXED_FILE_ROUTE_SOURCES` block into their own `next.config.ts`, and add any custom route that serves untrusted file bytes to that list. No database migration is required.

## Agent results: failures go to review, not-applicable can be routed (#9648)

`abstain_or_review` integrity rules no longer treat a failure as "not applicable". If a rule's `notApplicable` lists `tool_returned_empty` or `retrieval_empty`, a run where that tool call failed, or where the agent's context could not be assembled, is now recorded as needs review: the check is `warn`, auto-approval is held for proposal agents, and the run appears under **Needs review** in Traces. Runs whose tools genuinely returned nothing stay not applicable. Review the agents that declare these signals; no configuration change is required.

New, all additive: an optional `route: 'review'` on `notApplicable` notifies reviewers about abstentions without relabelling them; a Traces **Not applicable** tab (`filter=not-applicable`); the event `agent_orchestrator.run.failure_detected`; and two in-app notification types, `agent_orchestrator.run.not_applicable` and `agent_orchestrator.run.failure_detected`, on by default. Users who muted `agent_orchestrator.run.review_requested` receive the new types until they mute them too. Consumers of `agent_orchestrator.run.review_requested` should check `payload.kind` for `not_applicable`. An omitted `kind` still means needs review.

Review notifications for unattended runs now go only to users who hold both `agent_orchestrator.guardrail.manage` and `agent_orchestrator.trace.view`, so nobody is notified about a trace they cannot open. The default roles hold both. The notifications service's `createForFeature` accepts an optional `additionalRequiredFeatures` for this (organization-restricted fan-out only). No database migration.

## Message audit history visibility

Message action history and CSV exports now apply Messages visibility to saved snapshots and change values. Select the message's organization when reading its history. Audit rows remain visible according to audit permissions, with null snapshots and changes whenever access to the content cannot be established. The change applies to existing rows without a database migration.

## Reference resolvers receive the run principal (#11420)

`ReferenceResolverScope` (`@open-mercato/shared/lib/ai/referenceResolver`) gains an optional `principal: { userId: string | null; apiKeyId?: string | null }`: the identity the agent run's tools read as. The agent orchestrator passes it to every `agentReferenceResolver:*` it calls for the `reference_exists` integrity rule. Existing resolvers keep compiling and working unchanged.

If your resolver checks records that have per-user access rules, evaluate them for `scope.principal` and return `not_found`, with no version, for a record the principal cannot read. Otherwise the rule can tell an agent that a restricted record exists, and its version. When `principal` is absent, treat the lookup as a service call with no user. The shipped `attachments.document_section` resolver now does this: it applies the same attachment read check as the document-structure read path. No database migration or configuration change is required.

## Encryption policies are read once per scope per request (#8990)

`TenantDataEncryptionService` now loads all encryption-map rows of a scope (tenant plus organization, tenant-wide, or global) in one statement and resolves every entity's policy from them in memory, instead of one statement per entity and scope. The company list goes from 20–21 `encryption_maps` reads per request to 3, and a company update from 38–39 to 8. Policies, precedence, duplicate handling and invalidation are unchanged. A scope with more than 1,000 live map rows (a tenant-wide read on a tenant with very many organizations) falls back to one statement per entity.

Tests that fake `encryption_maps` reads by position must handle the new statement: it has no `entity_id` filter, and its parameters are `[tenantId]` for a tenant-wide scope or `[tenantId, organizationId]`. Scope rows are shared only within an owned request while its policy memo is enabled. Transactions and calls outside that request memo keep their per-entity or batched lookup. Derived request policies expire with their scope rows. No database migration or configuration change is required.

## Encryption policies stay cached across unrelated writes in a request (#8990)

An owned request can reuse its bounded encryption-policy cache across unrelated flushes. A flush that changes an `encryption_maps` row, or lacks identifiable change sets, clears that cache. EntityManager and transaction caches still expire at each flush. Committing an explicit transaction also clears the request cache so a concurrent reader that saw the pre-commit policy cannot keep using it.

Map writes through `upsertCanonicalEncryptionMap`, the encryption-map API, or `tenantEncryptionService.invalidateMap` behave as before. Custom code that changes `encryption_maps` with raw SQL and then encrypts or decrypts in the same request must call `forgetEncryptionPolicyMemo(em)` from `@open-mercato/shared/lib/encryption/policyMemo` (or `invalidateMap`) after the write, as the built-in writers do. No database migration or configuration change is required.

## Opt-in enterprise tenant RLS (#9424)

Enterprise `tenant_boundaries` adds an optional database boundary. Existing installations
remain unchanged with `OM_TENANT_RLS` absent or off. Before enabling it, follow the
[operator rollout and rollback guide](packages/enterprise/README.md#tenant-rls-operations).
The initial enforced table is `customer_entities`; other declared tables retain their
existing application scoping. This is not automatic protection for every tenant table.

Generate registries with enterprise modules enabled, provision distinct restricted runtime
and reviewed maintenance logins, and run the existing migration workflow before starting
protected traffic. Runtime connections must use PostgreSQL 16–18 with direct or session
pooling; transaction pooling is unsupported. PUBLIC TEMP and schema CREATE grants can
make an otherwise restricted login unsafe. Activation rejects unsafe grants, missing
policies and unclassified tenant tables. Configuration changes require draining work,
closing pools and restarting every app/worker process. Do not disable the adapter while
FORCE policies remain installed: roll back the exact policy migration under maintenance
authority first, after draining traffic. See the guide for the security tradeoff.

The pool-40 before/after acceptance comparison passed isolation but measured a slowdown;
review [the analysis](packages/enterprise/tests/rls/pool40-analysis.md) before rollout.

## Re-seeding sales status dictionaries keeps tenant-set colors and icons

`mercato seed:defaults`, `mercato sales seed-statuses` and the sales `seedDefaults` setup hook no longer reset the color and icon of existing order, order-line, shipment and payment status entries to the built-in defaults. On an existing entry the seed only fills a color or icon that is empty, the same rule the customers deal-loss-reason seed uses. New entries are created with the defaults as before.

Styling an admin changed before this release and that a later `seed:defaults` reverted is not restored; set it again in the status settings. No database migration, API or event change is involved.

## Inbound ingest duplicates identify the stored message (#11164)

`communication_channels.message.ingest_inbound` now fills `messageId` and `channelLinkId` on `status: 'duplicate'`, taken from the stored hub link (for the user's own sent copy, from the matched outbound link). Two optional fields are new, both set only on `duplicate`: `conversationId`, the `ExternalConversation` row id of the stored message, with the same meaning as in the `communication_channels.message.received` payload; and `existingDirection` (`'inbound' | 'outbound'`). The `created` result is unchanged. `externalConversationId` and `externalMessageId` keep their previous values in every branch. When the stored rows belong to another organization, the new ids are left out. A caller that took a present `messageId` to mean "created" must read `status` instead.

When two messages of a new conversation are ingested at the same time, the second one could lose the race on the thread mapping and was returned as `duplicate` without being linked, so `message.received` never fired for it. The command now retries that case once against the winner's mapping and returns `created`. If that retry fails with a unique violation or a transient error, or the winner's mapping can no longer be read back, it throws an error with `transient: true` instead of returning `duplicate`; any other retry failure is rethrown unchanged. The poll worker re-reads the page on its next tick and the queue retries push and webhook jobs; a history import fails its job, which can be started again. A direct caller should retry too (the test-seed `ingest-inbound` action answers with an error in that case). The retried message stays in the platform thread it was composed into: its own, unless the thread matcher found one. A reply sent from such a split thread is refused by outbound routing (`conversation_not_mapped_to_thread`), as it was before this change. When both jobs also create the conversation itself, the one that loses on `external_conversations_channel_external_uq` now throws the same transient error instead of failing permanently. Any other unique violation that is not a stored duplicate, including a mapping that holds the conversation in another organization, is still returned as `duplicate` and is now reported to telemetry as `communication_channels.ingest_unexplained_unique_violation`. No database migration or configuration change is required.

## Deals timeline view tab

The Deals area gains a fourth view, **Timeline** (`/backend/customers/deals/timeline`),
backed by the new read-only `GET /api/customers/deals/timeline` route. This is
informational; no migration or configuration is required.

- `KanbanView` and `DEALS_VIEWS` (exported from the deals `ViewTabsRow`) now include
  `'timeline'`, appended after `'map'`. The union is additive-only, so code that keys a
  `Record<KanbanView, …>` must add a `timeline` entry when it upgrades.
- Deployments that override `section:customers.deals.viewTabs` with an explicit
  `visibleViews` list keep showing exactly the views they list, so the Timeline tab stays
  hidden until `'timeline'` is added. The page route stays published either way; disable
  it through `entry.overrides.pages` if it is not wanted.
- `GET /api/customers/deals` accepts an optional `hasExpectedCloseAt` boolean
  (`false` = no close date). Combining `hasExpectedCloseAt=false` with a close-date range,
  or with `isOverdue` while `needsAttention` is not `true`, returns `400`.

## Enterprise process-start recovery (#11092)

Apply the Agent Orchestrator migration, upgrade all consumers of `agent-process-executions`,
then deploy the updated producers. Run at least one `yarn mercato queue worker --all`
against the same queue backend so it can recover pending starts without client traffic.
For older running processes without a workflow link, check the queue and workflow audit
before restarting them. [Agent Orchestration Scaling](apps/docs/docs/deployment/agent-orchestration-scaling.mdx)

## Workflow event trigger exclusions (#11094)

Workflow workers now honor the event declaration's `excludeFromTriggers` flag for exact and wildcard triggers. To identify affected definitions, list excluded IDs with `GET /api/events?excludeTriggerExcluded=false`, then compare them with the event patterns in enabled workflow definitions, including code-defined workflows. Use an eligible domain event for any automation that relied on an excluded event. Portal notifications and other event delivery continue through their existing channels.

During a rolling upgrade, workers on the earlier version can still start workflows for excluded events. Restart or replace all workflow event workers to apply the exclusion consistently.

## Legacy notification command-action cleanup (#7675)

After upgrading the notification action authorization fix, operators can review and expire old command actions that cannot be distinguished from API-created copies. Choose the timestamp when every app/worker was upgraded and run a preview for one tenant from the matching release checkout. Prepare the checkout with `yarn install --immutable`, `yarn build:packages`, and `yarn generate`. The script loads the database configuration from `apps/mercato/.env` and the process environment.

```bash
node apps/mercato/scripts/cleanup-legacy-notification-commands.mjs --tenant 'TENANT_UUID' --before 'UPGRADE_ISO_TIMESTAMP'
```

Add `--org <organization-uuid>` to restrict the cleanup to one organization. Without it, the script includes every organization and tenant-global rows in the selected tenant. Supply a past timestamp. The script selects only rows created before that cutoff. The preview reports the size of the next batch and makes no changes.

After reviewing the scope and cutoff, add `--apply` to expire that batch and remove its command-backed buttons. `--limit` accepts 1–100 and defaults to 100. Repeat with the same scope and cutoff, then confirm zero matches in preview mode. An apply run can skip rows temporarily locked by another transaction. Link-only buttons and other metadata are preserved. The script skips actions that have already been claimed or executed. Dismissed rows are included because they can be restored, and restoring a cleaned notification cannot restore its removed commands. Legitimate and API-created command buttons are indistinguishable, so this intentionally removes both kinds of historical commands in the selected scope.

The script is optional and has no undo. Take a deployment backup before applying it. It runs only when invoked explicitly. Use the query in the [security specification](.ai/specs/2026-10-20-notification-action-command-authorization.md) to inspect pending historical rows before applying cleanup.

## Sales line validators accept snapshot `null`s; quotes take external references (eCommerce Release 5, SA1)

- **Sales line validators** (`packages/core/src/modules/sales/data/validators.ts`):
  these shared line fields changed from `.optional()` to `.nullable().optional()`,
  so their inferred TypeScript types gain `| null`: `quantityUnit`,
  `discountAmountBasis`, `amountsMode`, `productId`, `productVariantId`, `name`,
  `description`, `comment`, `configuration`, `promotionCode`, `metadata`,
  `customFieldSetId` and `customFields` (`normalizedUnit` and `uomSnapshot`
  already accepted `null`). They used to reject `null` with a 400; `null` now
  means the same as omitting the field. They live in `linePricingSchema` /
  `lineSharedSchema`, so the change applies to order and quote lines alike.
  **Module authors:** code that reads these fields from `z.infer` types and
  assumed "string or undefined" needs to handle `null` as well.
- **Numeric line fields are unchanged.** `normalizedQuantity`, `unitPriceNet`,
  `unitPriceGross`, `discountAmount`, `discountPercent`, `taxRate`, `taxAmount`,
  `totalNetAmount` and `totalGrossAmount` are coerced numbers, so an explicit
  `null` keeps meaning `0` on every entry point: document creation
  (`sales.orders.create` / `sales.quotes.create`), the line routes and the
  per-line and bulk upserts. In a `SalesLineSnapshot`, a numeric `null` means
  "no value" instead. Pass each snapshot line through the new
  `omitNullLineNumerics` (`@open-mercato/core/modules/sales/lib/lineSnapshotInput`)
  before `sales.orders.create` / `sales.quotes.create` to get that meaning:
  the helper drops those keys, so the field is computed or inherited as if
  omitted. On an external-amounts order, a dropped required field such as
  `taxAmount` is then reported as missing.
- **`quoteCreateSchema`** gains optional `externalReference` and
  `customerReference` (trimmed, at most 191 characters), the same pair
  `orderCreateSchema` already has. `sales.quotes.create` and
  `POST /api/sales/quotes` now write them to the quote; omitted, both stay
  `null`. `quoteUpdateSchema` (derived from it) gains them too.
- **Indexes:** `sales_quotes_external_reference_hash_idx` and
  `sales_orders_external_reference_hash_idx`, hash indexes on
  `external_reference` for checkout's equality lookup. Hash rather than B-tree
  because the column is unbounded `text` and the document update path accepts
  any length: a hash index stores a 4-byte hash, so no existing or future
  reference can exceed its entry size. Both migrations build the index
  `CONCURRENTLY` outside a transaction; run `yarn db:migrate` as usual. On a
  large `sales_orders` table the build takes a while but does not block writes.

## Outbound channel retries after provider acceptance (#8589)

After a channel provider accepts a send, the outbound worker retries only persistence using a bounded receipt on the existing queue. Pause outbound consumers during a mixed-version rollout, then resume them once all consumers understand receipts. Current workers accept existing send jobs. If a receipt cannot be queued or its persistence retries run out, the link stays pending for operator investigation. Sent-event publication remains best effort.

## Enterprise maintenance mode and protected key rotation

The new Enterprise `maintenance` module turns on with `OM_ENABLE_ENTERPRISE_MODULES=true` ([guide](apps/docs/docs/enterprise/maintenance-mode.mdx), [specification](.ai/specs/enterprise/2026-11-13-maintenance-mode.md)). There is no database migration.

- **OSS seams (additive, no-op without a registered gate).**
  - `@open-mercato/shared/lib/runtime/request-gate`: evaluated by the API dispatcher, `api/auth/login` and `proxy.ts`.
  - `@open-mercato/shared/lib/runtime/worker-gate`: consulted by `runWorker` and the local scheduler tick.
  - `@open-mercato/shared/lib/maintenance/types`: the `maintenanceCoordinator` DI contract, plus `withMaintenanceHold` / `runEncryptionMaintenance`.
  - **Standalone apps:** pick up the `instrumentation.ts`, `proxy.ts` and API route changes from the create-app template. Regenerate after enabling Enterprise so Node startup registers the maintenance gate before the first page request.
- **Behavior change on Enterprise installs.** These commands now refuse to write unless they hold a drained maintenance window:
  - `entities rotate-encryption-key`
  - `auth rotate-encryption-key`
  - `entities decrypt-database`
  - `entities backfill-system-encryption`

  Without a window they exit 7 with no writes. **Action:**
  1. Set `OM_MAINTENANCE_EXPECTED_PROCESSES`.
  2. Run `mercato maintenance on --wait-drain` before rotating, or add `--enter-maintenance` to the command.
  3. Afterwards run `mercato maintenance off`, or pass `--exit-maintenance`.

  Dry runs and OSS installs are unchanged. Unattended rotation scripts fail closed until they are updated.

## IMAP and Gmail declare their host dependencies (#8784)

Apps enabling `channel_imap` or `channel_gmail` must enable `communication_channels` and `integrations` before running `mercato generate`. The shipped CRM preset already includes both hosts.

## Upgrade actions move to an optional module (#2071)

Apps that use upgrade actions now install `@open-mercato/upgrade-actions` at the matching platform version and enable it in `src/modules.ts`:

```ts
{ id: 'upgrade_actions', from: '@open-mercato/upgrade-actions' },
```

Keep `configs` and `directory` enabled. Keep `UPGRADE_ACTIONS_ENABLED=true` in the server environment and `NEXT_PUBLIC_UPGRADE_ACTIONS_ENABLED=true` for the app build. Run `yarn generate` before rebuilding. The default app boots with the optional module disabled.

The canonical endpoint is `/api/upgrade_actions/actions`. Existing API callers can keep using the deprecated Configs URL during the bridge after enabling the optional module. The permission `configs.manage`, request and response format, and completion history carry forward. When the module is disabled, the Configs URL returns an empty list for GET and HTTP 403 for POST. The previous Configs schema exports remain available during the transition. New code can use `@open-mercato/upgrade-actions/modules/upgrade_actions/api/contract`.

The persisted ledger keeps its schema and contents. Code that imports its ORM class directly now uses `@open-mercato/upgrade-actions/modules/upgrade_actions/data/entities`.

The `canManageUpgradeActions` AppShell prop and direct UI banner import are deprecated. The module injects the banner automatically. An explicit `false` keeps suppressing it. Remove any manually mounted `UpgradeActionBanner` when enabling the module so each page shows one banner. The deprecated direct import still compiles during the bridge, but it renders the banner only when the `upgrade_actions` module is enabled. Without the module, the import and a `canManageUpgradeActions={true}` prop render nothing and log no warning, so apps that relied on the banner (including its encryption upgrade prompts) must enable the module.

## `StoreContextService` gains an optional `resolveForBuyer` (SPEC-029 §6.3, Release 5)

- **`StoreContextService`** (`packages/core/src/modules/ecommerce/lib/storeContextService.ts`)
  adds an optional `resolveForBuyer?(input): Promise<ResolveForBuyerResult>` method
  to the DI-replaceable service interface. Existing `StoreContextService`
  overrides keep compiling unchanged. **Module authors providing a custom
  override** should implement `resolveForBuyer` to support trusted buyer
  resolution (cart reprice, proposals, pay-link seeding); when it is absent,
  callers treat the identity refresh as unavailable and fail closed (the
  storefront assortment scope is not resolved and the operation is refused or
  runs without a buyer-scoped refresh, as each caller documents). **Callers**
  must check `service.resolveForBuyer` before invoking it.
- **`StorefrontResolutionErrorCode`** (`packages/core/src/modules/ecommerce/lib/storeContext.ts`)
  gains two members, `store_out_of_scope` and `buyer_out_of_scope`. Code with an
  exhaustive `switch` over this union needs a case or a `default` branch for them.

## MCP tool calls no longer block on key derivation (#8994)

Without Vault, the derived-key KMS (`TENANT_DATA_ENCRYPTION_FALLBACK_KEY`) now derives tenant keys with async `crypto.pbkdf2`, shares in-flight derivations and reuses results within the configured cache limits. It used to run a synchronous 310k-iteration PBKDF2 on every `getTenantDek` call, and the MCP server built a new KMS for every session-token tool call, so each call blocked the event loop. The derived keys are byte-for-byte the same, so existing ciphertext stays readable. A derived key is kept for `OM_KMS_DERIVED_KEY_CACHE_TTL_MS` (default 15 minutes) and at most `OM_KMS_DERIVED_KEY_CACHE_MAX_ENTRIES` keys (default 1000) are kept; the cache holds no copy of the fallback secret or its root digest. `createSessionApiKey` and `findSessionApiKeyWithSecret` accept an optional `{ kms }` argument, and the MCP HTTP server passes the process `kmsService`. `KmsService` gains an optional `getCachedTenantDek(tenantId)`: a Vault key fetched before a transient Vault failure stays usable while the circuit breaker cools down. MCP retries with a fresh KMS if the shared provider cannot open a session secret, allowing an uncached Vault key to be read after Vault recovers.

## CRM records expose immutable creator provenance (#7700)

People, companies and deals now record and expose immutable, read-only creator attribution. List items gain `created_by_user_id`; detail records gain `createdByUserId`. Each field contains a UUID or `null`, and people, companies and deals list exports gain the nullable `created_by_user_id` column. Existing rows are not backfilled. Imports and creates by API keys, system jobs or agent principals store `null`; a tenant-switched super-admin whose home tenant differs from the record tenant also stores `null`. Create and update payloads cannot set or change the value.

During a rolling upgrade, clients must treat an absent `created_by_user_id` in a list payload as `null`. Operators using the opt-in `ENABLE_CRUD_API_CACHE=true` with a persistent store should purge the customers people, companies and deals list cache once the last instance running the previous version has stopped serving requests. Cached list payloads created before the upgrade have no TTL and can omit the new key until the next write invalidates them.

See [CRM record creation provenance](.ai/specs/2026-10-22-crm-record-creation-provenance.md) for the attribution and compatibility details.

## Customer task and dashboard analytics grants (#11192)

Existing custom roles, user ACLs and API keys can continue using their stored
`customers.view` and `catalog.view` grants on the four reads below. This
deprecated bridge covers the 0.12.x line (`earliest-removal=0.13.0`).
Migrate each principal before 0.13.0, according to the records it should
be able to read. Every grant in a table cell is required.

| Read surface | Legacy grants accepted | Declared grants to migrate to |
| --- | --- | --- |
| `GET /api/customers/todos` | `customers.view` | `customers.interactions.view` |
| `customers:entities` analytics, single or batch | `analytics.view`, `customers.view` | `analytics.view`, `customers.people.view`, `customers.companies.view` |
| `catalog:products` analytics, single or batch | `analytics.view`, `catalog.view` | `analytics.view`, `catalog.products.view` |
| Customer Growth widget visibility | `analytics.view`, `customers.people.view`, `customers.view` | `analytics.view`, `customers.people.view`, `customers.companies.view` |

Canonical interaction reads require `customers.interactions.view`. Grant it
only where reading CRM interactions is intended. The customer analytics source
includes people and companies. The catalog source reads products.

For module authors, route method metadata accepts optional `legacyRequireFeatures`,
analytics entities accept `legacyRequiredFeatures`, and dashboard widget metadata
accepts `legacyFeatures`. Each field lists alternative all-of sets for that
surface. Keep the declared grants in the primary field and remove the deprecated
alternative when its migration window closes.

## API handlers reuse the dispatcher's auth resolution (#2958)

The API dispatcher (`app/api/[...slug]/route.ts`) already resolves the caller's auth before
it checks route permissions. It now hands that result to the route handler, so
`getAuthFromRequest(req)` and `resolveAuthFromRequestDetailed(req)` inside the handler,
including the CRUD factory's `ensureAuth`, return it instead of building another request
container and re-running the session, role and super-admin checks. Every authenticated API
request saves one full auth pass.

- **Behavior:** handlers see the same auth object they received before, including the
  super-admin tenant and organization cookie scope. Only `authenticated` resolutions are
  shared. Requests with missing, invalid or temporarily unverifiable credentials still
  re-resolve inside the handler.
- **Who should check:** a custom handler that changes the caller's own session or roles
  and then calls `getAuthFromRequest(req)` again in the same request now gets the
  dispatcher's result, not a fresh one. Resolve the new state from the database directly,
  or pass a new `Request`.
- **Kill switch:** set `OM_DISPATCHER_TRUSTED_AUTH=off` to re-resolve auth on every call, as
  before, when tenant RLS is off. With tenant RLS enabled, the dispatcher keeps the authenticated result
  for the selected database scope. App code: `shareDispatcherAuthResolution` from
  `@open-mercato/shared/lib/auth/server`. Standalone apps keep their own copy of the
  dispatcher, so copy the one-line call from the template to get the saving.

## Encryption policy read once per request (#8990)

`TenantDataEncryptionService` decides which fields to encrypt or decrypt from the
`encryption_maps` table. It used to memoize that read per EntityManager only, and calls
made without an EntityManager were never memoized. A single request touches several
EntityManagers, so the same map was read many times per request. Within one request
or worker job (an owned request scope), every EntityManager and EntityManager-less call
now shares one read per entity and scope.

- **Freshness:**
  - Entries are re-read after `OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS` (default 5000 ms).
  - Every map write in the process, and every flush in the request, drops them
    immediately, as before.
  - The only new window is a map changed **by another process** during the same
    request, bounded by that setting.
- **Transactions:** reads made on an EntityManager inside an open transaction keep their
  own transaction-scoped memo. They never use or fill the request memo, so a map written
  in an uncommitted transaction is not visible to other reads.
- **Kill switch:** `OM_ENCRYPTION_POLICY_REQUEST_MEMO_MS=0` restores per-EntityManager
  memoization.
- **For module authors:** `getRequestScopeSlot(slot, create)` from
  `@open-mercato/shared/lib/di/request-scope` gives other per-request memos the same
  lifetime. It returns `null` outside an owned request scope.

## Cart quantities must fit the existing storage precision (#10339)

Send a positive decimal no greater than `999999999999.9999`, with at most four fractional places after removing trailing zeros. The cart request schemas continue to reject values outside storage precision. Direct command calls and computed writes now check the same limit before saving. An invalid command quantity or an unrepresentable final cap can return HTTP 400 with `cart_quantity_invalid`.

Correct the quantity or the product's applicable maximum order quantity before retrying. Combined quantities still cap at the existing storage ceiling or a lower valid order maximum, including zero. The stored quantity and totals continue to use the Sales calculator's numeric representation, which can round the finest decimal increments at the largest magnitudes. Existing carts need no data migration, and deployment requires no configuration changes.

## Overdue staff MFA enrollment denies business API requests (#9152)

When enterprise MFA enforcement requires an interactive staff user to enroll, their business API requests now return HTTP 403. The staff session and its refresh flow remain available. Complete enrollment through the existing security profile flow, then retry the request. Enrollment policies apply to staff accounts with a stored tenant. API keys continue to follow their own issuance, scope, and revocation rules.

Operators using a custom API catch-all should adopt the request-scoped interceptor invocation from the updated create-app template. The framework dispatcher already includes it. This change requires no database migration or credential reissue.

## Encrypted tenant custom-field writes require a usable key

With tenant data encryption enabled, saving a non-null value to an encrypted tenant custom field requires a usable tenant key. Affected CRUD requests return HTTP 503 with code `ENCRYPTION_UNAVAILABLE` when the key cannot be read or created. Restore key access before retrying the field write. Custom routes that commit the base record and custom fields separately should check whether the base record already exists before retrying a create.

Use earlier `Custom field configured as encrypted was stored as plaintext` warnings to find affected values, then re-save those values after restoring key access. Existing plaintext values remain readable. The explicit global encryption disable setting and clearing a custom field retain their existing behavior.

Since Phase 2 of the KMS-unavailable policy ([details](#kms-unavailable-phase2-policy)) these writes follow `OM_ENCRYPTION_UNAVAILABLE_POLICY`: under the default `reject` the response is unchanged except for an added `Retry-After` during a Vault outage, a tenant with a cached key keeps saving, and `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` stores the value in plaintext again.

## run-object reports an off-schema model answer as 502 `structured_output_invalid` (#10637)

When the model's answer does not match an object-mode agent's `output` schema, or a tool loop ends without a final answer, `POST /api/ai_assistant/ai/run-object` now returns HTTP 502 with `code: "structured_output_invalid"`. Previously it returned 500 `internal_error` with the AI SDK's message. The `error` text is now a localized message that never contains the model's answer, and the failure is logged as a warning without the answer. Every other error keeps its previous status.

Clients that treated this 500 as a server fault can retry on `structured_output_invalid`. The request contract and response fields are unchanged. No database migration or configuration change is required.

## Audit-log scope (#10788)

`GET /api/audit_logs/audit-logs/actions`, `/actions/export` and `/access` show rows of other actors only when the caller holds `audit_logs.view_tenant` for the organization the request reads. `actions` and `actions/export` used to check the caller's default organization and then read the one named in `?organizationId=`. A read without an organization covers the whole tenant, so it now needs a `view_tenant` grant that is not limited to particular organizations.

A caller without that grant still gets `200` with its own rows, and `canViewTenant` is `false` in the list response. Status codes and response fields are unchanged, except that `access` now answers `400` instead of `500` for an `organizationId` that is not a UUID.

Role grants cover an organization and its descendants. A user-level ACL or an organization-bound API key covers only the organizations it lists, so a parent organization's grant no longer shows other actors' rows of a child organization.

Action for operators and integrators: a user or API key whose `view_tenant` role is limited to some organizations must name one of them in `?organizationId=` to list or export other actors' rows. To read every organization in one request, grant `audit_logs.view_tenant` through a role without an organization restriction. No database migration or configuration change is required.

[Compatibility spec](.ai/specs/2026-07-28-audit-log-read-tenant-scope-fail-closed.md).

## An empty organization scope is stopped at the feature guard (#10503)

A non-super-admin principal whose organization scope resolves to **no organization** is now denied
by the feature guard itself. That covers a user or role whose organization visibility list is
explicitly empty, and a list whose organizations no longer resolve (for example, the one
organization a user was restricted to was deleted).

- Every feature-gated API route answers `403`. Previously list routes answered `200` with an empty
  page and detail routes answered their own `404`. This supersedes the "CRUD list routes return an
  empty page" statement in "An explicitly empty organization scope now denies access everywhere"
  below. The `403` is issued before any record lookup, so an existing, a foreign and an unknown id
  still get the same response.
- `rbacService.userHasAllFeatures`, `userHasAllFeaturesWithEntityManager`, `getGrantedFeatures`,
  `getGrantedFeaturesWithEntityManager` and `getEffectiveFeatures` deny an explicitly empty list when
  called without an organization, as they already did when an organization was given.
- `GET` and `POST /api/entities/encryption` answer `403` for an explicitly empty scope. This
  includes an unrestricted user whose home organization was deleted and who has no organization
  selected; selecting an organization restores access.

Unchanged: an absent list (`null`), `['__all__']`, a list with at least one resolving organization,
and super-admins.

**Action for operators:** a user who sees "access denied" on backend pages and `403` on API calls after the upgrade can
see no organization. Grant the intended organizations in the user's or role's access settings.

**Action for integrators:** a client that treated an empty list or a `404` as "nothing visible"
for such a principal must also handle `403`.

The [maintainer review](https://github.com/open-mercato/open-mercato/pull/10503#pullrequestreview-6052982527) accepts the status change.

## Staff authorization and credential changes

Organization-limited administrator grants provide elevated features only inside the granted organizations. Platform-wide administration requires an unrestricted grant. Review automated clients and API keys that rely on a scoped staff grant, and assign each the tenant and organization permissions it needs.

Changing a staff account's sign-in email or password via `PUT /api/auth/profile` requires the existing `currentPassword` field. The update revokes prior access and refresh sessions and clears the browser's authentication cookies. After success, the user must sign in again with the updated credentials. An email change also revokes unused password-reset links. For accounts managed solely by a single sign-on provider, use the operator-managed identity update flow.

New staff passwords default to a minimum of 12 characters and accept at most 72 UTF-8 bytes. Existing passwords still work. Align `OM_PASSWORD_MIN_LENGTH` and `NEXT_PUBLIC_OM_PASSWORD_MIN_LENGTH` if you customize the minimum. Consumers that exhaustively match `PasswordRequirementId` should handle `maxBytes`. Keep staff login forms within 16 KiB and handle HTTP 413 if the form exceeds this limit.

See [Staff identity boundaries](.ai/specs/2026-11-24-staff-identity-boundaries.md) for compatibility and rollout details.

## Scoped resource administration and execution limits

Authorization and vector request shapes and the vector driver signature remain stable. Unsafe delegation, writes, and index resizing are rejected.

- Attachment partition administration follows the caller's organization and limits edits of shared partitions to platform administrators. Staff invitation flows must use roles in their own tenant and organization. Callers that invite users with roles reserved for administrators need an authorized staff identity with `customer_accounts.roles.manage`. Reissue outstanding privileged invitations from an active staff user with the grant.
- HTTP MCP tool calls require a per-user session token. To delegate to the session, authenticate the transport with the configured `MCP_SERVER_API_KEY` or its file-backed equivalent, or use the session's own ephemeral API key. Managed API key listings omit ephemeral chat credentials.
- Grouped analytics returns up to 100 groups by default, or 366 for calendar grouping over the matching date-range field. If an implicit cap is exceeded, `value` is the full aggregate and `metadata.truncated` is true. Explicit limits retain the top-bucket behavior. Analytics interceptors can narrow filters for the requested entity.
- The PostgreSQL vector runtime leaves the shared index intact on dimension changes. Operators should provision and validate a replacement index, then switch settings and reindex in a controlled migration.

## Organization and attachment partition ownership

Organization options, management, and tree responses follow the caller's organization grant. Clients that need an organization outside that grant must use a principal authorized for that organization.

Attachment partition codes are unique within their owning scope. Clients and integrations that query partitions directly should resolve by code and attachment owner, with tenant-wide and platform-wide partitions as fallbacks. Compatible attachments keep their codes, IDs, and storage paths.

Before upgrading, pause attachment writes and workers and back up the database and attachment storage. The migration stops before changing the index if any attachment references a partition outside its owner scope. Run this query as a database operator before you schedule the upgrade:

```sql
select attachment.id, attachment.partition_code, attachment.tenant_id, attachment.organization_id
from attachments as attachment
join attachment_partitions as partition on partition.code = attachment.partition_code
where not (
  (partition.tenant_id is null and partition.organization_id is null)
  or (
    partition.tenant_id is not null
    and partition.tenant_id is not distinct from attachment.tenant_id
    and (partition.organization_id is null or partition.organization_id is not distinct from attachment.organization_id)
  )
);
```

For each result, create a destination partition with a new code in the attachment's authorized scope. Keep the partition private unless the owner has approved public access. Copy the object and its variants to storage configured for that owner, then update the attachment's partition, storage driver, path, and provider metadata as needed in a maintenance transaction. Preserve the attachment ID and owner and retain applicable access policies. Verify downloads and previews as an authorized user and keep the old objects until verification succeeds. Repeat the query, apply the migration once it returns no rows, and upgrade all partition readers before reopening writes. Rolling back after different owners have reused a code requires resolving those duplicates before restoring the previous unique constraint.

## Per-call `callSettings` respect `allowRuntimeOverride: false` (#10504)

An AI agent that declares `allowRuntimeOverride: false` (or the deprecated `allowRuntimeModelOverride: false`) now also rejects per-call model `callSettings` (temperature, topP, topK, maxOutputTokens, seed, stopSequences, penalties). Previously they were merged over the agent's `modelSettings` regardless of the flag. `runAiAgentText` / `runAiAgentObject` throw `AgentPolicyError` with code `runtime_override_disabled`, and `POST /api/ai_assistant/ai/run-object` returns HTTP 400 with the same code — matching what the chat dispatcher already returns for provider/model overrides.

Callers that send `callSettings` to such an agent must drop them, or the agent author must allow runtime overrides. The agent's own `modelSettings` still apply, an empty `callSettings` object is treated as absent, and agents without the flag (the default, permissive) are unaffected. No first-party agent sets the flag to `false`. No database migration or configuration change is required.

## System dictionary preservation (#10341)

Dictionary PATCH and DELETE return HTTP 400 with a localized error when a request
would archive a system dictionary or change its lookup key. Clients can still
update the display name, description, and entry sort order. Use a custom
dictionary for lists that need a mutable key or an archive lifecycle. On main,
#10543 introduced the restriction. Metadata edits can echo the exact stored
spelling of a legacy system key.

Operators should review scripts that retire dictionaries and limit them to
custom dictionaries. If a module's dictionary is already missing, consult that
module's recovery procedure and check for an archived row before reseeding. This
release does not repair prior changes or require a database migration. The
security exception requires named maintainer approval for a backport that
introduces the restriction. See the
[dictionary key specification](.ai/specs/2026-09-18-dictionary-key-namespaces.md#system-dictionary-preservation-10341).

## Production fullapp LocalStack binds to loopback (#10342)

The production fullapp `storage-s3` profile now publishes LocalStack on
`127.0.0.1` by default. `LOCALSTACK_PORT` still controls the host port, and
containers on the Compose network can still connect to `localstack:4566`.
Operators who intentionally use remote tooling must set `INFRA_BIND_HOST`
to the specific host interface they want to expose, then recreate LocalStack
with the updated Compose file.

## Agent trace ingest signing and workflow references

Each trace-ingest adapter now needs a signing key provisioned for its tenant and organization. Provision separate scoped keys server-side with `traceIngestSecret(tenantId, organizationId)` and distribute only the derived key to each adapter. The Standard Webhooks header names, signed body format, and five-minute timestamp tolerance still apply. Adapters using the server-side signing helper pass `organizationId` as its second argument.

Operators should pause trace delivery during the server and adapter cutover, replace the old signing keys, and retry queued deliveries with fresh timestamps and signatures. Previously issued tenant-wide signatures return HTTP 401. The webhook no longer establishes workflow attribution. Use the external run ID of the workflow-created agent invocation or send a standalone trace under its own run ID. Review previously ingested workflow links that lack a server-recorded invocation before relying on their process rollups. There is no schema migration.

[Implementation spec](.ai/specs/enterprise/agent-orchestrator/2026-11-24-trace-ingest-scope.md)

## CRUD factory security and query correctness bundle

These changes close row-level leaks and wrong results in the shared CRUD factory and query engines. No database migration is required.

- **Full exports keep row scope (#9015).** `?format=…&exportScope=full` now always runs the route's `buildFilters` (with an empty query, or with the before-interceptor's rewritten query when one rewrote it). Rows a caller cannot see in the list (own records only, project membership, deny-all) are no longer exported. **Action:** none; a route whose `buildFilters` needs query params to be correct should handle an empty query.
- **Advanced filters cannot override route scope (#9016, #9896).** Client `filter[conditions]` are AND-combined with `buildFilters` output (`$and`) instead of spread over it.
- **Non-indexed multi-value custom-field negation (#10168).** On lists served by `BasicQueryEngine` (no query-index coverage), `cf:` `$ne` and non-empty `$nin` now exclude a record when any of its stored values equals an excluded value, in both the page and the total count. Records with the field unset still never match, `$ne: null` still means "is set", and an empty `$nin` still matches every record. A `null` inside a non-empty `cf:` `$nin` list is ignored on both engines: `$nin: [null, 'a']` means "is set and holds no `a`", and `$nin: [null]` means "is set" (like `$ne: null`). Previously the query-index SQL paths matched no record at all when the list held a `null`. Custom-entity lists served from the query index apply the same membership rule to `cf:` `$ne` and `$nin`: a multi-value field holding an excluded value is excluded, where it used to pass because its serialized array was compared to the scalar. **Action:** none, unless a caller relied on the previous results.
- **CRUD lists apply v2 advanced filters (#10701).** When a list route passes advanced filter parameters through its query schema, the factory now applies `filter[v]=2&filter[root][...]` alongside the route's own predicates. Legacy v1 filters still work, and a valid v2 tree takes precedence when both formats are present. If a custom route already merges v2 filters, delegate that merge to the factory or use `consumeAdvancedFilterState` with `mergeAdvancedFilterTree` at the route boundary. Keep the original filter state available to hooks that use it for aggregates. Cached advanced-filter responses are recomputed on the first request after upgrading.
- **List cache partitions (#7579, #7529).** With `ENABLE_CRUD_API_CACHE=true`, the list cache key now includes the resolved translation-overlay locale (or a `none` sentinel), a before-interceptor query rewrite, and an optional route-owned scope. Translation writes and undos drop cached localized lists of the entity. New additive `list.cacheScope(query, ctx)` option on `makeCrudRoute`: return a string to partition the cache, `null` to bypass it for the request, `undefined` for the default key. Staff time-projects uses it to partition by the caller's resolved project access. Existing cache entries simply miss once after the upgrade.
- **Customers write commands load targets in scope (#7598).** Update/delete commands for people, companies, deals, addresses, comments, tags, pipelines, interactions and todo links look up the target inside the caller's tenant and allowed organizations. An out-of-scope id now answers 404 instead of 403.
- **WMS commands check features in-command (#7673).** Every WMS write command requires the same feature its HTTP route requires, so notification actions, workflows and AI tools dispatching through the command bus cannot bypass it. `wms.inventory.adjust` accepts `wms.adjust_inventory` or `wms.import`; `wms.putaway-tasks.complete` also requires `wms.adjust_inventory`, as its routes do. Actor-less server dispatches (`auth: null`) are unaffected. **Action:** custom roles that dispatch WMS commands outside the HTTP routes need the matching feature. Catalog product and variant writes with a recognized WMS profile intent require `wms.manage_inventory` before either record changes (#10486). Without the feature, the API returns 403. Catalog-only clients should omit the WMS profile intent header.
- **WMS reservations stay in the caller's organization (#10020).** `wms.inventory.reserve` looks up the warehouse and its balances in the input organization only. A reserve sent with a parent organization selected and a warehouse of a child organization now returns `404 Warehouse not found`; before, it succeeded and stored the reservation under the parent while charging the child's stock. Reservations already stored that way can still be released or allocated by a user whose organization scope covers the child organization, and the child's reserved quantity is decremented. A user without access to the child organization gets `409 invalid_tracking_state` and nothing changes. **Action:** select the organization that owns the warehouse before reserving.
- **Sortable columns (#9548).** List routes whose `sortFieldMap` lacked keys the backend tables send (WMS, deals, staff, resources, planner, catalog products, company/person pickers) map them now, so those columns sort on the server again under the sort-map boundary (#3827).
- **Security exceptions.** See the [sort-map specification](.ai/specs/2026-11-07-crud-sort-map-boundary.md), [deleted-row access](#explicit-deleted-row-list-access-9154), and [relation labels and global query scope](#issue-9106) for the affected clients and migration steps.
- **Empty `in` / `not in` (#7637).** Join-column, custom-field and index-doc filters with an empty list compile to never-match / match-all instead of invalid SQL.
- **Search on plaintext columns (#5803).** With `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS` off (default), a search-token match on a column the encryption map reports as plaintext must also contain each search word (case- and accent-folded), so `?search=2026-08` no longer returns `2026-01`. Encrypted columns are unchanged. The folding uses Postgres `normalize()`, which requires a UTF8 database (PostgreSQL 13+).

<a id="issue-9106"></a>

## Relation options and explicit global query scope (#9106)

Generic relation lookups for Staff time projects, tasks, and reports return 403. These records have dedicated access rules, so custom pickers should load options through the Staff timesheet APIs and adapt the authorized records to option values and labels. Review existing relation field `optionsUrl` settings for these targets before upgrading. Stored relation values remain available to the owning modules.

Relation-option lookups now require the target entity's existing read authority, refuse platform-only and undeclared system targets, and accept only server-declared or fixed safe label fields. Clients should omit `labelField` or choose a declared label rather than request arbitrary columns. Lookup batches are capped at 100; split larger ID lists. Authorized callers can read scoped custom labels and declared module labels. Every first-party system entity declared in a `ce.ts` maps to its own module's view feature; third-party declared system targets without a mapped read feature require a superadmin.

For stored relation fields, edit the field configuration and remove the `labelField` query parameter from the existing `optionsUrl` to use the target’s default label. Keep the other query parameters. If the field needs a specific label, use a label declared by the owning module or the custom entity definition.

Module authors querying a table with neither `tenant_id` nor `organization_id` must explicitly use the existing trusted `omitAutomaticTenantOrgScope: true` option and enforce their own visibility filters. Never bind that option to a request parameter. Operators should review metadata-only roles that relied on excessive access and audit unintended secret or cross-tenant reads. No persisted data, migrations, startup options or configuration formats change. The security exception needs named human-maintainer acknowledgment before merge; automation does not supply it. [Specification](.ai/specs/2026-11-16-relation-options-query-scope.md).

## Explicit deleted-row list access (#9154)

`GET /api/entities/records` no longer honors `withDeleted=true`, including full
exports. CRUD list routes honor the query only when their definition explicitly sets
`list.allowWithDeleted: true`; declaring the query in a schema alone is insufficient.
The generic records API previously published this parameter, so clients relying on
its deleted-row results lose that behavior. This security exception is proposed and
still requires a named human maintainer approval; it is not approved by automation.

**Clients:** stop relying on the generic endpoint or an undeclared CRUD list to
recover deleted data. Use a deliberately authorized recovery route whose owner has
enabled `list.allowWithDeleted`; ordinary list/export requests continue to hide
retracted notes and deleted contacts. **Operators/module owners:** audit recovery
routes before rollout and add that opt-in only with the intended permission checks.
No schema migration, environment change or data deletion is needed. Old list cache
entries are bypassed by the new policy-specific keys and may expire normally.

### QueryEngine rejects empty OR and unsupported filter operators (#7831)

`BasicQueryEngine` and `HybridQueryEngine` now throw `TypeError` for `{ $or: [] }`
(including nested occurrences) and unsupported field operators in object or array
filters. These predicates previously could be discarded, returning every otherwise
visible row. Objects mixing supported and unsupported operators are rejected too.

Module authors: omit an optional OR condition when no restriction is intended;
use `{ id: { $in: [] } }` to match nothing. Replace unsupported operators with
supported `FilterOp` values. Absent filters, `{}`, `[]`, and `{ $and: [] }` retain
their existing unconstrained meaning. Operators: audit custom modules and saved
filter presets before upgrading. No database migration or configuration change
is required. See the [filter specification](.ai/specs/implemented/2026-04-03-advanced-datatable-ux.md#migration--backward-compatibility).

### Advanced-filter all-of and staff role filters (PR #7996)

The built-in advanced-filter compilers now emit supported `$overlap` predicates
for `has_all_of`. Staff role filtering uses the same operator. Native SQL arrays,
JSONB string arrays, and custom-field value rows preserve their storage-specific
membership semantics. No schema migration or configuration change is required.

The approved additive `FilterOp` member `not_ilike` also accepts the existing
field-level `{ $not: { $ilike: pattern } }` compiler output. Plaintext patterns
retain PostgreSQL ILIKE wildcard/escaping semantics. Encrypted fields use scoped
hashed-token exclusion, including the tokenizer's minimum-length/prefix behavior
and order-independent multiword matching; arbitrary encrypted substring matching
is not promised. Known encrypted base fields reject unindexable terms or disabled
search. Custom-field/document plaintext remains literal, while encrypted values
without usable scoped evidence are excluded. Missing values and empty arrays do
not satisfy negation. Other negative forms remain unsupported and throw TypeError.
Downstream exhaustive switches over `FilterOp` must account for `not_ilike`; no
existing union member or signature is removed. There is no new HTTP 400 mapping.

## MFA challenge creation failures deny sign-in (#10456)

Staff sign-in now fails closed with the localized generic login error (`{ ok: false, error }`) when the enabled enterprise MFA service cannot read methods, resolve a registered provider, or create a challenge. Clients must treat that non-successful response as unauthenticated and retry after the service recovers; it contains no access token, refresh token, or authentication cookie, emits `auth.login.failed` instead of `auth.login.success`, and leaves no orphaned challenge rows. Successful MFA and accounts verified to have no active MFA methods retain their existing flows.

Operators should restore MFA service registration or challenge-store availability before retrying sign-in. The explicit emergency-bypass setting retains its existing behavior and administrator warning. Failures are logged and reported via telemetry (`security.mfa_service_unavailable`, `security.mfa_challenge_creation_failed`, `auth.login_interceptor_failed`, and `auth.login_revoke_failed` if provisional-session cleanup fails). No database migration or credential-format change is required.

## Fulltext reindex preserves record organization ownership (#8397)

Tenant-wide fulltext reindexing now keeps each source row's `organization_id`
in the indexed document and search build context. An explicit `null` stays
global; a projection that omits the column keeps the existing request-scope
fallback. Direct reindexes and queued batch reloads use the same rule.

Operators with documents written by an older tenant-wide reindex should run a
tenant-wide fulltext rebuild through Settings > Search or `POST /api/search/reindex`
with All organizations selected. An organization-scoped rebuild cannot identify
the original owners of historical documents incorrectly stored with a null
organization. The general `search reindex` CLI does not rebuild fulltext.
No startup command, environment variable, database migration, provider default,
or public API shape changes.

## Extension header parsing and analytics SQL identifier hardening (#10331, #10332)

Two security-hardening narrowings landed on shared request-header parsing and dashboard analytics SQL construction:

- **UMES extension headers (#10331):** `parseExtensionHeaders` now stores parsed modules and keys in null-prototype objects (`Object.create(null)`) and ignores headers whose module or key segment is empty or one of `__proto__`, `prototype`, or `constructor` (case-insensitive).
  - **Module / client migration:** Legitimate `x-om-ext-<module_id>-<key>` headers (including `record_locks`, `business_rules`, and optimistic-lock headers) work unchanged. If an interceptor called `Object.prototype` methods directly on `context.extensionHeaders` or `context.extensionHeaders[moduleId]` (for example `extensionHeaders.hasOwnProperty(...)`), switch to `Object.prototype.hasOwnProperty.call(...)` or direct key access, and rename any custom module or key segment named `constructor` or `prototype`.
- **Dashboard analytics SQL identifiers (#10332):** `DefaultAnalyticsRegistry`, `aggregations.ts`, and `WidgetDataService` now validate every SQL identifier (`tableName`, optional `schema`, mapped `dbColumn`, and `labelResolvers` `table`/`idColumn`/`labelColumn`) against `^[a-zA-Z_][a-zA-Z0-9_]*$` and ignore inherited prototype properties on `entityConfig`, `fieldMappings`, and `labelResolvers`.
  - **Module / operator migration:** All first-party `analytics.ts` configurations already conform, including schema-qualified tables and JSONB dot-path grouping. Custom or third-party `analytics.ts` modules that placed SQL expressions, spaces, quotes, or punctuation in `tableName`, `schema`, `dbColumn`, or `labelResolvers` must replace them with plain SQL identifiers (or expose a dedicated column/view). No database migration or runtime configuration change is required.
  - **Analytics entity permissions:** Declare `requiredFeatures` as an own array of feature IDs on each entity config. Use an explicit empty array for entities that require only the dashboard route's baseline permission. An entity without a valid declaration is unavailable to analytics queries.

## Attachment assignment label authorization (#10336)

The attachment library automatically fills in assignment labels and links only when the caller can read the referenced entity in the selected tenant and organization. Existing assignment IDs and saved labels and links stay available under the attachment's existing access policy. Supported built-in targets use their owning module's read grants. Custom records require the custom-record view grant and any entity-specific grant. When a target cannot be safely resolved, clients can display the stored label or ID.

Server callers of `resolveAssignmentEnrichments` that want automatic enrichment must pass `authorization: { auth, container }` from the verified request and a matching tenant and organization. Calls without that context return an empty enrichment map. Operators should use existing target-module grants for roles that already need that data and adjust custom record grants separately. No data migration is required.

## CRM admission for inbound email (#5468)

Ordinary inbound email now imports senders who match a CRM person in the receiving channel's tenant and organization, plus replies that match an existing thread in that channel. The ingest command returns `skipped` for other email, and provider workers consume the skip as they advance their cursor. Custom callers of `communication_channels.message.ingest_inbound` can handle `skipped` alongside `created` and `duplicate`.

Operators can still import historical email explicitly. Existing imported messages remain accessible.

A missing CRM email decryption policy or unavailable tenant key leaves the affected inbound message queued for retry. When the policy and key are available, unreadable contact rows are skipped and reported without logging email addresses. Repair those contact records to restore first-time sender matching.

## New module: `assisted_selling` with per-store settings (assisted selling spec, step AS1)

**Additive (`@open-mercato/core`).** The `assisted_selling` module is registered and enabled in the app (it requires `cart`; it stays commented out in the `create-mercato-app` template with the rest of the commerce suite). It adds one table, `assisted_selling_store_settings`, and `GET/PUT /api/assisted_selling/settings/:storeId`. A store's `mode` defaults to `off` and the Release 5 API accepts `rep` or `off` only. There is no settings page yet. The six new ACL features (`assisted_selling.threads.view`, `.threads.participate`, `.messages.post`, `.proposals.author`, `.attributions.view`, `.settings.manage`) gate only the settings API until the conversation routes land. `admin` gets `assisted_selling.*`; `employee` gets `threads.view`, `threads.participate`, `messages.post` and `cart.proposals.view`.

`ecommerce`'s `StoreContextService` gains an optional `findStoreForOrganizations` member. A custom `StoreContextService` without it keeps working; the settings API then answers `404` for every store.

**Action for existing tenants:** run `yarn db:migrate`, then `yarn mercato auth sync-role-acls` (idempotent, additive) so `admin` and `employee` receive the new grants.

## Deployment service access

Full-app Compose publishes LocalStack on loopback. Recreate the container to apply the binding, and use the internal service endpoint for Compose consumers. Set one strong random `OPENCODE_PASSWORD` for the OpenCode service and its callers, then rebuild and recreate both sides. The hybrid starter provisions this local credential automatically.

Production installs seed sample portal accounts only when provided a private `OM_INIT_PORTAL_DEMO_PASSWORD`. Deactivate or reset older sample identities and revoke their active portal sessions. Restrict access to shared development registries and reprovision any registry that previously accepted anonymous writes. Existing external Verdaccio publishers should use a token issued for the provisioned publisher account. The bundled Traefik HTTPS routers now send a host-scoped HSTS policy. See the [deployment migration instructions](docker/README.md#updating-existing-deployments) and [registry authentication notes](config/verdaccio/README.md).

## `ecommerce` treats `customer_groups` and `customer_accounts` as optional peers (#9196)

`ecommerce` now declares `requires: ['catalog', 'sales']`. With `customer_groups` disabled,
storefront buyer context falls back to channel-only pricing and assortment (no group terms,
no purchase on account, no approval threshold). With `customer_accounts` disabled, hostname
routing returns 404, and slug-based storefront requests require `OM_ECOMMERCE_DEV_STORE_SLUG=true`.
A store domain binding that sets `domainMappingId` still returns a 400 validation error in this
configuration. Behavior is unchanged when both optional modules are enabled. Previously,
`yarn generate` required both modules in the enabled module list. Keep them enabled in
`src/modules.ts` if your app uses their features. See
[module dependencies](apps/docs/docs/architecture/module-dependencies.mdx).

## Fullapp development agent authentication (#9116)

Before starting `starters/docker/compose.fullapp.dev.yml`, its root compatibility copy, or the standalone `docker-compose.fullapp.dev.yml`, generate a strong `OPENCODE_PASSWORD` (for example, `openssl rand -hex 32`) and export it or save it in the compose `.env`. Missing or empty passwords now stop startup. The same value configures native OpenCode server authentication and the existing app client. Direct OpenCode clients must send HTTP Basic credentials with username `opencode`; healthchecks authenticate automatically. Recreate the app and OpenCode services together after changing the password.

All published ports in these dev stacks now bind to `127.0.0.1` by default. Operators who deliberately need remote access must set `INFRA_BIND_HOST` explicitly and control access to every published development service. This change does not alter production or hybrid startup.

## MCP HTTP tool calls require a per-user session token, no fallback (#5173)

The production MCP HTTP server (`mcp:serve-http` — the transport web chat and Code Mode go through) now requires a valid `_sessionToken` on every tool call. A call that omits it receives `UNAUTHORIZED`; one that supplies an invalid or expired token receives `SESSION_EXPIRED`. There is no fallback to the transport `x-api-key`'s ACL and no opt-in to restore one: `McpServerConfig.allowApiKeyFallback` and `mcp:serve-http --allow-api-key-fallback` do not exist (neither shipped in a prior release — both were introduced and removed again within this same change, after review).

**What stops working:** a deployment that calls `mcp:serve-http` with only an `x-api-key` header and no `_sessionToken` — previously authorized against the transport key's (typically superadmin) ACL — now gets `UNAUTHORIZED` on every tool call, unconditionally.

**Client migration (chat-facing callers):** none for the normal path — the web chat and Code Mode flows already mint and pass a per-user `_sessionToken` on every tool call; this change only removes a fallback those flows never relied on. One edge case needs attention: a session token is minted only when a chat turn starts a brand-new session; if that minting fails (a transient DB error), the turn continues without one and no later turn on that same session retries it. A chat session stuck in that state now gets `UNAUTHORIZED` on every tool call instead of silently running under the old transport-key fallback. **Recovery:** there is no in-place repair for an already-established session — start a new chat session, which mints a fresh token on its first turn. No stored credential or data needs cleanup.

**Operator migration (header-only / automation callers):** switch to the stdio transport, which already supports header-only / unattended access deliberately and is never reachable from a chat turn. Authenticate it the same way any other automation caller would — with an API key scoped to that caller's own account, or an explicit user context — not with a superadmin bypass:

```bash
OPEN_MERCATO_API_KEY=omk_xxxx.yyyy... mercato ai_assistant mcp:serve
# or, with a manually supplied tenant/user context instead of an API key:
mercato ai_assistant mcp:serve --tenant <id> --user <id>
```

`mcp:serve --allow-unauthenticated-superadmin` also exists, but it is **DEV/TEST ONLY** — it runs with no per-user ACL and must never be used in production.

No database, event-id, route, or ACL-feature change. No stored credential or data becomes unusable — this only changes which auth path an HTTP tool call is allowed to take. See [`BACKWARD_COMPATIBILITY.md`](BACKWARD_COMPATIBILITY.md#mcp-http-session-token-no-fallback-2026-11-14-5173) and spec [`2026-11-14-mcp-http-session-required-no-fallback.md`](.ai/specs/2026-11-14-mcp-http-session-required-no-fallback.md).

## Customer profiles and accounts use fulltext and token search (#8135)

The built-in `customers:customer_person_profile`,
`customers:customer_company_profile`, and `customer_accounts:customer_user`
registrations now use fulltext and tokens. Hashed lookup and search permissions
continue to apply. Deployments that only enable vector search need to enable a
lexical strategy to find these records after cleanup. Downstream registrations
can retain a custom strategy by including its ID alongside `fulltext` and `tokens`
in the existing per-entity override.

**Operators:** pause indexing, drain or discard pending vector jobs, and deploy to
all apps and indexing workers. For each affected tenant and entity ID, use the
configured vector driver's scoped purge operation. With pgvector,
`purge(entityId, tenantId)` covers all organizations in that tenant, including
old rows without an organization and vectors for soft-deleted records. Verify
that targeted vectors are gone and unrelated tenants and entities are intact
before restarting indexing. The driver-level operation preserves the fulltext
and token stores.

The embeddings reindex endpoint skips these entities before `purgeFirst`, so
use the driver operation for cleanup. The query-index vector reindex and purge
actions call that endpoint. The status page can still display vector coverage
based on the presence of a source builder. Verify cleanup in the vector store.
If upgrading across #7826 without having rebuilt fulltext, run scoped
`POST /api/search/reindex` for each affected entity and verify completion to
replace pre-#7826 presenter data. A rollback that restores vector indexing
requires a scoped vector rebuild to repopulate purged records.

## Query index metadata cached across requests (#2967)

The query index engine no longer re-reads table metadata and custom-field definitions
on every request:

- Base-table column maps are cached per process for `OM_QUERY_INDEX_COLUMN_CACHE_MS`
  (default 300000 ms; `0` disables it). A column missing from a cached map is always
  re-checked, so a tenant, organization or soft-delete column added by a migration
  takes effect immediately. A dropped or newly added non-scoping column is picked up
  when the entry expires.
- Custom-field definitions and sort kinds are cached in the DI `cache` service for
  `QUERY_INDEX_CF_KEYS_CACHE_MS` (default 300000 ms; `0` keeps the old per-request
  behavior). Definition writes through the definitions API, batch, restore,
  `install-from-ce` and the Akeneo importer invalidate them immediately for the
  writer's tenant. Definitions written by seeds or CLI commands, global definitions
  edited from another tenant, and other instances when `CACHE_STRATEGY=memory` can
  take up to the TTL to appear in list queries. Use `CACHE_STRATEGY=redis` in
  multi-instance deployments, or lower the TTL, to converge sooner.

No configuration, database, route, event or DI-key change is required.

## Kernel modules keep working when optional modules are disabled (#10129)

Several modules used to fail when an optional peer was removed from `src/modules.ts`. They now
degrade instead. With every module enabled, behavior is unchanged. No migration or new
configuration is required. What changes when a peer is disabled:

- **scheduler** — module-authored schedules whose `source_module` is no longer enabled are skipped
  (`scheduler.job.skipped` is emitted and `nextRunAt` still advances) instead of failing on every
  tick. `mercato scheduler list` marks them. Re-enabling the module resumes them.
- **record_locks** (enterprise) — works without `configs` (built-in default settings apply) and
  without `audit_logs`. The OSS `updated_at` optimistic-lock floor is always enforced. Without
  `audit_logs`, the extra conflict detection based on action-log history is not available.
- **workflows** — bulk replay runs without `progress` (`progressJobId: null`). A `CALL_API` step
  fails with a translated error without `api_keys`. Without `business_rules`, guard-rule seeds are
  skipped and a workflow with a *required* start pre-condition refuses to start with
  `RULE_ENGINE_UNAVAILABLE`. `workflows` still declares `requires: ['business_rules']` (#9217).
- **messages** — works without `attachments` (attachment counts are 0, and the attachments route
  answers 404) and without `notifications` (email delivery still runs).
- **configs** — upgrade actions declare the module they need. Actions for disabled modules are not
  offered and are rejected with `UPGRADE_ACTION_NOT_AVAILABLE`.
- **Translate actions** on dictionary entries and custom-field definitions appear only when the
  `translations` module is enabled and the user holds `translations.manage`.

## Module-owned upgrade actions and operator CLI

Upgrade actions now live in the module that owns them. A module declares them in a server-only
`upgrades.ts` manifest (`export const upgradeActions = [...]`), with one action per file under
`upgrades/` (for example `customers/upgrades/0.10.0-seed-deal-loss-reasons.ts`). The generator
adds them to the server and CLI module registries; client, route-manifest and i18n artifacts do
not import them. Types come from `@open-mercato/shared/modules/upgrade-actions`.

- **Nothing reruns.** Every shipped action keeps its ID, version and translation keys, and the
  `upgrade_action_runs` completion ledger is unchanged. No migration or backfill is needed.
- **Authoring.** An action ID must start with `<moduleId>.`. The owning module is always
  required; list only peer modules in `requiredModules`. Set `scope: 'tenant'` when the handler
  writes tenant-wide state. Add `down` only when the inverse can tell this action's effects
  apart from pre-existing data and later edits.
- **Deprecated:** pushing definitions into `upgradeActions` from
  `@open-mercato/core/modules/configs/lib/upgrade-actions` still works for one minor release,
  with module gating and collision checks. Move those definitions to an `upgrades.ts` manifest.
  The other exports of that file (`compareVersions`, `actionsUpToVersion`, `findUpgradeAction`,
  the context and definition types) are unchanged.
- **Peers.** `devices.seed-push-token-encryption-map` and `phone_calls.seed-call-encryption-maps`
  now also require `entities`. `attachments.reconcile-organization`,
  `cart.register-sweeper-schedules` and `promotions.register-code-reservation-sweep-schedule` are
  declared tenant-wide; their completion is still recorded per organization.
- **Scheduler.** `schedulerService.register(registration, { em, afterCommit })` writes through a
  caller transaction and defers the BullMQ sync until the caller commits. Calls without the
  second argument behave as before. If the deferred sync fails after commit, the schedule rows
  are committed and `BullMQSchedulerService.syncAll()` (which runs on scheduler start) restores
  the queue registrations without rerunning the upgrade action.
- **Rollout.** Applies now take a Postgres advisory lock per action, version and scope. Let any
  upgrade action started by an older binary finish before running the new CLI against the same
  database.

Operators can inspect and run the same actions from a deployment shell with `upgrade_actions` enabled. Set `UPGRADE_ACTIONS_ENABLED=true` and pass the UUIDs of an active tenant and one of its active organizations.

```bash
yarn mercato upgrade_actions actions list --tenant <uuid> --organization <uuid>
yarn mercato upgrade_actions actions up --tenant <uuid> --organization <uuid>
yarn mercato upgrade_actions actions up --tenant <uuid> --organization <uuid> --action <id> --version <version> [--allow-tenant-wide]
yarn mercato upgrade_actions actions down --tenant <uuid> --organization <uuid> --action <id> --version <version>
```

`up` without `--action` applies pending organization-scoped actions and lists the tenant-wide
ones it skipped. A tenant-wide action runs only when targeted with `--allow-tenant-wide`. `down`
reverts only an action that declares `down`; every shipped action is forward-only. Reverting the
deployment binary does not undo any action.

## File-agent attachment inputs enforce read permissions (#9117)

OpenCode file-agent runs with nonempty `__files.attachments` now require the
execution principal to hold `attachments.view` and pass each attachment owner's
existing read policy. All inputs are authorized before storage reads, sandbox
writes, cached OCR disclosure, or billable OCR. Previously accepted runs that
lacked these permissions now fail. Empty envelopes retain their behavior.

**Clients and custom runtimes:** submit only files the execution principal may
read. Custom callers of `stageAttachments` must supply that principal as `userId`
for nonempty envelopes. A direct run uses its authenticated subject; workflow
runs use the resolved workflow principal: the configured execution grant, or
otherwise the initiating user and then the definition creator. Audit-only `runAs`
does not replace that principal. A denial fails the run before the model is prompted; do not retry
it with a more privileged identity.

**Operators:** review existing file-agent and workflow grants for
`attachments.view` and the protected owner's read requirements. Grant only
intended access through existing permissions and record sharing. No environment,
startup, dependency, or database migration is required. Already staged files,
model input, and cached OCR from earlier unauthorized runs are not revoked or
erased by this change; assess affected run artifacts and retention using your
existing incident process. Rolling back restores the authorization bypass.

Maintainer @pkarw explicitly acknowledged the steps 1–3 security exception on
2026-11-13 in the task conversation; [the acknowledgment is recorded on the PR](https://github.com/open-mercato/open-mercato/pull/9127#issuecomment-6852864115).
QA sign-off remains separate. See the
[migration and compatibility specification](.ai/specs/enterprise/agent-orchestrator/next/2026-06-26-agent-attachments-and-artifacts.md#migration--backward-compatibility).

## Optional process DI root (#8989)

`OM_PROCESS_CONTAINER_ROOT=on` enables generation-owned registration/bootstrap with isolated caller scopes. It defaults to off pending workload qualification. Existing `createRequestContainer()` calls retain separate EntityManagers and mutation boundaries. No schema migration is required.

Custom module/app registrars continue through the legacy builder unless explicitly audited and marked with `defineProcessDiRegistrar`. Use `asScopedService` for factories that need the resolving caller; never capture a process root as the request container. Module DI overrides and custom event buses also select the legacy builder to preserve registration and subscriber ordering. See the request lifecycle documentation for setup hooks, counters and explicit event-context boundaries.

## Customer interactions decryption helper (#6082)

`applyDecryptedFields(item, decryptedRecord, encryptedFields)` remains available at
`@open-mercato/core/modules/customers/api/interactions/decryptedFields`. The helper
is deprecated and eligible for removal in 0.12.0 at the earliest.

For a page whose items share a response shape and use the same field names as
its decrypted records, import `createDecryptedFieldsOverlay` from the same path.
Create it once with a map of organization IDs to encrypted field lists, then call
the returned function with each item, its decrypted record, and its organization
ID. If your item and record use different spellings for a field, align their
keys before switching. The existing helper continues to resolve those spellings
independently during the deprecation period.

See the [interaction decryption spec](.ai/specs/2026-12-04-customers-interaction-decryption-overlay.md).

## Backend API documentation permission (#3810)

`/backend/docs` now requires `api_docs.view`. Staff without that feature lose the
backend resource page and its navigation entry; public `/docs/api` and JSON/Markdown
exports keep their current policy. Existing tenants: run
`yarn mercato auth sync-role-acls` for default admins, or explicitly grant the
feature to intended custom roles. Superadministrator access is preserved. Clients
that link to the backend page must allow for permission denial. No database
migration, environment change, or startup-command change is required.

## Promotions: `codes/use` is retry-safe and code uses are reversible (SPEC-055 Release 5, step PR1a)

**Behaviour change (`POST /api/promotions/codes/use`).** The route is now idempotent per
`(codeId, cartId, orderId ?? null)`. A repeat call while an unreverted `CodeUsage` row
exists for that tuple returns `200 { ok: true }` without consuming the code again and
without re-checking eligibility. Before, a repeat call consumed a multi-use code a second
time, or failed with `422` for a single-use or exhausted code. The check runs again under
the `Code` row lock, so two concurrent repeats write one usage row. Callers that omit
`orderId` share one replay key per cart: a second, intentional use of the same code for the
same cart without `orderId` is no longer consumed. The same applies to
`promotionsService.useCode()` and the `promotions.code.use` command.

**Additive.**

- `codes/use` and `UseCodeInput` accept an optional, nullable `orderId`. Pass it when the
  order already exists: reversal by order matches only rows written with it.
- `promotion_code_usages` gains the nullable columns `cart_id`, `order_id`,
  `generated_code_id` (FK to `promotion_generated_codes`, on delete set null) and
  `reverted_at`, plus the indexes `promotion_code_usages_cart_idx` and
  `promotion_code_usages_order_idx` (`Migration20261119224920_promotions`). Rows written
  before the migration keep `cart_id`/`order_id` NULL and can never be reverted.
- New command `promotions.code.use.revert` and `PromotionCodeService.revertCodeUse`: given a
  `cartId` or an `orderId` (400 when neither; both together match the union of the two
  keys, so prefer `orderId` alone), marks each unreverted `CodeUsage` row
  `reverted_at`, decrements `Code.used` of a static code (reactivating it only when it was
  exhausted) or reactivates the one `GeneratedCode` a dynamic use deactivated. Rows are never
  deleted. There is no HTTP route; nothing calls it yet (the order-lifecycle subscribers
  ship in step PR1b).
- `PromotionsService` gains `revertCodeUse?` as an **optional** member, so a third-party
  replacement of the DI-replaceable facade still type-checks. Callers must check that it
  exists and fail closed when it does not.

**Action:** run `yarn db:migrate`. A caller that relied on a repeat `codes/use` consuming
the code again must send a distinct `orderId` per use.

## Payment gateway scoped not-found responses (#9441)

Capture, refund and cancel now return HTTP 404 when the transaction is missing,
deleted or outside the caller's tenant/organization scope. Previously the scoped
lookup failure was reported as a provider 502. Missing and foreign records share
the same localized not-found response, before provider calls or operation writes.
Treat this 404 as a final invalid transaction/scope request rather than retrying it
as a provider outage; genuine provider errors remain 502. Status refresh also
preserves the scoped not-found 404 if the transaction disappears after its first
read. Missing-adapter and unrelated typed provider failures retain their previous
502 response. A capture reservation first observed under the cancellation lock
returns the documented `payment_cancel_captured_funds` code with the existing
reservation message.
No schema, configuration, route or successful-payment migration is required.
The capture/cancel serialization fix from #8224 is included: cancellation holds
the transaction lock through provider completion, and capture reserves its exact
amount against that same row. Protected current-head financial QA remains open.

## Deal loss reasons seeded by customers (#8801)

`customers` now seeds the `sales.deal_loss_reason` dictionary (key unchanged); `seedSalesStatusDictionaries` and `mercato sales seed-statuses` no longer create it. Existing tenants get it from the `customers.seed-deal-loss-reasons` upgrade action; as a fallback run `mercato seed:defaults --module customers` or `mercato sales backfill-deal-loss-reasons`. Seeding restores a deleted loss-reason dictionary, because the deal-lost dialog needs it, and keeps tenant-set colors and icons.

`backfillDealLossReasonDictionary` and `BackfillDealLossReasonDictionaryResult` exported from `sales/lib/dictionaries` are deprecated (removal no earlier than 0.12.0); import them from `@open-mercato/core/modules/customers/lib/dealLossReasons`.

## Event subscribers and worker jobs receive the real DI container (eComm Release 5, step F2)

**Additive (`events`, `cli`, `shared`).** `SubscriberContext` gains an optional `container`: the real DI container behind `ctx.resolve`. Its lifetime is the scope that `ctx.resolve` already uses:

- **Inline delivery:** the container of the caller that resolved the event bus — the current API request or queue job container, also when `OM_BOOTSTRAP_CACHE` replays the bus into later requests and under `OM_PROCESS_CONTAINER_ROOT`. It is never the container that ran `bootstrap`, except for an emit outside any request or job scope through the global bus. The emitter and every other inline subscriber of that request share this container. A `register()` call on it therefore stays for the rest of that request or job, and is not undone when the handler returns.
- **Queued delivery (events worker):** the job's own per-job container, created for that job and dropped after it. When no job container is passed, the bus's container is used only if the bus's own resolver is used too, so `ctx.resolve` and `ctx.container` always share one scope.

`CreateBusOptions.container`, the optional second argument of the `createScopedEventBusFactory` caller factory, and the fifth `EventBus.dispatchQueued(..., container?)` argument carry it. A queue worker's job context gets `container` too, but only when the per-job container factory returns one with `register()` (`WorkerJobContainer.register?` is new and optional). Queued subscribers for the same event run concurrently and share the job container. Only change a registration from a queued subscriber if the change is safe for every subscriber in that job. A subscriber that needs a private override before nested command resolution cannot get one by changing a registration in this shared container. Inline subscribers must not override registrations on `ctx.container` unless the change may apply to the entire emitter scope. For private registrations on a real Awilix container, create a child with `createScope()`, register the override there, resolve scoped services such as `promotionsService` from that child, and dispose it when finished. The parent and sibling scopes keep their own registrations. `@open-mercato/shared/lib/di/scopedContainer` adds `buildScopedContainerFromResolve(resolve)`, a fallback overlay for callers that only hold a bound `resolve`. Its `register()` is visible only to its own callers, not to services already bound to the real container. Subscribers that read only `ctx.resolve` are unchanged.

**Behaviour change (`forms`).** Three `forms` subscribers read `ctx.container` and never got one. `forms.pdf-snapshot.submitted` failed with a `TypeError` on every delivery; the other two swallowed the error and did nothing. They now run:

- `forms.pdf-snapshot.submitted` (`forms.submission.submitted`) enqueues the PDF snapshot of a submitted form. The snapshot is stored as a submission attachment of `kind: 'snapshot'`, so it appears in the submission's attachments and in the GDPR export.
- `forms.consent-projector.submitted` (`forms.submission.submitted`) writes consent records for submitted consent fields and emits `forms.consent.recorded`.
- `forms.invitation-email` (`forms.invitation.sent`) sends the reminder e-mail. It sends it only for `forms.invitation.send` (send and resend). `forms.invitation.create` already e-mails the personal link and now marks its `forms.invitation.sent` payload with the additive optional field `source: 'create'`, which the subscriber skips; send and resend emit `source: 'send'`.

The Forms emitters pass the persisted tenant and organization in event options. Invitation reminders, consent projection and snapshot generation require both identifiers and load the record within that scope. Queued events created before this change can lack those options and are skipped by these handlers.

If you relied on a submission having no attachments, filter out `kind: 'snapshot'`. If you consume `forms.invitation.sent` and want to tell the two paths apart, read `source` (absent on events emitted before this release).

## Notification mark-all-read follows the bell scope (#9244)

`PUT /api/notifications/mark-all-read` now marks exactly the unread in-app
notifications visible to the authenticated recipient in the selected tenant.
With an organization selected, this includes its visible child organizations and
tenant-wide notifications. With no organization selected and restricted organization
access, notifications outside the visible organizations stay unread. The returned
`count` and `notifications.read` events follow that same set. Direct
`NotificationService.markAllAsRead` callers supplying only `organizationId` retain
their existing behavior. No request or response fields change; no data migration
is required. Integrations that expected a different bulk scope should use explicit
per-notification actions for their intended set.

## Entity translation authorization and field registration (#9139)

`GET /api/translations/:entityType/:entityId` now requires the target record's view
permission. PUT and DELETE require its manage permission. All three operations
also require their existing translation feature and a live target in the
effective tenant and organization. Unregistered entity types and unregistered
PUT field keys return 400. Missing permissions return 403. Missing targets
return 404. Stored keys outside the registration are omitted from reads, lists,
and view exports. PUT responses now also filter translations to fields visible
to the caller. Clients should read only registered, permitted fields from the
returned translations.

**Clients** should register each translated text field in the module's `translations.ts`
and regenerate the application. Request translation operations for existing
records using a caller with the corresponding target permission. Pass the
registered entity type as the fourth argument to `applyLocalizedContent`.

**Operators** should review legitimate translation roles and grant the matching target
view or manage permissions where appropriate. Review existing translation rows
for values entered before the permission checks, including values on fields
that are still valid. Remove or replace suspect content through authorized
translation operations. Rows for unregistered or missing targets require
operator cleanup. No schema migration is required.

### Staff report-history money permissions (#8595)

Report-sheet event metadata now honors `staff.timesheets.rates.view`. Callers without it receive nonfinancial counts, rounding and export details, with close/unlock totals and currency omitted. This repairs an unauthorized disclosure; authorized output is unchanged. Consumers must treat omitted monetary metadata as unavailable. No database or operator migration is required.

## SSO configuration and SCIM authority (#9014)

**Operators:** deploy the additive `sso_configs.authorization_user_id` migration
and `sessions.sso_provenance` migrations before application code. Existing SSO configurations have no trusted author and
must be reviewed and saved by an authorized human administrator before SSO
authentication or provisioning resumes. Review the issuer, credentials, domains,
and complete role mappings. Each mapped role name must match exactly one live
role in the tenant (case-insensitive): a mapping to a missing or ambiguous role
now blocks saving the configuration and denies every SSO sign-in and SCIM
operation through it, instead of being skipped. Revoke and replace old SCIM
tokens: their creator must now be known and retain `sso.scim.manage`. Keep password break-glass access
available while performing this rollout. Disabling/deleting an unsafe config
remains available without reauthorization.

SSO role grants and existing-account links now require the config author's current
grant authority; SCIM mutations also require the token creator's authority. Author
deletion/demotion or a target's later elevation can therefore block sign-in and
provisioning. Audit historical SSO grants, identities, direct ACLs, and sessions
and revoke unauthorized access; the fix does not automatically repair past
compromise. New SSO sessions stop authorizing access and refresh when their
configuration changes or loses authority. Users should sign in again after an
authorized administrator resolves the issue. Revoke suspect pre-upgrade sessions
explicitly because they lack configuration provenance. Rolling back application
code reintroduces the vulnerability.

**Clients and module authors:** HTTP payloads, URLs, and response schemas are
unchanged. Pass the authenticated `actorUserId` to direct config/token service
calls, retain the injected authorization service, and handle 403 authorization
errors through existing error handling. Provenance is server-managed; do not
accept it from request bodies. Legacy acceptance cannot be bridged safely because
it retains the escalation path. A named human maintainer must approve the
emergency compatibility waiver before merge; automated review cannot grant it.

[Specification](.ai/specs/enterprise/2026-11-15-sso-authority-ceiling.md).


## `sync_akeneo` no longer requires `sales` (#9211)

`sync_akeneo` now declares `requires: ['integrations', 'data_sync', 'catalog', 'progress']`.
`sales` is an optional peer: with it disabled, product import still runs and skips
channel-bound offers and prices, logging the `sync_akeneo.sales_channels_unavailable`
warning. `progress`, which import jobs already used, is now an explicit requirement; it was
previously enabled transitively through `sales` → `customers`. Apps that pass
`yarn generate` today are not newly rejected, and no action is needed unless your app
relied on `sync_akeneo` to force `sales` (and its `customers` chain) on. No API, schema
or configuration change. See
[module dependencies](apps/docs/docs/architecture/module-dependencies.mdx).

## MFA removal audit history (#9144)

**Users and clients:** removing an MFA method can no longer be undone through
audit history, including entries created before this upgrade. Enroll a new factor
to replace a removed one. Audit snapshots no longer expose `secret` or
`providerMetadata`; consumers must not depend on these fields or undo payloads.
The removal endpoint and its success response are unchanged.

**Operators:** stop old application and worker writers and deploy the fixed code
to every replica. Apply `Migration20261115120000_mfa_removal_audit_redaction`
through the normal upgrade process before restoring audit access. It scrubs
credential snapshots, nested undo payloads and recorded credential changes from
`security.mfa.method.remove` history, drops stored replay input, and clears undo
tokens across all tenants, including deleted logs and undo traces. No schema
change is required. Encrypted command IDs are located using the dedicated
unencrypted MFA resource kind. Encrypted snapshot, payload and change columns
are erased completely, including their non-sensitive contents; audit resource
identifiers remain available. Redaction is irreversible; rollback cannot recover secrets.
Secure or expire historical exports, replicas and backups separately, and rerun
redaction before exposing a restored backup. Treat any previously exposed MFA
credentials as compromised and have affected users remove/re-enroll factors;
log cleanup does not revoke factors already restored through the old undo path.

The security exception to the compatibility bridge requires named human
maintainer approval acknowledging the waiver before merge.

The encrypted-history selector assumes the default audit map leaves
`resource_kind` plaintext and that only MFA removal uses
`security.mfa_method`. Before upgrading a customized installation, review its
maps and audit producers: encrypting that resource kind prevents selection,
while another encrypted command sharing it has its JSONB/undo data scrubbed.
Such deployments need an adapted, key-aware cleanup before audit access resumes.
See the [migration specification](.ai/specs/enterprise/implemented/SPEC-ENT-001-2026-02-17-security-module-enterprise-mfa.md#mfa-removal-audit-hardening-9144).

## Deal detail header inputs and `CollapsibleGroup.fieldCount` deprecated (#8552)

The deal detail page moved stage changes from a header dropdown to the clickable stage strip in
`PipelineStepper` and replaced the Won / Lost buttons with a "Close deal" menu under the header
actions. The inputs that fed the old presentation stay accepted and are marked `@deprecated`:

- `DealDetailHeader` `stageOptions`, `currentStageId`, `onStageChange`, `isStageSaving`: when a
  caller passes `stageOptions` together with `onStageChange` for an open deal, the header still
  renders a stage menu (`StageSelectMenu`) in its action cluster, disabled while the form is dirty
  or saving. The built-in page no longer passes them; it passes `onStageChange` and
  `stageChangeDisabled` to `PipelineStepper` instead.
- `PipelineStepper.footer`: still rendered under the stage strip, separated by a rule, with and
  without stages. The built-in page renders closure controls through
  `DealDetailHeader.secondaryActions`.
- `DealClosureActionBar.embedded`: accepted and ignored. The bar is a popover trigger and draws no
  card, so there is nothing to embed.
- `CollapsibleGroupProps.fieldCount` (`@open-mercato/ui/backend/crud/CollapsibleGroup`): accepted
  and ignored; the group title no longer shows the "N fields" counter.

Below the `sm` breakpoint `PipelineStepper` now shows a "Move stage" menu next to the current
stage, so narrow screens keep the quick stage change the header dropdown used to provide.

All of these stay for at least one minor release after 0.10.0 and are tracked in
`.ai/specs/2026-04-06-crm-detail-pages-ux-enhancements.md`. No database migration is required.

## CRM preset enables the scheduler (#8804)

New apps scaffolded with `create-mercato-app --preset crm` now enable the
`scheduler` module. Without it, `communication_channels` registers no polling
schedules, so connected IMAP and Gmail mailboxes received new mail only after a
manual "Poll now", and Gmail push watches were never renewed. With the default
`QUEUE_STRATEGY=local`, `mercato server dev` and `mercato server start` start the
scheduler automatically once the module is enabled (`AUTO_SPAWN_SCHEDULER`
defaults to on), so new apps need no extra step.

**Existing `crm` apps:** add `{ id: 'scheduler', from: '@open-mercato/scheduler' }`
to `src/modules.ts` (the package is already a template dependency), then run
`yarn generate` and `yarn db:migrate` for the scheduler tables. The schedules are
registered when defaults are seeded or an organization is created, so
organizations that already exist need them seeded once:

```bash
yarn mercato seed:defaults --module communication_channels
yarn mercato seed:defaults --module integrations
yarn mercato seed:defaults --module ai_assistant
yarn mercato auth sync-role-acls
```

Each command is idempotent. The `integrations` and `ai_assistant` runs register
the integration health probes and the AI assistant cleanup jobs, which those
modules also skip without a scheduler. `auth sync-role-acls` grants the
scheduler's default role features (`scheduler.*` for admins,
`scheduler.jobs.view` for employees) to existing tenants, which `seed:defaults`
does not do for the built-in roles. The profile page "My communication channels"
now warns when a connected channel relies on polling but no scheduler is enabled
or the organization's poll schedule is missing or disabled, and
`GET /api/communication_channels/me/channels` returns an additive
`automaticSyncEnabled` boolean that drives that warning.

## Eval cases may declare tool mocks (#9648, A-4)

**Additive (enterprise `agent_orchestrator`, `ai-assistant` seam).** An eval-set case can declare hand-written tool results in `cases[].mocks` (`strict`, `ordered` or `any` matching, `output` or `error`, optional `required`). They answer tool calls before recorded fixtures, enter the manifest content hash and are reported per trial as used / unused / unmatched. `ToolReplayContext` gains the optional `lookup` and `observeHit` fields; the eval report gains the optional `cases[].trials[].mocks` and `environment.mocks`. `formatVersion` stays `1`. Cases without mocks behave and hash exactly as before.

**Action:** none. An older CLI rejects an eval-set file that uses `mocks` (the file schema is strict), so upgrade every CLI that runs such files.

## Trace content retention resumes from a cursor and can be scheduled for existing organizations (#9648, C-4)

**Fixed (enterprise `agent_orchestrator`).** The daily `trace-content-retention` worker used to scan only rows created in the seven days before the retention cutoff, at most 10,000 per run. Content stayed in storage when the worker did not run for a week, when `retentionDays` was lowered, or when an organization produced more rows than one run could read. The worker now keeps a per-organization cursor (tenant-scoped module config rows `agent_orchestrator` / `trace_content_retention_cursor:<organizationId>:<llm_span|context_bundle>`; no migration) and walks every `llm` span and context bundle created before the cutoff, resuming where the previous run stopped. A key that has not expired yet holds the cursor so the next run retries it (a failed delete does not; see below). The first run after the upgrade walks the whole history in batches over the following days and deletes content that the old window missed.

**Action:** organizations created before the retention worker shipped have no retention schedule, because setup registers it only for new tenants and organizations. Register it once with `yarn mercato agent_orchestrator trace-retention:schedule` (every organization; `--tenant <id>` / `--org <id>` narrow the set). It is an idempotent upsert, so running it again is safe. It needs the scheduler module.

**Behaviour change.** When deleting one expired storage key fails, retention now reports it (`reportError` code `agent_orchestrator.trace_content_retention_delete_failed`, plus a scoped warning log), moves the cursor past that row and does not retry the key on later runs. Before, such a key held the cursor and stalled retention for that tenant and organization. A scope whose storage is unavailable is still skipped without moving the cursor. **Action:** watch for that error code and remove the reported object from storage by hand if needed.

## `delegate_agent` only reaches the calling agent's declared sub-agents (#9648, B-13)

**Behaviour change (enterprise `agent_orchestrator`).** `agent_orchestrator.delegate_agent` used to run any registered `research` agent without `subAgents`, whichever agent called it. It now resolves the calling agent server-side (the native run context, or the OpenCode run session) and runs the target only when that agent lists it in `subAgents`. A call that belongs to no agent run returns `{ ok: false, error: 'no_active_run' }`; a target the calling agent did not declare returns `{ ok: false, error: 'sub_agent_not_allowed' }`. Both are returned as data, like the existing refusals.

**Action:** none for agents that delegate only to their declared `subAgents`. A client that called `delegate_agent` directly, outside an agent run (for example through `/api/ai_assistant/tools/execute` or an MCP client), must run the agent through its run route or an agent tool instead.

## File agents run on the native runtime by default (#9648, lightweight agent runtime Phase 3)

**Behaviour change (enterprise `agent_orchestrator`, additive `ai-assistant` seam).** File-defined agents (`agents/<id>/`, including their sub-agents) used to run on the OpenCode container. The loader now registers them with `runtime: 'native'` and builds a read-only ai-assistant definition for each one: object execution mode, `readOnly: true` with `mutationPolicy: 'read-only'` (mutation tools are stripped), and an allowlist of the agent's own tools plus `load_skill`/`run_skill_script` (when it has skills or local tools) and `delegate_agent` (when it declares sub-agents). The model gets a strict variant of the OUTCOME schema, but answers are still validated against the authored schema. OpenCode MCP tool names written in `AGENT.md` (`open-mercato_<module>_<tool>`) are rewritten to native names for allowlisted tools. The generated manifest is unchanged, so you do not need to regenerate it.

These agents stay on OpenCode:
- agents with an `artifact` outcome (they write files to `out/` and return through `submit_outcome`);
- every file agent when `OM_AGENT_FILE_AGENT_RUNTIME=opencode` is set;
- an agent whose native definition could not be built, or that the ai-assistant registry did not accept (registry unavailable, or the id already belongs to another agent). A warning names the agent.

An agent that falls back to OpenCode is not registered at all if it declares governance OpenCode cannot enforce (see the `GOVERNANCE.json` entry below).

**The file plane is OpenCode-only.** The native runtime has no sandbox filesystem. The generated manifest does not carry a `files` config, so an agent loaded from `agents/<id>/` runs natively even if its `AGENT.md` opts into files. The native runner drops a `__files` input envelope (with a warning) before the input is persisted or sent to the model. Only an entry registered directly with `registerFileAgent` and `files.enabled` stays on OpenCode.

**Timeout.** Native file-agent runs are bounded by `OM_AGENT_RUN_TIMEOUT_MS`, not `OM_OPENCODE_RUN_TIMEOUT_MS`. Both default to 5 minutes. If you raised the OpenCode value for slow file agents, raise `OM_AGENT_RUN_TIMEOUT_MS` too.

**No output repair.** On OpenCode, a file agent whose outcome failed validation got the errors back from `submit_outcome` and could resubmit, and an agent that stopped without an outcome got one reminder. On native, neither happens. An answer that the agent's OUTCOME schema rejects, or a tool loop that reaches its step limit without a final answer, fails the run as `AgentOutputInvalidError` with a `schema` guardrail check. Answers that the strict model schema rejected but the authored schema accepts still complete. A repair step may be added in a later release.

**Run label.** New file-agent runs persist `agent_runs.runtime = 'native'` instead of `'opencode'`. Older rows keep their label. Reports or dashboards that select file-agent runs by `runtime = 'opencode'` must also count `'native'`, along with the legacy `'in-process'` label from earlier native runs.

**Deprecated bridge.** `OM_AGENT_FILE_AGENT_RUNTIME=opencode` sends every file agent back to OpenCode and logs a deprecation warning once per process. Any other value, or no value, keeps the native default. The bridge lasts one minor version. It goes away with the OpenCode runtime in the decommission phase (Phase 6 of `.ai/specs/enterprise/agent-orchestrator/2026-07-07-lightweight-agent-runtime.md`), which also removes `submit_outcome`, the session store and the file plane.

**Action:** for file agents with a `proposal` or `research` outcome, raise `OM_AGENT_RUN_TIMEOUT_MS` if they need more than 5 minutes. If a file agent now fails because it runs out of steps before answering, raise `maxSteps` in its `AGENT.md` frontmatter and run `yarn generate`. Nothing else is required. Set `OM_AGENT_FILE_AGENT_RUNTIME=opencode` only as a temporary fallback while you fix an agent that misbehaves on the native runtime.

## File-defined agents declare governance in `GOVERNANCE.json` (#9648, B-3)

**New (enterprise `agent_orchestrator`).** A file agent (`agents/<id>/`, also its sub-agents) can ship an optional `GOVERNANCE.json` with the `principal`, `integrity`, `untrustedInputs` and `modelSettings` keys `defineAgent` accepts. They are validated with the same parsers and enforced by the native runtime: principal provisioning and `toolAcl: 'intersect'`, output-integrity rules, untrusted-input screening and agent-level model settings. Agents without the file are unchanged, including their agent version.

**Behaviour change.** Fail-closed cases: an agent whose `GOVERNANCE.json` does not validate is not registered (a warning names the agent and the rule). An agent that has to run on OpenCode — `artifact` outcome, `OM_AGENT_FILE_AGENT_RUNTIME=opencode`, or a failed native registration — and declares `untrustedInputs`, `modelSettings`, a principal in `intersect` mode (declared, or inherited from `OM_AGENT_TOOL_ACL_MODE=intersect`) or a `prepare_step` integrity rule is not registered either, because OpenCode cannot enforce them. Call-time `callSettings` sent to an agent on OpenCode used to be dropped silently; the run now refuses with `agent_call_settings_unsupported` before any run row is written, and `POST /api/ai_assistant/ai/run-object` answers `422 dispatch_option_unsupported`. `AiAgentDispatchDeniedCode` (and so the exported `AgentToolDenyCode`) gains the additive `agent_call_settings_unsupported` member; an exhaustive `switch` over it needs a new case.

**Action:** none unless you run file agents on OpenCode and send `callSettings` to them — drop the settings or move the agent to the native runtime.

## Agent traces stop reporting settings the provider dropped (#9648, B-10)

**Behaviour change (enterprise `agent_orchestrator`, additive `ai-assistant` field).** A native agent trace used to record every requested call setting under `gen_ai.request.*`, even one the provider dropped with an `unsupported` warning. The OpenAI Responses API drops `seed`, and OpenAI reasoning models drop `temperature` and `topP`. Those settings are now left out of `gen_ai.request.*` and listed in the new span attribute `om.params.ignored`. The trace page shows them as "Ignored by the model", and OTLP exports the same key. `runAiAgentObject` exposes the toolless call's provider warnings as an optional `warnings` field. Traces recorded before this change are not rewritten.

## Agent run doors accept call-time model settings (#9648, B-10)

**Additive (enterprise `agent_orchestrator`, core `workflows`).** `POST /agents/{id}/run`, `POST /agent-api/agents/{id}/run`, `POST /runs/{id}/rerun` (optional body) and the workflow `INVOKE_AGENT` activity (`config.callSettings`) accept `callSettings`, using the same contract as `POST /api/ai_assistant/ai/run-object`: strict keys, capped values, no `providerOptions`. The Playground gains a **Model settings** section. Before this change these doors ignored a `callSettings` key without a word. They now validate it (422 on a bad value) and apply it.

**Behaviour change:** when a caller sends non-empty `callSettings` to an agent that runs on OpenCode (an `artifact` file agent, any file agent under `OM_AGENT_FILE_AGENT_RUNTIME=opencode`, or one that fell back from native registration) through these doors, it now gets `422 agent_call_settings_unsupported` instead of a run on the agent's defaults. A workflow step with `callSettings` on such an agent fails. Calls without `callSettings` are unchanged. The ai-assistant dispatcher path (`run-object`, MCP agent tools) preserves the B-3 refusal for OpenCode agents. A stored workflow definition whose `INVOKE_AGENT` config already carried a `callSettings` key (ignored until now) is validated when the step runs. Out-of-range values, unknown keys and `{{context.*}}` tokens (they interpolate to strings) fail the step. A rerun does not reuse the original run's call settings: pass them again in the body. `modelSettings.maxOutputTokens` is a default, not a ceiling. Callers allowed to run an agent can raise it up to 32768. `allowRuntimeOverride: false` does not apply to `callSettings`.

## Refused MCP calls are audited on the HTTP and dev servers (#9648, B-2)

**Behaviour change (`ai_assistant`).** `mcp:serve-http` and `mcp:dev` now write the `ai_assistant.mcp_tool_call` access-log row for calls the MCP SDK refuses before the tool handler runs, as the stdio server already did. A call for an unknown tool, or for a tool hidden by the exposure config, the mutation mode or the caller's ACL, records `outcome: 'denied'` / `errorCode: 'NOT_FOUND'`; arguments rejected by the input schema record `outcome: 'invalid_input'` / `errorCode: 'VALIDATION_ERROR'`. The result returned to the client is unchanged apart from an added `_meta.correlationId`. On all MCP servers and `/tools/execute`, `argKeys` in the audit row is now capped at 64 argument names of at most 128 characters. On `mcp:serve-http` the row is attributed to the request's verified principal (the `x-om-session-token` header user, else the API key), never to a `_sessionToken` argument.

**Action:** none. Expect more audit rows from clients that probe for tools; dashboards that read `outcome: 'denied'` as "permission denied" should also check `errorCode`.

## Agent trace artifacts are never stored unencrypted while encryption is on (#9648, B-6)

**Behaviour change (enterprise `agent_orchestrator`).** Offloads to `storage_s3` used to upload the payload as plaintext JSON whenever encryption did not take effect, even with tenant data encryption on. This covered full-content trace capture (LLM request/response and context payload), full run output, tool request/response, integrity evidence and agent-produced file artifacts. With `TENANT_DATA_ENCRYPTION` on, these writes now fail closed when the `tenantEncryptionService` is not registered, the KMS is unhealthy, or no DEK can be resolved. Nothing is uploaded and the caller degrades as it does when storage is unavailable. Trace steps record the new `om.content.status = encryption_unavailable` value (the trace UI says so), the context bundle keeps `payloadRef = null`, and file artifacts are reported as failed captures. Runs never fail because of this.

**Where you see it.** The run's **Files** card on the trace page says how many agent-produced files were not stored and why, for example "2 file(s) produced by the agent were not stored: tenant data encryption was unavailable" (or "file storage was unavailable"). The count and reason are stored on an `artifact.capture` system span of the run (no migration) and returned as the additive `captureFailure` field of `GET /api/agent_orchestrator/runs/:id/artifacts`. A run output or tool request/response that was too large to keep inline and could not be offloaded shows the same reason under its preview; the truncated summary carries the additive `offloadStatus` key. Run compare labels such a step `encryption_unavailable` instead of `not_captured`. The warning log `agent artifact capture did not store files` carries `runId`, `tenantId`, `organizationId`, `count` and `reason`, never file names or content.

With `TENANT_DATA_ENCRYPTION=false` nothing changes: artifacts are stored unencrypted, like every other encrypted column in that mode.

**Action:** none for deployments with a healthy KMS. With encryption on, a KMS outage now pauses content and file-artifact capture instead of writing plaintext. Blobs stored as plaintext by earlier versions stay readable; to remove them, delete them from the `agent-trace-content`, `agent-trace-artifacts` and `agent-run-artifacts` namespaces. Content retention expires only the `agent-trace-content` blobs (LLM request/response and context payload).

## Invoice delete checks the expected version under the row lock

`DELETE /api/sales/invoices` now locks the invoice row and compares the
`x-om-ext-optimistic-lock-expected-updated-at` header with the `updated_at` of the
locked row, as order delete already does. A delete whose invoice another request
edited after the route's version check now answers 409 `optimistic_lock_conflict`
instead of deleting the edited invoice. Deleting a missing or already deleted
invoice answers 404 instead of 500.
No migration or configuration change.

## Catalog price-kind seed keeps existing price kinds (#8104)

`seedCatalogPriceKinds`, `mercato catalog seed-price-kinds` and catalog
`seed:defaults` now only create a missing `regular` or `sale` price kind and no
longer change existing price kinds. On tenants with several organizations,
`regular`/`sale` keep their current `organization_id` instead of moving to the
organization being seeded (relevant to `sales/api/price-kinds`, which filters by
organization). A soft-deleted `regular` or `sale` is not restored, so restore it
before `mercato catalog seed-examples` or `seed-examples-bundle`.

A kind an admin deleted can be undone from the action log. Kinds soft-deleted by
earlier seed runs have no action-log entry and cannot be recreated through the API
(the `(tenant_id, code)` constraint covers deleted rows). Find them first, matching
`deleted_at` to the times `seed:defaults` ran:

```sql
select id, code, title, is_active, deleted_at from catalog_price_kinds
where tenant_id = '<tenant>' and deleted_at is not null;
```

Then restore each one:

```sql
update catalog_price_kinds set deleted_at = null, is_active = true, updated_at = now()
where tenant_id = '<tenant>' and code = '<code>';
```

The earlier active state is unknown, so check `is_active` after restoring. The SQL
bypasses cache invalidation: clear the CRUD/API cache (or restart the app)
afterwards. No migration is needed.

## Module events dispatch per request (#2963)

Module emitters (`createModuleEvents().emit`) now run inline subscribers against
the DI container built for the current API request or queue job, instead of the
container built most recently anywhere in the process. Before this fix, a
subscriber's `ctx.resolve('em')` (or `dataEngine`, `tenantEncryptionService`, …)
could return another concurrent request's services. Within one request nothing
changes: the latest container built during that request is used, as before.

The API dispatcher (`app/api/[...slug]/route.ts`) and the per-job worker handler
now open a request scope via `runInRequestScope` from
`@open-mercato/shared/lib/di/request-scope`. **Standalone apps** that keep a
customized copy of the catch-all API route should wrap their request handling in
`runInRequestScope(() => …)` the same way. Without it, emits fall back to the
global bus exactly as before. Code outside a scope (CLI commands, scheduler timers,
RSC pages) is unchanged. No configuration, database, route, event or DI-key change
is needed.

## Event-triggered workflow execution identity (#9137)

Event payload `userId` and `actorUserId` remain data and no longer supply
workflow execution authority. Configure the workflow definition's explicit grant
for event-driven effects; manually authenticated starts retain their identity.

Persisted event-labelled instances whose initiator differs from their canonical
`trigger:<trigger_id>` marker now fail closed before execution or queued effect
dispatch, including inherited sub-workflows. Stop/drain workflow writers and
workers and update every app/worker replica together. Inventory affected records
within each tenant/organization, cancel through supported workflow controls,
audit prior effects, and restart required work with a trusted manual initiator or
a fresh configured event. Repeated retry, editing metadata or replaying an old
queue message as a user is not a repair. Historical effects are not undone.
No schema migration or automatic data rewrite is performed.

[Rollout, inventory predicate and coverage](.ai/specs/2026-11-16-workflow-event-identity-rollout.md).

## EUDR update undo conflicts (#9128)

Update undos for EUDR plots, risk assessments, product mappings, mitigation actions,
evidence submissions and statements now return HTTP 409 with code
`eudr.errors.undoConflict` when the record changed or was soft-deleted after the
logged update, or the action log has no `after` snapshot. Previously these undos
could return 200 and overwrite later edits. Clients must treat this refusal as
final: reload the record and re-apply the wanted change by hand. Do not retry the
same stale undo automatically. Edits lost to earlier undos are not recovered.

Undoing an evidence-submission update also recomputes its completeness score.
Forward updates and update undos now keep entity and custom-field writes in the
same parent-row transaction. Custom-field-only updates wait for an in-flight undo;
a failed reset rolls back both the row and its custom values before retry.
Own updates can still be undone newest first when their recorded content matches;
create/delete undos and forward commands are unchanged. No database migration,
configuration change, route, event or response-field migration is needed for this
fix. Restart application and worker processes together when deploying.

[Specification and coverage](.ai/specs/2026-07-06-eudr-compliance-module.md#migration--backward-compatibility).

## Production Compose tenant encryption key (#7231)

**Operators:** the production Docker starter, root compatibility copy and create-app
Compose template no longer provide a tenant encryption key; copied env examples are
blank too. Before initialization/serving, a shared preflight requires a unique key of
at least 32 UTF-8 bytes or configured HashiCorp Vault (`VAULT_ADDR` + `VAULT_TOKEN`).
It rejects the published key even if explicitly supplied. The effective lookup secret
must also be unique and at least 32 bytes: Vault-only installations require a dedicated
`LOOKUP_HASH_PEPPER`, and a weak explicit pepper cannot override a strong derived key.
Remote Vault requires HTTPS; HTTP is allowed only for exact `localhost`, `127.0.0.1`
and `[::1]` hosts, even when a fallback key is supplied. Existing strong preferred
and legacy keys retain their precedence; supported Vault configuration, its mount and
timeouts, and `LOOKUP_HASH_PEPPER` now reach all app/sidecar consumers consistently.
The check also applies when the encryption toggle is off; do not disable encryption
to bypass it. Generate new random material only for an installation without existing
encrypted data. Never regenerate keys on restart. Keys made only of a few repeated
characters, and other secrets published in this repository, are rejected as well.

**Local development:** when `yarn setup`, `yarn dev`, `yarn dev:ephemeral`, the
standalone `setup`/`dev` scripts or the `mercato` CLI create a missing `.env` from
`.env.example`, they now write a unique random `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`
into it only when neither the example nor process environment supplies a preferred
or legacy encryption key (`yarn setup` reuses the compose `.env` key), alongside the secrets the
starter already generated. An existing `.env` is never modified; one still carrying
the old published key keeps it until migrated.

**Existing data:** retain the old root/DEKs and lookup pepper securely. Replacing a
root alone makes tenant and system ciphertext unreadable; replacing the effective
pepper breaks old keyed lookups/login. Stop all writers and rehearse backup/restore
and the complete migration before cutover. The existing entity rotation command
supports previous derived roots through `TENANT_DATA_ENCRYPTION_OLD_KEY`, but does
not cover every system record, keyed hash, Vault DEK or inner credential envelope.
Affected installations need an audited owner-assisted migration for those cases;
keep them in maintenance until verified. Do not print secrets or pass old keys as
CLI arguments. Historical database copies sealed with the published key remain
suspect after rotation.

**Downstream app/module authors:** adopt the updated Compose environment and
preflight dependency together, keep every replica/sidecar consistent, and account
for custom ciphertext and hash fields in the operator's inventory. Existing weak/missing peppers require the documented hash inventory/backfill, and
remote HTTP Vault must move to trusted HTTPS while retaining its existing DEKs. No
runtime API, crypto format, KMS interface or schema changes are required. Do not bypass the
preflight when starting servers. A missing/unsafe configuration now prevents startup.

[Migration and rollback runbook](starters/docker/encryption-migration.md) ·
[Specification](.ai/specs/2026-11-01-7231-compose-encryption-key.md).
This narrow security removal requires a named human maintainer's emergency
compatibility waiver before merge; automated review cannot grant it.

## Communication channel concurrent writes (#8712)

Gmail history sync and push register/unregister now re-read channel state under a
row lock before committing. Stale Gmail pages no longer regress the sync cursor or
spawn another drain; push lifecycle writes preserve sync progress made while the
provider request was running. Late poll failures no longer replace a concurrently
recovered channel's status or error, emit stale reauth events, or schedule stale retries.
No API, schema, configuration, or client migration is required. Restart all workers
when deploying. Poll-success concurrency protection is tracked separately in #8711;
this fix does not replace it. Already ingested messages remain idempotent on replay.

## Catalog services and sales service lines

Catalog gains a Services surface (`/backend/catalog/services`, `/api/catalog/services`) guarded by
the new `catalog.services.view` and `catalog.services.manage` features. New tenants receive them
through the catalog role defaults (`employee` gets both; `admin` keeps `catalog.*`). **Existing
tenants must run `yarn mercato auth sync-role-acls`** so their roles pick up the features; until
then the Services page is hidden and the sales line dialog's Service lookup returns no results.
The service work-requirements editor only lists staff and resources the user may read
(`staff.view`, `resources.view`).

Sales quote, order, invoice and credit memo lines accept an optional `serviceId` (credit memo
lines also gain `kind`, default `product`). Apply the catalog and sales migrations. Writes now
reject a line that carries a `serviceId` without `kind: 'service'`, or a `serviceId` together with
a `productId`/`productVariantId` (400); `kind: 'service'` lines without a catalog `serviceId`
behave as before, including when edited in the line dialog. A new or changed `serviceId` must reference
a service in the caller's organization (quotes/orders: not archived; invoices/credit memos may keep a
service archived since the order). Shipments reject order lines that reference a catalog service, and a line with
shipped quantity can no longer change its kind or catalog references. Products navigation and
page titles now read "Products" instead of "Products & services". Line upserts accept an explicit
`null` to clear a line's unit, product, variant or catalog snapshot. Every quote/order line input
shape shares one line schema, so the change reaches `OrderLineCreateInput`, `OrderLineUpdateInput`,
`QuoteLineCreateInput`, `QuoteLineUpdateInput`, the `lines` items of `OrderCreateInput`,
`OrderUpdateInput`, `QuoteCreateInput` and `QuoteUpdateInput`, and the `lines` entries of
`OrderLineBulkUpsertInput` (with the matching
`POST /api/sales/orders`, `POST /api/sales/quotes`, line and bulk line request bodies): `quantityUnit`,
`productId` and `productVariantId` are now `string | null | undefined`, `catalogSnapshot` is
`Record<string, unknown> | null | undefined`, and each gains `serviceId?: string | null`. The `lines`
items of `InvoiceCreateInput`/`CreditMemoCreateInput` gain `serviceId` (credit memo lines also `kind`).
Code that reads these fields as non-nullable needs a type update. Editing a line without a product recomputes
its normalized quantity, unit and unit snapshot from the quantity and unit, replacing any values an API
caller supplied when creating the line.
When an update changes a line's product without naming a unit, the stored unit is kept if the new
product can resolve it and otherwise falls back to the new product's default unit, or to no unit when
the new product has none (previously this returned `uom.conversion_not_found` or
`uom.default_unit_missing`). Warranty replacement orders skip claim lines
whose catalog service has been archived and list them in the new additive `unavailableServiceLines`
field of the replacement-order response.

## Starter reuse and optional AI

`yarn setup` can continue with pre-existing services after an explicit interactive confirmation. It shows port owners and restart/health states and then leaves those containers untouched, using the URLs already configured in `.env`. Declining shows `yarn om stop` guidance for the original checkout. Non-interactive users must explicitly pass `--no-infra` to use external services.

AI provider setup is optional: press Enter or choose `0` to skip. Missing credentials no longer block non-interactive setup; configure them later to enable AI chat.

Before database setup, both setup entrypoints verify the configured PostgreSQL connection with a read-only query, every configured Redis consumer with authenticated PING, and Meilisearch through a protected API read. Incorrect credentials, missing access, and unreachable services stop setup with a service-specific error that omits credentials. Accepting existing services does not bypass this verification; pre-existing unhealthy services are offered for reuse before any container preparation or startup. Direct infrastructure startup retains its explicit retry behavior.

Reinstall behavior is unchanged: monorepo `yarn dev:greenfield` resets the configured database by default. Standalone `yarn setup` retains initialized data unless `--reinstall` is explicitly supplied.

The development diagnostics banner’s Retry button now invokes runtime recovery; a page reload alone no longer leaves the historical incident as the only outcome. Existing generation/health checks still determine whether recovery succeeded.

The CLI starts Next development processes with `NODE_ENV=development` so development CSP/debugging features work. Production server and background-process environment behavior is unchanged.

## `PersonCard` and `sectionSubtitle` deprecated (#7493)

`LinkedPeopleSection` now renders linked people through `DataTable` (extension table id
`customers.linked_people.list`) instead of mapping `PersonCard`, and its row actions are
`RowActions` items with the ids `open` and `unlink`.

`PersonCard` stays exported from `components/detail/PersonCard` with the same props and the same
standalone card markup, so existing callers need no change, and is marked `@deprecated`. New tables
should compose the exported `Person*Cell` components and `buildPersonRowActionItems` as `DataTable`
columns and row actions.

`LinkedPeopleSectionProps.sectionSubtitle` is still accepted and rendered, and is marked
`@deprecated`. The built-in company and deal sections no longer pass it, so their subtitle is gone.
Move any custom text out of the section, for example into `header`.

Both stay for at least one minor release. No database migration is required.

## Private attachment reads require the read capability (#8760)

Private original files, forced downloads, inline content and derived images now
require current `attachments.view` permission. Successful private byte responses
use `Cache-Control: private, no-store`, including cached thumbnails.
Same-scope authentication or knowing an attachment ID no longer suffices;
`attachments.manage` alone does not grant read access. Existing covering wildcards
and live superadmin grants follow the consolidated feature policy. Owner-policy
denials still apply, and public partition behavior and tenant/org isolation remain.

**Clients:** use an authenticated principal with the intended read grant and handle
403 responses. **Operators:** audit role, user and API-key ACLs before rollout,
grant read only to intended readers, deploy all byte-serving instances together,
and purge affected previously cached private responses where possible. No database
migration or stored-file rewrite is required. Previously downloaded content cannot
be recalled. A binary rollback reopens the bypass; block private byte routes at the
deployment boundary before an unavoidable rollback.

This intentional security tightening requires named human maintainer approval of
the Emergency Security Exception before merge; automated review cannot grant it.
[Policy and migration specification](.ai/specs/2026-11-05-private-attachment-read-permission.md).

## Search writes honor entity strategy pins (#5930)

SearchService direct and bulk writes now honor each registered entity's existing
`strategies` restriction; an explicit empty list writes to no strategy. Unpinned
entities, fulltext content, and null-source behavior are unchanged. No client,
configuration, or database migration is required. After upgrading all workers,
operators whose entities previously reached an excluded writer should purge those
entities from that index using the existing cleanup operations. Existing vectors
and embedding-provider retention are not removed automatically.

## Archive limits for imported apps in create-mercato-app

`create-mercato-app --app` and `--app-url` now import through the same safe archive path as the new `--template`
flag. The download is streamed with a 64 MiB cap, and the archive may hold at most 10,000 entries (files and
directories) and 128 MiB of unpacked files. Only files and directories are allowed: a symbolic link, hard link,
device, FIFO, absolute path or `..` segment fails the import and names the path. The archive is inspected before
the target directory is created, so a rejected archive leaves nothing behind. Measured ready apps are far below
the limits (`ready-app-oss-prm`: 19.1 MB, 392 entries), and links were never part of the ready-app snapshot
contract. An app that hits a limit must be trimmed or have its links replaced by files; there is no override.

[Implementation specification](.ai/specs/2026-11-04-create-app-template-flag.md).

## Agent search answers honor domain policy (#7234)

When an allow-list or deny-list is configured, agent `web_search` and the settings
preview's top-level `answer` now return `null` instead of provider-generated prose
whose sources cannot be verified. Allowed result links and snippets remain available;
`diagnostics.answerWithheld: 'domain_policy'` explains withheld text. This also applies
to cached engine output and to answers whose denied sources disappeared during fusion.
No-policy searches are unchanged. Existing clients already accept nullable answers;
use the permitted results without disabling domain restrictions. The privileged
`agents.manage` preview still shows raw per-adapter comparisons, including blocked-hit
markers; those comparisons never enter agent context. No database migration or cache
purge is required. Credit to @AHKSammich for the finding/proof of concept in #7323;
this implementation was written independently for the enterprise module.

## Production Content Security Policy (#7264)

The main app and create-app template now use request nonces for scripts and style
elements. Production no longer allows inline scripts, eval, or connections to every
HTTPS/websocket origin. This is defense-in-depth hardening, not a confirmed XSS fix.

**App operators:** adopt the matching `next.config.ts`, `src/proxy.ts`, root layout,
and `AppProviders` changes together. Configure additional browser destinations at
both build and runtime with space-separated `OM_CSP_CONNECT_ORIGINS`,
`OM_CSP_SCRIPT_ORIGINS`, `OM_CSP_STYLE_ORIGINS`, and `OM_CSP_FRAME_ORIGINS`.
Only explicit HTTPS origins are accepted; connections also accept WSS origins.
For example, set `OM_CSP_CONNECT_ORIGINS="wss://custom.example.com https://telemetry.example.com"`
for a custom module's WebSocket and browser telemetry collector. The documents
package automatically supplies the origin of its validated
`NEXT_PUBLIC_DOCUMENTS_COLLAB_URL`, preserving its existing production loopback
gate (`OM_DOCUMENTS_COLLAB_INTEGRATION=1` only for integration environments).
Development additionally accepts explicit HTTP/WS origins and keeps its tooling
exceptions. Stripe.js and Link requirements come from the Stripe package; other
provider SDKs require their documented origins in the matching variable. Server
integration requests are unaffected by the browser policy.

**Module authors:** server components can read the generated `x-nonce` using
`headers()`; pass it to inline `<script>`/`<style>` elements and `next/script`.
Client components use `useContentSecurityPolicyNonce` from
`@open-mercato/ui/theme/ContentSecurityPolicyProvider` for trusted style elements.
The provider preserves the original document nonce during client navigation and
seeds webpack's nonce for Radix scroll-lock styles. Sandboxed `srcDoc` previews
inherit the parent's CSP too: pass the nonce to their trusted style elements and
any additional iframe meta policy, as the storefront branding preview does.
The webpack nonce does not configure every CSS-in-JS runtime. Use ordinary
nonced style elements or configure the styling library's own nonce integration.
Do not copy a nonce from user
input or persist it between document requests. Nonce-dependent pages render
dynamically; do not cache their HTML separately from its CSP response header.

Inline style **attributes** remain enabled through `style-src-attr` for React,
Radix positioning and charts. Inline style **elements** require a nonce. Image
and font permissions, route/DB contracts and the attachment sandbox are unchanged.

[Implementation specification](.ai/specs/2026-10-29-production-content-security-policy.md).

## Undoing entity translation changes (#9099)

Undo now returns HTTP 409 with code `translations.errors.undoConflict` when
the current translations conflict with the saved action. The server leaves the
translations unchanged. Refresh the record and inspect the current values
before retrying. A successful undo of a delete restores the original row ID.
No database migration is required.

Actions recorded before the upgrade retain their original snapshots. If a
translation was edited concurrently with one of those actions, verify its
history before undoing it.

Open Mercato `0.5.0` is our biggest release so far. It bundles more than 250 fixes and
improvements that landed after the Hackathon in Sopot, alongside several important
dependency and tooling upgrades. That combination is exactly why this document now exists:
to give downstream app and module authors one place to review the upgrade work that may
require code changes on their side.

This document lists backward-incompatible changes that users of the Open Mercato platform
must apply to their own modules, apps, and extensions when upgrading between framework
versions. It only covers **actionable** incompatibilities — library behavior that affects
code a downstream module author can plausibly write against.

For the platform's own contract-surface stability guarantees, see
[`BACKWARD_COMPATIBILITY.md`](BACKWARD_COMPATIBILITY.md).

For user-facing release highlights see [`CHANGELOG.md`](CHANGELOG.md).

Companion AI skills (one per upgrade window) live in
[`.ai/skills/om-auto-upgrade-<from>-<to>/SKILL.md`](.ai/skills/) and can mechanically migrate
most of the patterns listed below in a user's codebase.

---

## 0.9.0 → 0.10.0 (2026-11-23)

Companion skill: [`om-auto-upgrade-0.9.0-to-0.10.0`](.ai/skills/om-auto-upgrade-0.9.0-to-0.10.0/SKILL.md).

### Outbound email attachments: the hub fills `attachments` with bytes; `assembleRfc2822` is deprecated (#7098)

`send-as-user` accepts `attachments` (attachments-module ids with their owning record), and the
delivery command now passes them to `ChannelAdapter.convertOutbound({ attachments })` for adapters
whose capabilities advertise `fileSharing: true`. Each item carries the file bytes in the new optional
`NormalizedAttachment.content` and an empty `url`. The IMAP/SMTP and Gmail adapters now advertise
`fileSharing: true`; `baseEmailCapabilities` keeps `false`.

`assembleRfc2822` from `communication_channels/lib/email-mime` is deprecated in favor of the async
`composeEmailMessage` (nodemailer `MailComposer`), which the Gmail adapter now uses. Gmail messages
therefore fold long encoded headers and quote a display name only when it needs quoting
(`From: Alice <a@example.com>`).

`channelMetadata.outboundAttachments` is now a hub-owned key: `send-as-user` drops any value a
caller puts there. The integration helper `CapturedTestSeedEmail` (and `TestSeedCapturedMessage` in
`communication_channels/lib/test-seed`) keeps `content.attachments` unchanged: it records the
attachments handed to the adapter as before. The only items left out are the files the hub read from
the attachments module, which carry bytes and no URL. The new `content.attachmentDigests` holds a
version 1 digest (`version`, `fileName`, `mimeType`, `fileSize`, `sha256`) for every attachment
whose bytes the adapter holds — those hub-read files and decodable `data:` URLs; a remote URL is never
fetched or digested. Assert on the digests to check what was sent.

A `send-as-user` request that carried an `attachments` field used to be accepted with the field
silently dropped; the field is now validated, and the request is refused with 422 when it is malformed
or the mailbox cannot send it. A refusal carries a stable `code` next to `error`. A display-name
`filename` must keep the stored file's extension and follow the upload rules (no executable
extension, no control or bidirectional characters). `baseEmailCapabilities.supportedMimeTypes` gains
xlsx, docx, pptx, xls and doc. A channel connected before the upgrade keeps `fileSharing: false` in
its stored capability snapshot until it is reconnected; the hub reads the live adapter, so sending
works either way.

Adapters called directly (not through the hub): IMAP/SMTP now sends `attachment.content` and `data:`
URLs, and reports a server size rejection as `{ status: 'failed', error: '…message_too_large…' }`
instead of throwing; Gmail refuses an attachment that only has a remote `url` instead of dropping it.

`assembleRfc2822` is deprecated since 0.10.0 and kept unchanged; removal no earlier than 0.11.0.

**Action for module authors:** a custom adapter that advertises `fileSharing: true` must send
`attachment.content` when it is set (or use `resolveOutboundAttachmentBytes` from
`communication_channels/lib/outbound-attachments`) and must not fetch `attachment.url`. Tests that
assert the exact bytes of a Gmail outbound message may need the new header formatting. An
`attachmentService` override does not need the new optional `describeManyScoped` or `describeScoped`:
without them the hub validates attachments one by one through `describeScoped`, then `readScoped`.
An adapter whose provider allows a different total per message declares it in the new optional
`ChannelCapabilities.maxTotalBytes` (raw bytes; 25 MB when unset); `maxFileSize` stays the per-file
limit.

### Eval cases may declare tool mocks (#9648, A-4)

**Additive (enterprise `agent_orchestrator`, `ai-assistant` seam).** An eval-set case can declare hand-written tool results in `cases[].mocks` (`strict`, `ordered` or `any` matching, `output` or `error`, optional `required`). They answer tool calls before recorded fixtures, enter the manifest content hash and are reported per trial as used / unused / unmatched. `ToolReplayContext` gains the optional `lookup` and `observeHit` fields; the eval report gains the optional `cases[].trials[].mocks` and `environment.mocks`. `formatVersion` stays `1`. Cases without mocks behave and hash exactly as before.

**Action:** none. An older CLI rejects an eval-set file that uses `mocks` (the file schema is strict), so upgrade every CLI that runs such files.

### Trace content retention resumes from a cursor and can be scheduled for existing organizations (#9648, C-4)

**Fixed (enterprise `agent_orchestrator`).** The daily `trace-content-retention` worker used to scan only rows created in the seven days before the retention cutoff, at most 10,000 per run. Content stayed in storage when the worker did not run for a week, when `retentionDays` was lowered, or when an organization produced more rows than one run could read. The worker now keeps a per-organization cursor (tenant-scoped module config rows `agent_orchestrator` / `trace_content_retention_cursor:<organizationId>:<llm_span|context_bundle>`; no migration) and walks every `llm` span and context bundle created before the cutoff, resuming where the previous run stopped. A key that has not expired yet holds the cursor so the next run retries it (a failed delete does not; see below). The first run after the upgrade walks the whole history in batches over the following days and deletes content that the old window missed.

**Action:** organizations created before the retention worker shipped have no retention schedule, because setup registers it only for new tenants and organizations. Register it once with `yarn mercato agent_orchestrator trace-retention:schedule` (every organization; `--tenant <id>` / `--org <id>` narrow the set). It is an idempotent upsert, so running it again is safe. It needs the scheduler module.

**Behaviour change.** When deleting one expired storage key fails, retention now reports it (`reportError` code `agent_orchestrator.trace_content_retention_delete_failed`, plus a scoped warning log), moves the cursor past that row and does not retry the key on later runs. Before, such a key held the cursor and stalled retention for that tenant and organization. A scope whose storage is unavailable is still skipped without moving the cursor. **Action:** watch for that error code and remove the reported object from storage by hand if needed.

### `delegate_agent` only reaches the calling agent's declared sub-agents (#9648, B-13)

**Behaviour change (enterprise `agent_orchestrator`).** `agent_orchestrator.delegate_agent` used to run any registered `research` agent without `subAgents`, whichever agent called it. It now resolves the calling agent server-side (the native run context, or the OpenCode run session) and runs the target only when that agent lists it in `subAgents`. A call that belongs to no agent run returns `{ ok: false, error: 'no_active_run' }`; a target the calling agent did not declare returns `{ ok: false, error: 'sub_agent_not_allowed' }`. Both are returned as data, like the existing refusals.

**Action:** none for agents that delegate only to their declared `subAgents`. A client that called `delegate_agent` directly, outside an agent run (for example through `/api/ai_assistant/tools/execute` or an MCP client), must run the agent through its run route or an agent tool instead.

### File agents run on the native runtime by default (#9648, lightweight agent runtime Phase 3)

**Behaviour change (enterprise `agent_orchestrator`, additive `ai-assistant` seam).** File-defined agents (`agents/<id>/`, including their sub-agents) used to run on the OpenCode container. The loader now registers them with `runtime: 'native'` and builds a read-only ai-assistant definition for each one: object execution mode, `readOnly: true` with `mutationPolicy: 'read-only'` (mutation tools are stripped), and an allowlist of the agent's own tools plus `load_skill`/`run_skill_script` (when it has skills or local tools) and `delegate_agent` (when it declares sub-agents). The model gets a strict variant of the OUTCOME schema, but answers are still validated against the authored schema. OpenCode MCP tool names written in `AGENT.md` (`open-mercato_<module>_<tool>`) are rewritten to native names for allowlisted tools. The generated manifest is unchanged, so you do not need to regenerate it.

These agents stay on OpenCode:
- agents with an `artifact` outcome (they write files to `out/` and return through `submit_outcome`);
- every file agent when `OM_AGENT_FILE_AGENT_RUNTIME=opencode` is set;
- an agent whose native definition could not be built, or that the ai-assistant registry did not accept (registry unavailable, or the id already belongs to another agent). A warning names the agent.

An agent that falls back to OpenCode is not registered at all if it declares governance OpenCode cannot enforce (see the `GOVERNANCE.json` entry below).

**The file plane is OpenCode-only.** The native runtime has no sandbox filesystem. The generated manifest does not carry a `files` config, so an agent loaded from `agents/<id>/` runs natively even if its `AGENT.md` opts into files. The native runner drops a `__files` input envelope (with a warning) before the input is persisted or sent to the model. Only an entry registered directly with `registerFileAgent` and `files.enabled` stays on OpenCode.

**Timeout.** Native file-agent runs are bounded by `OM_AGENT_RUN_TIMEOUT_MS`, not `OM_OPENCODE_RUN_TIMEOUT_MS`. Both default to 5 minutes. If you raised the OpenCode value for slow file agents, raise `OM_AGENT_RUN_TIMEOUT_MS` too.

**No output repair.** On OpenCode, a file agent whose outcome failed validation got the errors back from `submit_outcome` and could resubmit, and an agent that stopped without an outcome got one reminder. On native, neither happens. An answer that the agent's OUTCOME schema rejects, or a tool loop that reaches its step limit without a final answer, fails the run as `AgentOutputInvalidError` with a `schema` guardrail check. Answers that the strict model schema rejected but the authored schema accepts still complete. A repair step may be added in a later release.

**Run label.** New file-agent runs persist `agent_runs.runtime = 'native'` instead of `'opencode'`. Older rows keep their label. Reports or dashboards that select file-agent runs by `runtime = 'opencode'` must also count `'native'`, along with the legacy `'in-process'` label from earlier native runs.

**Deprecated bridge.** `OM_AGENT_FILE_AGENT_RUNTIME=opencode` sends every file agent back to OpenCode and logs a deprecation warning once per process. Any other value, or no value, keeps the native default. The bridge lasts one minor version. It goes away with the OpenCode runtime in the decommission phase (Phase 6 of `.ai/specs/enterprise/agent-orchestrator/2026-07-07-lightweight-agent-runtime.md`), which also removes `submit_outcome`, the session store and the file plane.

**Action:** for file agents with a `proposal` or `research` outcome, raise `OM_AGENT_RUN_TIMEOUT_MS` if they need more than 5 minutes. If a file agent now fails because it runs out of steps before answering, raise `maxSteps` in its `AGENT.md` frontmatter and run `yarn generate`. Nothing else is required. Set `OM_AGENT_FILE_AGENT_RUNTIME=opencode` only as a temporary fallback while you fix an agent that misbehaves on the native runtime.

### File-defined agents declare governance in `GOVERNANCE.json` (#9648, B-3)

**New (enterprise `agent_orchestrator`).** A file agent (`agents/<id>/`, also its sub-agents) can ship an optional `GOVERNANCE.json` with the `principal`, `integrity`, `untrustedInputs` and `modelSettings` keys `defineAgent` accepts. They are validated with the same parsers and enforced by the native runtime: principal provisioning and `toolAcl: 'intersect'`, output-integrity rules, untrusted-input screening and agent-level model settings. Agents without the file are unchanged, including their agent version.

**Behaviour change.** Fail-closed cases: an agent whose `GOVERNANCE.json` does not validate is not registered (a warning names the agent and the rule). An agent that has to run on OpenCode — `artifact` outcome, `OM_AGENT_FILE_AGENT_RUNTIME=opencode`, or a failed native registration — and declares `untrustedInputs`, `modelSettings`, a principal in `intersect` mode (declared, or inherited from `OM_AGENT_TOOL_ACL_MODE=intersect`) or a `prepare_step` integrity rule is not registered either, because OpenCode cannot enforce them. Call-time `callSettings` sent to an agent on OpenCode used to be dropped silently; the run now refuses with `agent_call_settings_unsupported` before any run row is written, and `POST /api/ai_assistant/ai/run-object` answers `422 dispatch_option_unsupported`. `AiAgentDispatchDeniedCode` (and so the exported `AgentToolDenyCode`) gains the additive `agent_call_settings_unsupported` member; an exhaustive `switch` over it needs a new case.

**Action:** none unless you run file agents on OpenCode and send `callSettings` to them — drop the settings or move the agent to the native runtime.

### Agent traces stop reporting settings the provider dropped (#9648, B-10)

**Behaviour change (enterprise `agent_orchestrator`, additive `ai-assistant` field).** A native agent trace used to record every requested call setting under `gen_ai.request.*`, even one the provider dropped with an `unsupported` warning. The OpenAI Responses API drops `seed`, and OpenAI reasoning models drop `temperature` and `topP`. Those settings are now left out of `gen_ai.request.*` and listed in the new span attribute `om.params.ignored`. The trace page shows them as "Ignored by the model", and OTLP exports the same key. `runAiAgentObject` exposes the toolless call's provider warnings as an optional `warnings` field. Traces recorded before this change are not rewritten.

### Agent run doors accept call-time model settings (#9648, B-10)

**Additive (enterprise `agent_orchestrator`, core `workflows`).** `POST /agents/{id}/run`, `POST /agent-api/agents/{id}/run`, `POST /runs/{id}/rerun` (optional body) and the workflow `INVOKE_AGENT` activity (`config.callSettings`) accept `callSettings`, using the same contract as `POST /api/ai_assistant/ai/run-object`: strict keys, capped values, no `providerOptions`. The Playground gains a **Model settings** section. Before this change these doors ignored a `callSettings` key without a word. They now validate it (422 on a bad value) and apply it.

**Behaviour change:** when a caller sends non-empty `callSettings` to an agent that runs on OpenCode (an `artifact` file agent, any file agent under `OM_AGENT_FILE_AGENT_RUNTIME=opencode`, or one that fell back from native registration) through these doors, it now gets `422 agent_call_settings_unsupported` instead of a run on the agent's defaults. A workflow step with `callSettings` on such an agent fails. Calls without `callSettings` are unchanged. The ai-assistant dispatcher path (`run-object`, MCP agent tools) preserves the B-3 refusal for OpenCode agents. A stored workflow definition whose `INVOKE_AGENT` config already carried a `callSettings` key (ignored until now) is validated when the step runs. Out-of-range values, unknown keys and `{{context.*}}` tokens (they interpolate to strings) fail the step. A rerun does not reuse the original run's call settings: pass them again in the body. `modelSettings.maxOutputTokens` is a default, not a ceiling. Callers allowed to run an agent can raise it up to 32768. `allowRuntimeOverride: false` does not apply to `callSettings`.

### Refused MCP calls are audited on the HTTP and dev servers (#9648, B-2)

**Behaviour change (`ai_assistant`).** `mcp:serve-http` and `mcp:dev` now write the `ai_assistant.mcp_tool_call` access-log row for calls the MCP SDK refuses before the tool handler runs, as the stdio server already did. A call for an unknown tool, or for a tool hidden by the exposure config, the mutation mode or the caller's ACL, records `outcome: 'denied'` / `errorCode: 'NOT_FOUND'`; arguments rejected by the input schema record `outcome: 'invalid_input'` / `errorCode: 'VALIDATION_ERROR'`. The result returned to the client is unchanged apart from an added `_meta.correlationId`. On all MCP servers and `/tools/execute`, `argKeys` in the audit row is now capped at 64 argument names of at most 128 characters. On `mcp:serve-http` the row is attributed to the request's verified principal (the `x-om-session-token` header user, else the API key), never to a `_sessionToken` argument.

**Action:** none. Expect more audit rows from clients that probe for tools; dashboards that read `outcome: 'denied'` as "permission denied" should also check `errorCode`.

### Agent trace artifacts are never stored unencrypted while encryption is on (#9648, B-6)

**Behaviour change (enterprise `agent_orchestrator`).** Offloads to `storage_s3` used to upload the payload as plaintext JSON whenever encryption did not take effect, even with tenant data encryption on. This covered full-content trace capture (LLM request/response and context payload), full run output, tool request/response, integrity evidence and agent-produced file artifacts. With `TENANT_DATA_ENCRYPTION` on, these writes now fail closed when the `tenantEncryptionService` is not registered, the KMS is unhealthy, or no DEK can be resolved. Nothing is uploaded and the caller degrades as it does when storage is unavailable. Trace steps record the new `om.content.status = encryption_unavailable` value (the trace UI says so), the context bundle keeps `payloadRef = null`, and file artifacts are reported as failed captures. Runs never fail because of this.

**Where you see it.** The run's **Files** card on the trace page says how many agent-produced files were not stored and why, for example "2 file(s) produced by the agent were not stored: tenant data encryption was unavailable" (or "file storage was unavailable"). The count and reason are stored on an `artifact.capture` system span of the run (no migration) and returned as the additive `captureFailure` field of `GET /api/agent_orchestrator/runs/:id/artifacts`. A run output or tool request/response that was too large to keep inline and could not be offloaded shows the same reason under its preview; the truncated summary carries the additive `offloadStatus` key. Run compare labels such a step `encryption_unavailable` instead of `not_captured`. The warning log `agent artifact capture did not store files` carries `runId`, `tenantId`, `organizationId`, `count` and `reason`, never file names or content.

With `TENANT_DATA_ENCRYPTION=false` nothing changes: artifacts are stored unencrypted, like every other encrypted column in that mode.

**Action:** none for deployments with a healthy KMS. With encryption on, a KMS outage now pauses content and file-artifact capture instead of writing plaintext. Blobs stored as plaintext by earlier versions stay readable; to remove them, delete them from the `agent-trace-content`, `agent-trace-artifacts` and `agent-run-artifacts` namespaces. Content retention expires only the `agent-trace-content` blobs (LLM request/response and context payload).

### Invoice delete checks the expected version under the row lock

`DELETE /api/sales/invoices` now locks the invoice row and compares the
`x-om-ext-optimistic-lock-expected-updated-at` header with the `updated_at` of the
locked row, as order delete already does. A delete whose invoice another request
edited after the route's version check now answers 409 `optimistic_lock_conflict`
instead of deleting the edited invoice. Deleting a missing or already deleted
invoice answers 404 instead of 500.
No migration or configuration change.

### Catalog price-kind seed keeps existing price kinds (#8104)

`seedCatalogPriceKinds`, `mercato catalog seed-price-kinds` and catalog
`seed:defaults` now only create a missing `regular` or `sale` price kind and no
longer change existing price kinds. On tenants with several organizations,
`regular`/`sale` keep their current `organization_id` instead of moving to the
organization being seeded (relevant to `sales/api/price-kinds`, which filters by
organization). A soft-deleted `regular` or `sale` is not restored, so restore it
before `mercato catalog seed-examples` or `seed-examples-bundle`.

A kind an admin deleted can be undone from the action log. Kinds soft-deleted by
earlier seed runs have no action-log entry and cannot be recreated through the API
(the `(tenant_id, code)` constraint covers deleted rows). Find them first, matching
`deleted_at` to the times `seed:defaults` ran:

```sql
select id, code, title, is_active, deleted_at from catalog_price_kinds
where tenant_id = '<tenant>' and deleted_at is not null;
```

Then restore each one:

```sql
update catalog_price_kinds set deleted_at = null, is_active = true, updated_at = now()
where tenant_id = '<tenant>' and code = '<code>';
```

The earlier active state is unknown, so check `is_active` after restoring. The SQL
bypasses cache invalidation: clear the CRUD/API cache (or restart the app)
afterwards. No migration is needed.

### Event-triggered workflow execution identity (#9137)

Event payload `userId` and `actorUserId` remain data and no longer supply
workflow execution authority. Configure the workflow definition's explicit grant
for event-driven effects; manually authenticated starts retain their identity.

Persisted event-labelled instances whose initiator differs from their canonical
`trigger:<trigger_id>` marker now fail closed before execution or queued effect
dispatch, including inherited sub-workflows. Stop/drain workflow writers and
workers and update every app/worker replica together. Inventory affected records
within each tenant/organization, cancel through supported workflow controls,
audit prior effects, and restart required work with a trusted manual initiator or
a fresh configured event. Repeated retry, editing metadata or replaying an old
queue message as a user is not a repair. Historical effects are not undone.
No schema migration or automatic data rewrite is performed.

[Rollout, inventory predicate and coverage](.ai/specs/2026-11-16-workflow-event-identity-rollout.md).

### EUDR update undo conflicts (#9128)

Update undos for EUDR plots, risk assessments, product mappings, mitigation actions,
evidence submissions and statements now return HTTP 409 with code
`eudr.errors.undoConflict` when the record changed or was soft-deleted after the
logged update, or the action log has no `after` snapshot. Previously these undos
could return 200 and overwrite later edits. Clients must treat this refusal as
final: reload the record and re-apply the wanted change by hand. Do not retry the
same stale undo automatically. Edits lost to earlier undos are not recovered.

Undoing an evidence-submission update also recomputes its completeness score.
Forward updates and update undos now keep entity and custom-field writes in the
same parent-row transaction. Custom-field-only updates wait for an in-flight undo;
a failed reset rolls back both the row and its custom values before retry.
Own updates can still be undone newest first when their recorded content matches;
create/delete undos and forward commands are unchanged. No database migration,
configuration change, route, event or response-field migration is needed for this
fix. Restart application and worker processes together when deploying.

[Specification and coverage](.ai/specs/2026-07-06-eudr-compliance-module.md#migration--backward-compatibility).

### Production Compose tenant encryption key (#7231)

**Operators:** the production Docker starter, root compatibility copy and create-app
Compose template no longer provide a tenant encryption key; copied env examples are
blank too. Before initialization/serving, a shared preflight requires a unique key of
at least 32 UTF-8 bytes or configured HashiCorp Vault (`VAULT_ADDR` + `VAULT_TOKEN`).
It rejects the published key even if explicitly supplied. The effective lookup secret
must also be unique and at least 32 bytes: Vault-only installations require a dedicated
`LOOKUP_HASH_PEPPER`, and a weak explicit pepper cannot override a strong derived key.
Remote Vault requires HTTPS; HTTP is allowed only for exact `localhost`, `127.0.0.1`
and `[::1]` hosts, even when a fallback key is supplied. Existing strong preferred
and legacy keys retain their precedence; supported Vault configuration, its mount and
timeouts, and `LOOKUP_HASH_PEPPER` now reach all app/sidecar consumers consistently.
The check also applies when the encryption toggle is off; do not disable encryption
to bypass it. Generate new random material only for an installation without existing
encrypted data. Never regenerate keys on restart. Keys made only of a few repeated
characters, and other secrets published in this repository, are rejected as well.

**Local development:** when `yarn setup`, `yarn dev`, `yarn dev:ephemeral`, the
standalone `setup`/`dev` scripts or the `mercato` CLI create a missing `.env` from
`.env.example`, they now write a unique random `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`
into it only when neither the example nor process environment supplies a preferred
or legacy encryption key (`yarn setup` reuses the compose `.env` key), alongside the secrets the
starter already generated. An existing `.env` is never modified; one still carrying
the old published key keeps it until migrated.

**Existing data:** retain the old root/DEKs and lookup pepper securely. Replacing a
root alone makes tenant and system ciphertext unreadable; replacing the effective
pepper breaks old keyed lookups/login. Stop all writers and rehearse backup/restore
and the complete migration before cutover. The existing entity rotation command
supports previous derived roots through `TENANT_DATA_ENCRYPTION_OLD_KEY`, but does
not cover every system record, keyed hash, Vault DEK or inner credential envelope.
Affected installations need an audited owner-assisted migration for those cases;
keep them in maintenance until verified. Do not print secrets or pass old keys as
CLI arguments. Historical database copies sealed with the published key remain
suspect after rotation.

**Downstream app/module authors:** adopt the updated Compose environment and
preflight dependency together, keep every replica/sidecar consistent, and account
for custom ciphertext and hash fields in the operator's inventory. Existing weak/missing peppers require the documented hash inventory/backfill, and
remote HTTP Vault must move to trusted HTTPS while retaining its existing DEKs. No
runtime API, crypto format, KMS interface or schema changes are required. Do not bypass the
preflight when starting servers. A missing/unsafe configuration now prevents startup.

[Migration and rollback runbook](starters/docker/encryption-migration.md) ·
[Specification](.ai/specs/2026-11-01-7231-compose-encryption-key.md).
This narrow security removal requires a named human maintainer's emergency
compatibility waiver before merge; automated review cannot grant it.

### Communication channel concurrent writes (#8712)

Gmail history sync and push register/unregister now re-read channel state under a
row lock before committing. Stale Gmail pages no longer regress the sync cursor or
spawn another drain; push lifecycle writes preserve sync progress made while the
provider request was running. Late poll failures no longer replace a concurrently
recovered channel's status or error, emit stale reauth events, or schedule stale retries.
No API, schema, configuration, or client migration is required. Restart all workers
when deploying. Poll-success concurrency protection is tracked separately in #8711;
this fix does not replace it. Already ingested messages remain idempotent on replay.

### Starter reuse and optional AI

`yarn setup` can continue with pre-existing services after an explicit interactive confirmation. It shows port owners and restart/health states and then leaves those containers untouched, using the URLs already configured in `.env`. Declining shows `yarn om stop` guidance for the original checkout. Non-interactive users must explicitly pass `--no-infra` to use external services.

AI provider setup is optional: press Enter or choose `0` to skip. Missing credentials no longer block non-interactive setup; configure them later to enable AI chat.

Before database setup, both setup entrypoints verify the configured PostgreSQL connection with a read-only query, every configured Redis consumer with authenticated PING, and Meilisearch through a protected API read. Incorrect credentials, missing access, and unreachable services stop setup with a service-specific error that omits credentials. Accepting existing services does not bypass this verification; pre-existing unhealthy services are offered for reuse before any container preparation or startup. Direct infrastructure startup retains its explicit retry behavior.

Reinstall behavior is unchanged: monorepo `yarn dev:greenfield` resets the configured database by default. Standalone `yarn setup` retains initialized data unless `--reinstall` is explicitly supplied.

The development diagnostics banner’s Retry button now invokes runtime recovery; a page reload alone no longer leaves the historical incident as the only outcome. Existing generation/health checks still determine whether recovery succeeded.

The CLI starts Next development processes with `NODE_ENV=development` so development CSP/debugging features work. Production server and background-process environment behavior is unchanged.

### `PersonCard` and `sectionSubtitle` deprecated (#7493)

`LinkedPeopleSection` now renders linked people through `DataTable` (extension table id
`customers.linked_people.list`) instead of mapping `PersonCard`, and its row actions are
`RowActions` items with the ids `open` and `unlink`.

`PersonCard` stays exported from `components/detail/PersonCard` with the same props and the same
standalone card markup, so existing callers need no change, and is marked `@deprecated`. New tables
should compose the exported `Person*Cell` components and `buildPersonRowActionItems` as `DataTable`
columns and row actions.

`LinkedPeopleSectionProps.sectionSubtitle` is still accepted and rendered, and is marked
`@deprecated`. The built-in company and deal sections no longer pass it, so their subtitle is gone.
Move any custom text out of the section, for example into `header`.

Both stay for at least one minor release. No database migration is required.

### Search writes honor entity strategy pins (#5930)

SearchService direct and bulk writes now honor each registered entity's existing
`strategies` restriction; an explicit empty list writes to no strategy. Unpinned
entities, fulltext content, and null-source behavior are unchanged. No client,
configuration, or database migration is required. After upgrading all workers,
operators whose entities previously reached an excluded writer should purge those
entities from that index using the existing cleanup operations. Existing vectors
and embedding-provider retention are not removed automatically.

### Archive limits for imported apps in create-mercato-app

`create-mercato-app --app` and `--app-url` now import through the same safe archive path as the new `--template`
flag. The download is streamed with a 64 MiB cap, and the archive may hold at most 10,000 entries (files and
directories) and 128 MiB of unpacked files. Only files and directories are allowed: a symbolic link, hard link,
device, FIFO, absolute path or `..` segment fails the import and names the path. The archive is inspected before
the target directory is created, so a rejected archive leaves nothing behind. Measured ready apps are far below
the limits (`ready-app-oss-prm`: 19.1 MB, 392 entries), and links were never part of the ready-app snapshot
contract. An app that hits a limit must be trimmed or have its links replaced by files; there is no override.

[Implementation specification](.ai/specs/2026-11-04-create-app-template-flag.md).

### Agent search answers honor domain policy (#7234)

When an allow-list or deny-list is configured, agent `web_search` and the settings
preview's top-level `answer` now return `null` instead of provider-generated prose
whose sources cannot be verified. Allowed result links and snippets remain available;
`diagnostics.answerWithheld: 'domain_policy'` explains withheld text. This also applies
to cached engine output and to answers whose denied sources disappeared during fusion.
No-policy searches are unchanged. Existing clients already accept nullable answers;
use the permitted results without disabling domain restrictions. The privileged
`agents.manage` preview still shows raw per-adapter comparisons, including blocked-hit
markers; those comparisons never enter agent context. No database migration or cache
purge is required. Credit to @AHKSammich for the finding/proof of concept in #7323;
this implementation was written independently for the enterprise module.

### Production Content Security Policy (#7264)

The main app and create-app template now use request nonces for scripts and style
elements. Production no longer allows inline scripts, eval, or connections to every
HTTPS/websocket origin. This is defense-in-depth hardening, not a confirmed XSS fix.

**App operators:** adopt the matching `next.config.ts`, `src/proxy.ts`, root layout,
and `AppProviders` changes together. Configure additional browser destinations at
both build and runtime with space-separated `OM_CSP_CONNECT_ORIGINS`,
`OM_CSP_SCRIPT_ORIGINS`, `OM_CSP_STYLE_ORIGINS`, and `OM_CSP_FRAME_ORIGINS`.
Only explicit HTTPS origins are accepted; connections also accept WSS origins.
For example, set `OM_CSP_CONNECT_ORIGINS="wss://custom.example.com https://telemetry.example.com"`
for a custom module's WebSocket and browser telemetry collector. The documents
package automatically supplies the origin of its validated
`NEXT_PUBLIC_DOCUMENTS_COLLAB_URL`, preserving its existing production loopback
gate (`OM_DOCUMENTS_COLLAB_INTEGRATION=1` only for integration environments).
Development additionally accepts explicit HTTP/WS origins and keeps its tooling
exceptions. Stripe.js and Link requirements come from the Stripe package; other
provider SDKs require their documented origins in the matching variable. Server
integration requests are unaffected by the browser policy.

**Module authors:** server components can read the generated `x-nonce` using
`headers()`; pass it to inline `<script>`/`<style>` elements and `next/script`.
Client components use `useContentSecurityPolicyNonce` from
`@open-mercato/ui/theme/ContentSecurityPolicyProvider` for trusted style elements.
The provider preserves the original document nonce during client navigation and
seeds webpack's nonce for Radix scroll-lock styles. Sandboxed `srcDoc` previews
inherit the parent's CSP too: pass the nonce to their trusted style elements and
any additional iframe meta policy, as the storefront branding preview does.
The webpack nonce does not configure every CSS-in-JS runtime. Use ordinary
nonced style elements or configure the styling library's own nonce integration.
Do not copy a nonce from user
input or persist it between document requests. Nonce-dependent pages render
dynamically; do not cache their HTML separately from its CSP response header.

Inline style **attributes** remain enabled through `style-src-attr` for React,
Radix positioning and charts. Inline style **elements** require a nonce. Image
and font permissions, route/DB contracts and the attachment sandbox are unchanged.

[Implementation specification](.ai/specs/2026-10-29-production-content-security-policy.md).

### Setup service isolation and remote database acknowledgement

Without a service flag `yarn setup` reuses configured services that answer and
verify, starts Compose on the configured ports when nothing answers, and starts
an isolated stack on free ports when the configured ports are held by something
unusable (another checkout's containers, rejected credentials). Without Docker
and without usable services it stops with a link to the README "Without Docker"
guide. Explicit flags (`--infra`, `--random-ports`, `--ephemeral`, `--no-infra` /
`--reuse-services`) are unchanged. Setup now claims the workspace dev session
before touching `.env` or containers; a second setup in a running checkout stops.

Before migrations or initialization against a non-loopback PostgreSQL target,
provide `--allow-remote-database=host:port/database` matching the target printed
by the guard. A bare flag prompts only in a terminal. Actual driver connection
parameters and the authorized connection snapshot determine the child target.

Isolated services use independent generated credentials and pinned images.
Random-stack v2 credentials are saved in ignored `.env` values and reused on
reruns. The `mercato-local-v2-*` namespace starts separate volumes; old random
stacks/data remain available and are not deleted or migrated. Development
bindings default to loopback. Explicit nonlocal Redis bindings require a Redis
password and matching URLs. Full-Docker deployment bindings are unchanged.

### Staff logout redirect status correction (2026-11-05, #7383)

`POST /api/auth/logout` now returns `303 See Other` with the same login Location, so browsers navigate with GET and reloading the login page does not resubmit a form. This supersedes the 307 status in the earlier logout notes, including refresh-cookie-only and cookieless requests.

**Action for integrators:** accept 303 instead of asserting 307 and follow Location with GET. Operators need no configuration or database migration. Session revocation, cookie expiry and events retain their current behavior, and other users of the shared redirect helper still default to 307. See [spec](.ai/specs/2026-11-05-logout-post-redirect.md).

### Production bootstrap superadmin credentials (#7809)

With `NODE_ENV=production`, `mercato init` now rejects missing, blank, or built-in placeholder superadmin passwords and enforces the configured `OM_PASSWORD_*` policy. `--skip-password-policy` and `--allow-weak-password` no longer bypass it in production. Development and test defaults remain unchanged.

Operators using starter or generated-app full-app Compose deployments must set a unique `OM_INIT_SUPERADMIN_PASSWORD` securely before first initialization or reinstall; the Compose `password` fallback is only usable outside production. Existing initialized databases still support `--skip-if-initialized` without bootstrap credentials. Bootstrap scripts must supply the secret via environment or `--password` and handle initialization failures. Do not store secrets in source control or logs.

This does not rotate existing credentials. If a deployment previously initialized with a predictable password, rotate the superadmin credential and review account access separately. No schema migration is needed. See [the specification](.ai/specs/2026-11-06-production-bootstrap-credentials.md#migration--backward-compatibility). Maintainer @pkarw approved the production-only emergency security exception on 2026-11-06; see the specification for the approval record. QA and validation remain required.

### Private next-interaction subjects (#8888)

Shared customer projections now return a NULL name for explicitly private email
interactions. The owner and temporarily authorized shared-mail readers still see
the subject in authorized interaction views. Historical undo/redo also redacts a
private or unresolved linked name. Clients should retain their unnamed-interaction
fallback; public/legacy/non-email subjects and manual names remain supported.

Apply the accompanying forward-only data migration and complete its declared
customer entity/profile query-index rebuilds before reopening affected reads.
Rebuild any configured fulltext/vector provider that previously indexed these
fields and verify synthetic old subjects are gone before reopening search. The
migration clears opaque encrypted values without decrypting them; rollback does
not restore private subjects. No schema, startup or configuration-format change.
See `.ai/specs/2026-11-07-private-next-interaction-projections.md` for validation limits.

### Setup verifies encryption before database reuse (#8913)

Setup migrations, initialization, reinstall and development recovery migrations now inspect existing database ciphertext with the configured tenant KMS and Forms key adapter before writes. Correct PostgreSQL credentials alone no longer permit reuse. Both monorepo and refreshed standalone setup scripts include this guard, including container initialization, migrations and role-ACL synchronization.

Keep the original `TENANT_DATA_ENCRYPTION` configuration, fallback/application key, historical Vault tenant keys and Forms master key. The starter preserves existing key/KMS configuration. Only a fresh, unconfigured environment with neither env file receives a unique new fallback key, shared by root and app configuration. Restore the original configuration; do not regenerate keys, rotate them, or use reinstall to bypass a rejection. No key or ciphertext migration is performed by the preflight.

Empty/new databases and migration-bookkeeping-only databases proceed normally. Populated plaintext-only databases need read-only resolution of existing tenant keys when encryption is enabled; they are reported as having no ciphertext proof. Unavailable KMS, missing keys, unknown scopes/formats, denied reads, RLS/foreign tables, unsupported binary stores, or proof exceeding 100,000 sampled candidate rows / 64 MiB / 60 seconds or 32 nesting levels block reuse. Custom Forms DI adapters and custom system encryption stores require administrator review; app bootstrap is deliberately not invoked. Use a separate empty database when the existing environment cannot be verified. Stop concurrent application writers during setup; a preflight snapshot cannot prevent external key rotation or subsequent concurrent writes. External encrypted files/object stores are outside the database proof.

Existing standalone applications must refresh `scripts/dev.mjs` and add `scripts/dev-encryption-preflight.mjs` together with the matching installed helper packages. No production dependency or database migration is required.

Container compatibility refusals exit with status `78` and are fatal even before role-ACL synchronization. Custom `SYNC_ROLE_ACLS_COMMAND` implementations should reserve status `78` for fatal configuration failures; other nonzero ACL-sync statuses retain the existing warning behavior.

The compatibility proof authenticates at most five candidate rows per store/key scope using server-side filtering; total plaintext table size is not a transfer limit. Known Documents CRDT binary columns are excluded. This is not a full historical ciphertext audit: unreadable values outside a sample may remain, and normal per-record runtime guards still apply. Optional dev auto-migrations warn and skip writes on a compatibility refusal; explicit setup/container initialization and migrations remain blocking.

### Customer comment update attribution (#8759)

Customer-comment body edits preserve the persisted author when `authorUserId` is omitted. Ordinary staff and API keys can no longer reassign or clear attribution through `customers.comments.update` / `PUT /api/customers/comments`; supplied author input is ignored while authorized body edits continue. API keys cannot override this even with superadmin privileges.

**Client migration:** omit `authorUserId` for body edits. Intentional corrections require a non-API-key superadmin session and an explicit active user in the comment's tenant, or explicit null to clear attribution. Omitted authors and unchanged historical authors remain intact.

**Operator migration:** no database or startup changes are needed. Existing authors and audit history are not rewritten; review earlier attribution changes against independent evidence because prior unrestricted edits may have made stored attribution unreliable. API keys remain usable for ordinary edits but cannot perform attribution corrections.

**Compatibility:** Piotr Karwatka (@pkarw) explicitly approved the Emergency Security Exception on 2026-11-12, waiving deprecation steps 1–3 for this STABLE API/command narrowing; the dated ledger records the approval. No bridge can retain the old unrestricted assignment safely. See [the focused spec](.ai/specs/2026-11-05-customer-comment-author-attribution.md).

### Currencies adds opt-in official NBP average rates

The `currencies` module now provides the explicit-only `nbp_average` provider for NBP
tables A and B. It persists official `average` rates as foreign-currency-to-PLN values and
stores the NBP publication number in the nullable `exchange_rates.external_reference` column.
The migration is additive and existing `NBP` table-C buy/sell behavior is unchanged.

**Action for consumers:** existing unfiltered `ExchangeRateService` calls retain their
default-provider behavior. To request an official rate, call it with
`options: { provider: 'nbp_average', rateType: 'average' }`. Enable the separate
`nbp_average` fetch configuration only for organizations that should ingest these rates.
`externalReference` is provider-owned provenance and is deliberately read-only in manual
exchange-rate create/update payloads. The machine-readable `nbp_average` source is intentional;
the existing `NBP` and `Raiffeisen Bank Polska` source values remain frozen legacy spellings.

`POST /api/currencies/fetch-rates` keeps its previous request shapes during a bridge release: a
date-only `date` such as `2026-08-24`, an empty `providers` list (which continues to select the
default providers) and unknown request properties are still accepted, and unknown properties are
ignored instead of rejected. Arbitrary string provider entries, duplicate names and lists longer
than twenty entries remain accepted. Non-string entries and unparseable dates are rejected. A later
release will require a complete RFC 3339 timestamp, reject unknown properties and reject an empty
provider list; update callers that still send the legacy shapes before upgrading past the bridge.
### Money and exchange-rate amounts are arbitrary precision (exact decimals)

Money columns and `exchange_rates.rate` are now unconstrained `numeric`, and all built-in money math
uses exact decimals. Public contracts keep their `number` fields (a float copy) and gain
`<field>Exact` decimal strings, e.g. `SalesDocumentAmounts.grandTotalGrossAmountExact`,
`SalesLineCalculationResult.netAmountExact`, `CaptureResult.capturedAmountExact`.

**Action for module authors:**
- Calculation hooks / shipping or payment providers that only change `number` fields keep working; to
  keep full precision set the matching `<field>Exact` string too and do the math with
  `@open-mercato/shared/lib/decimal` instead of JS numbers.
- Payment gateway adapters should prefer `input.amountExact` and may return `capturedAmountExact` /
  `refundedAmountExact` / `amountExact`.
- Callers of `catalogBuyerPricingService.resolveLinePrice` should read `amountNetExact` /
  `amountGrossExact` and pass the tenant's currency decimals as `currencyDecimalPlaces`; the
  `number` fields stay as float copies. Cart and promotion money columns are unconstrained `numeric`.
- Code that compared stored amount strings literally (`'40.0000'`) must compare numerically: new rows
  are stored without scale padding. Catalog history responses retain at least four decimal places
  without truncating additional digits.
- The existing capture-ledger exports keep their fixed four-decimal bigint fields and signatures,
  including `CaptureAmounts`, `resolveCaptureAmounts`, `assertCaptureWithinRemaining`, and the
  reserve/settle/release helpers. They are deprecated and remain available until no earlier than
  0.11.0. Migrate to `ExactCaptureAmounts` and the corresponding `*Exact` helpers for exact decimals;
  exact reserve/release use decimal strings instead of bigint units.
- Staff rate resolvers keep receiving numbers in `ctx.entry.rateOverrideAmount` / `ctx.project.hourlyRate`
  and returning `number | null` from `resolve`. A resolver that needs digits beyond float precision can
  read `rateOverrideAmountExact` / `hourlyRateExact` and implement the optional `resolveExact(ctx)`.
- UI helpers keep their numeric results (`resolveCatalogPriceAmount`, `toSubmittedAmount`,
  `validateExchangeRateForm(...).rate`, `AdjustmentSubmitPayload.amountNet` / `amountGross`). Use
  `resolveCatalogPriceAmountExact`, `toSubmittedAmountExact`, `rateExact` and
  `amountNetExact` / `amountGrossExact` for the exact decimal strings.
- Payment gateway session, capture and refund requests with more decimals than the currency allows
  (e.g. `10.005` USD) now get a 400. Money inputs with more than 1000 significant digits or 300
  integer digits get a 400 on CRUD money endpoints (`withDecimalCaps` guards the number-coercing schemas); invalid payment gateway payloads get a 422.
- Positive gateway amounts whose required numeric copy underflows to zero, such as `1e-400`,
  are rejected with 422 as invalid payloads before a provider is called.
- The money migrations' `down()` narrows the columns back to their old precision: extra decimals are
  rounded away, and values beyond the old integer digits make the rollback fail with
  "numeric field overflow". Back up before rolling back.

### Web-search credentials must be re-entered when URLs change (#9118)

`PUT /api/agent_orchestrator/web-search/settings` now returns HTTP 400 when an adapter URL changes while any secret still contains the masked unchanged placeholder. This includes adding or removing an explicit URL, since omission can select a different built-in default. Clients must replace every masked secret with a fresh value or explicitly remove it before retargeting. Saves to unchanged destinations continue preserving hidden credentials.

Operators should review previous web-search destination changes and rotate credentials that may have been sent to an untrusted host. Existing credentials and destinations are not rewritten or rotated automatically. Startup, environment variables, configuration structure and database schema are unchanged; saving a changed destination now requires explicit credentials. See the [migration record](.ai/specs/enterprise/2026-07-11-agent-web-search-tool.md#credential-retargeting-protection-9118). Deprecation Protocol steps 1–3 were [waived by @kmrosiek](https://github.com/open-mercato/open-mercato/pull/9438#issuecomment-7583965661) under the Emergency Security Exception.

### Encryption maintenance safety confirmations (#6767)

Use `TENANT_DATA_ENCRYPTION_OLD_KEY` from your secret manager for key rotation with `entities rotate-encryption-key` and `auth rotate-encryption-key`. On both commands the deprecated `--old-key`/`--oldKey` compatibility bridge now requires `--allow-unsafe-old-key`; it still exposes the secret to operating-system process listings and should be used only for an unavoidable legacy invocation. No removal date is scheduled. `auth rotate-encryption-key` now also refuses an empty or whitespace-only `TENANT_DATA_ENCRYPTION_OLD_KEY` (and an empty `--old-key`) before touching the database.

`entities decrypt-database --deactivate-maps` now requires `--confirm-offline-maintenance <tenantUuid>`. Operators must stop all application, worker and integration writers, run the operation, and restart every replica before resuming writes. The CLI cannot discover every external writer or invalidate another process's cached policy. An organization-only sweep preserves tenant-wide fallback policies; use a complete tenant sweep for their retirement. Concurrent edits, changed policies or remaining ciphertext fail closed and keep policies active.

Existing scripts must supply the new explicit safety confirmations or use the safe environment-key path. Schemas, ciphertext formats, key derivation, routes and ordinary encrypted writes are unchanged. See [the safety specification](.ai/specs/2026-09-30-encryption-key-rotation-hardening.md) for the remaining online-retirement coordination limitation.

### `SearchResultPresenter.badge` is deprecated — no search UI renders it (#5716)

`SearchResultPresenter.badge` from `@open-mercato/shared/modules/search` has never been rendered. Fourteen modules populate it, #4886 taught the presenter enricher to re-translate it per request, and the vector index writes it to the `result_badge` column and reads it back — but the Cmd+K dialog, the topbar inline results and `/backend/search` all render only `title`, `subtitle` and `icon`. `git log -S"presenter.badge" -- packages/search/src/modules/search/frontend` is empty across the project's whole history. The spec that introduced the request-time re-render described the dialog as rendering the badge, which is what made the field read like a display seam; that description was aspirational and never matched the renderers.

The direction is not to start rendering it. #4886 also added `resolveEntityTypeLabel()` and the `search.entityType.<module>.<entity>` keys, and all three surfaces already render that label next to each result. Nearly every producer's badge holds the same per-entity-**type** string that label now carries — `search.entityType.customers.customer_person_profile` is "Person" against a `customers.search.badge.person` of "Person", `messages.message` is "Message" against a badge of "Message", and the same duplication holds for `resources`, `customer_accounts`, `staff`, `planner`, `sales` and `catalog`. Rendering `badge` would print the same word twice on those results.

Three producers used to be the exception — `wms`, `eudr` and `documents` had no `search.entityType.*` key, so their chips read `Wms · Warehouse Location` and the like while their badges held properly localized copy. #6006 added those keys (from each module's own `i18n/*.json`), so for them too the chip now carries the same localized label as the badge. One producer added since repeats the gap: `ecommerce` (#7142) sets a `'Store'` badge on `ecommerce:ecommerce_store` but declares no `search.entityType.ecommerce.ecommerce_store` key, so its chip still reads `Ecommerce · Ecommerce Store`. That key has to exist before `badge` is deleted; it does not change the decision.

The field is therefore deprecated rather than removed, and is **slated for removal in 0.11.0** (it was originally pinned to 0.9.0, which shipped before this change merged; 0.11.0 keeps at least one full minor of bridge). The same deprecation applies to `VectorResultPresenter.badge` in `@open-mercato/shared/modules/vector`, the sibling type written into the vector index — it is equally unrendered and retires at the same time. Nothing changes at runtime for downstream modules in this release: `badge` is still declared on both types, still accepted, still populated by 12 of the 14 in-repo producers, still localized per request, and still stored. Only the types' JSDoc changed, so no module breaks and no migration is forced yet.

The deprecation is also applied to the surfaces module authors read *before* writing a `search.ts`, so the field stops acquiring new producers: `packages/search/AGENTS.md` no longer describes `badge` as "shown next to title" and no longer sets it in its two authoring examples, the `hybrid-search.mdx` worked example no longer sets it, and the `example` module — which ships in the create-app template, so it seeds every newly scaffolded app — no longer populates it on either its `search.ts` or its `vector.ts`. Both modules migrated here perform the *whole* migration rather than just the deletion half: `search.entityType.warranty_claims.warranty_claim` and `search.entityType.example.todo` are added in all five locales, from each module's own dictionary, so the example an author copies demonstrates the replacement too.

**Action for module authors:** stop populating `presenter.badge` in your module's `search.ts` before 0.11.0, and move the value to whichever of the two replacements matches what it holds.

- **An entity-type label** (the common case — a constant like `'Document'` or one string per record kind): delete the `badge` and add a `search.entityType.<module>.<entity>` translation key instead. Every search surface already renders that label, so this is usually a pure deletion plus one key per entity; without the key the label falls back to a humanized `entityId` such as `Warranty Claims · Warranty Claim`. Declare the key in **your own module's** `i18n/*.json` — most existing keys happen to live in the search package, but `loadDictionary()` merges every module's dictionary into one flat namespace, so a `search.*` key contributed by any module resolves normally. The two modules this release migrates do exactly that: see `packages/core/src/modules/warranty_claims/i18n/en.json` and `apps/mercato/src/modules/example/i18n/en.json`.
- **Per-record detail** (a status, a counterparty, a date): append it to `subtitle`, which is rendered on all three surfaces.

The `result_badge` column, the Meilisearch document field and the vector round-trip are untouched here and retire separately once the deprecation window closes; dropping the presenter field itself needs no migration. The full rationale, the deprecation-protocol checklist and the 0.11.0 removal plan are in [`.ai/specs/2026-08-28-search-presenter-badge-deprecation.md`](.ai/specs/2026-08-28-search-presenter-badge-deprecation.md).

The one in-repo producer whose badge carried genuine per-record information was `warranty_claims`, which put the claim status there — so claim status was written, stored and never shown. It now appends the **localized** status to the subtitle (`Ada Lovelace — repair — In review`) via the existing `warranty_claims.status.*` keys, which are already translated in all five locales. Warranty-claim search results therefore gain a status segment in their subtitle; no other module's search output changes.
### SCIM token fingerprint rollout

SCIM rate-limit admission now uses an indexed SHA-256 fingerprint of the full bearer in `scim_tokens.token_lookup_hash`, alongside the existing bcrypt verifier. The new nullable column and index are additive; token format, management payloads, bcrypt verification, and organization scope stay compatible. Fingerprints and raw secrets must never be copied into tickets, logs, shell history, or token-management payloads. Newly issued tokens persist their fingerprint before the one-time token response is returned.

Operators must apply the included SSO migration through their normal approved deployment process **before** deploying the new application code. This change does not apply a migration or rotate credentials automatically. Deploy every app/worker instance before completing the cutover; old instances can still issue unenrolled tokens during a rolling deployment. Use the same authoritative database across replicas. The short-lived admission cache is an optimization; an enrolled token has an independent quota even when its cache entry expires or the cache restarts.

Existing tokens remain valid with a null fingerprint. An admitted successful bcrypt verification enrolls the original token using a tenant/organization/configuration-scoped compare-and-set guarded by active state and the exact bcrypt hash compared. Concurrent revocation or credential changes cannot enroll that stale credential. Existing token values cannot be reconstructed from bcrypt, so SQL alone cannot backfill them. Until enrollment, an old token remains vulnerable to shared unverified-budget exhaustion after cache loss. Do not declare the cold-token availability guarantee complete until the active unenrolled count is zero.

Use this **read-only, non-secret inventory** against the authoritative database, with appropriate operator access:

```sql
select tenant_id, organization_id, count(*) as active_unenrolled
from scim_tokens
where is_active = true and token_lookup_hash is null
group by tenant_id, organization_id;
```

A completed cutover returns no rows. The query exposes only tenant/organization identifiers and counts; do not select `token_hash` or `token_lookup_hash`. For each nonzero scope, identify its configurations and tokens through the existing admin UI or `GET /api/sso/scim/tokens?ssoConfigId=<config-id>` under that scope. That API continues to expose only safe token metadata.

1. **Enroll a retained credential:** trigger a normal sync through its existing IdP, or perform an existing `GET /api/sso/scim/v2/Users?count=1` using the credential from its secure store. A successful admitted request enrolls it without changing the secret. Follow normal secret-handling controls; do not paste the bearer into logs or shell history. If an ongoing flood prevents admission, use the rotation route below rather than raising quotas.
2. **Rotate an unavailable or blocked legacy credential:** as the scoped administrator, call existing `POST /api/sso/scim/tokens` with `ssoConfigId` and `name`, deliver the one-time new secret through the normal secure IdP configuration flow, verify provisioning succeeds, then revoke the replaced token with existing `DELETE /api/sso/scim/tokens/<id>`. The replacement is enrolled at creation and needs no warmup. Do not revoke a working credential before its replacement is confirmed.
3. Repeat the inventory after all instances have the new code and all affected IdPs have synced or rotated. Investigate every remaining active null row, including forgotten credentials; revoke unused tokens through the existing management API. Zero rows is the cutover acceptance condition. Test a newly issued token after cache clear while anonymous traffic exhausts the unverified bucket, and confirm a wrong-suffix token remains rate-limited.

No new enrollment API or CLI is required. Real credential rotation and migration application remain operator actions. Existing legacy authentication is retained during this bridge; the migration does not silently reject old tokens or mark their fingerprints populated. Manual QA and human security review are still required.

For rollback, revert application instances to code that does not read the new column before an operator runs the migration's `down`. The rollback removes only the new index/nullable column and preserves all token rows, bcrypt hashes, prefixes, and active/revoked state; it also removes the new persistent admission protection. No token secret changes as part of rollback.

<a id="signed-body-limits"></a>

### Signed Discord interactions and agent traces have finite body limits (#7241)

`POST /api/channel_discord/interactions` and `POST /api/agent_orchestrator/trace/ingest`
now accept at most 1,048,576 bytes (1 MiB) by default, using the existing shared
`OM_WEBHOOK_MAX_BODY_BYTES` positive safe-integer override. Invalid values use the
default. Declared or streamed overflow returns `413 { error: 'payload_too_large' }`
before signature verification, parsing, candidate lookup, or command execution.
Discord requests with invalid signature headers are rejected before body consumption.
Bodies exactly at the cap retain their existing verification and success behavior.

**Action for clients:** keep encoded bodies within the deployed cap. Runtime adapters
must reduce or split oversized traces into valid payloads, preserve ingestion
idempotency semantics, and sign each resulting body. Retrying unchanged oversized
payloads will continue to fail.

**Action for operators:** align ingress limits with the application cap. If legitimate
payloads exceed 1 MiB, set an appropriate finite `OM_WEBHOOK_MAX_BODY_BYTES` after
considering memory/concurrency and its effect on other shared bounded webhook readers.
No database migration, credential rotation, or stored-data repair is required.
See the [Discord migration section](.ai/specs/2026-06-19-discord-communication-channel-integration.md)
and [trace migration section](.ai/specs/enterprise/agent-orchestrator/next/2026-06-19-agent-trace-eval-capture.md).

### Encrypted custom fields in plaintext search fields (#7894)

Application-managed `SearchIndexer` calls now exclude encrypted custom-field keys
from fulltext document fields and vector fallback text, while preserving values
for hashed-token search. A failed definition lookup excludes every custom field
from those plaintext paths. Explicit source text and callback-generated metadata
are a separate protection tracked in #7874.

**Operator action:** reindex affected fulltext and vector data after upgrading;
previously indexed plaintext is not removed until records are rewritten. Review
any retention/export copies held by external search or embedding providers.

**Module author action:** application DI wires the resolver automatically. Code
constructing `SearchIndexer` manually must pass `encryptedCustomFieldKeysResolver`
to enable definition-based exclusions; omission preserves its legacy behavior.
Direct `SearchService.index`/`bulkIndex` clients can pass
`IndexableRecord.plaintextExcludedCustomFields` as an array of encrypted definition
keys, or `'all'` when definitions cannot be resolved. Both `cf:` and sanitized
`cf_` aliases are excluded. Omission preserves existing behavior, and `fields`
continues to reach the hashed-token strategy unchanged. Public routes, required
parameters, strategy IDs and queue payloads are unchanged.

<a id="issue-3805"></a>

### Direct AI tool mutations require agent policy (#3805)

`POST /api/ai_assistant/tools/execute` now returns HTTP 403 for tools declared `isMutation: true`, before invoking their handler, including for superadmins. Previously this endpoint allowed callers with the tool's write features to bypass the agent mutation policy, preview, and confirmation control plane. Read tools retain their existing behavior and response shape. The Emergency Security Exception is requested because keeping direct mutations working during a bridge release would preserve the bypass; named human maintainer sign-off is required before merge.

**Action for clients:** replace direct mutation requests with a registered agent's chat or run-object request (`/api/ai_assistant/ai/chat` or `/api/ai_assistant/ai/run-object`). Allowlist the tool on that agent and follow its effective tenant mutation policy, confirming pending actions when required. Client-supplied `approved`, agent policy, or pending-action fields do not authorize direct execution. Existing approved action confirmation and policy-permitted agent execution continue working.

**Action for operators:** deploy the fix, identify integrations using the direct endpoint for writes, and migrate them before relying on those writes. Review earlier direct mutation requests and affected records for changes without the expected approvals; the fix does not undo or retrospectively approve those writes. No stored credentials, pending actions, or data become unusable. See the [spec](.ai/specs/2026-10-31-issue-3805-direct-tool-mutation-approval.md) and [compatibility exception record](BACKWARD_COMPATIBILITY.md#3805-2026-10-31).

### Nested ACL wildcards now grant their matching enabled-module features (#5523)

Nested role and user ACL grants such as `sales.order.*`, `catalog.product.*`,
`auth.users.*`, and `security.mfa.*` were incorrectly discarded by the enabled-module
filter after the module registry initialized. They now resolve to their owning module
and participate in canonical authorization. This affects all enabled modules, not only
MFA notification recipients: existing stored nested wildcards can grant access that was
previously denied. Exact grants, module-level wildcards such as `security.*`, and global
`*` grants keep their existing semantics. Disabled modules, removed features, and tenant
or organization scope restrictions still take precedence.

**Action for operators before upgrading:** audit both role ACLs and per-user ACLs for
nested wildcard grants. Check the matching features in each enabled module and the users
who inherit those grants. If that access is not intended, remove the wildcard or replace
it with the explicitly approved feature IDs before upgrading; verify representative users
in their tenant and organization scopes after upgrading. No database migration or API
payload change is required. Module authors should use canonical scoped authorization and
must not rely on nested wildcards being filtered out. The notification design is tracked
in [PR #7618](https://github.com/open-mercato/open-mercato/pull/7618).

### Workflow steps may last longer than ~24.8 days; `StepInstance.executionTimeMs` is deprecated

A workflow step that lasted 2^31 ms (~24.86 days) or longer could not complete: `step_instances.execution_time_ms`
is a Postgres `integer`, so the flush that closed the step threw after the step's task had already committed. A
synchronous `WAIT` activity of that length resolved after 1 ms instead (Node's `setTimeout` ceiling), and a
`WAIT_FOR_CONDITION` step was forced to time out after 1000 polls whatever its own timeout said.

- `StepInstance.executionTimeMs` (`step_instances.execution_time_ms`) is now `@deprecated` and is written as `null`
  for a step longer than 2^31 − 1 ms. It was already `null` on every FAILED path. Derive a step's duration from
  `exitedAt - enteredAt`; the exact value still travels on the `STEP_EXITED` event (`eventData.executionTimeMs`).
  The column is scheduled for removal no earlier than 0.11.0; no migration ships now.
- A synchronous `WAIT` longer than one minute that is the last activity of its transition is now queued like an
  `async: true` WAIT, so the run parks in `WAITING_FOR_ACTIVITIES` instead of holding the request open. A synchronous
  WAIT longer than ~24.8 days anywhere else now fails with an explicit error instead of resolving early.
- `OM_WORKFLOWS_MAX_CONDITION_ATTEMPTS` is now the floor of the poll cap: each `WAIT_FOR_CONDITION` waiter may poll
  as many times as its own `timeout / pollIntervalMs` requires.

### MCP HTTP servers now bind to loopback by default (#2659, #2670)

`runMcpHttpServer` (`mcp:serve-http` / `yarn mcp:serve`, production) and `runMcpDevServer`
(`mcp:dev` / `yarn mcp:dev`, Claude Code / local testing) used to call `httpServer.listen(port,
...)` with no host, which binds every network interface (`0.0.0.0`/`::`) rather than loopback.
Neither server's intended client needs non-loopback reachability, so this widened the API-key
attack surface to anything with network reach to the host — worse for the dev server, which
authenticates a single API key once at startup and reuses that same superadmin-equivalent
context for every request afterward, with no per-request ACL re-check.

**Both servers now default to `127.0.0.1`.** Override with `--host` / `MCP_HTTP_HOST` for the
production server, `MCP_DEV_HOST` for the dev server.

**Action for operators who reach either MCP server over a non-loopback address** — a reverse
proxy, sidecar, container, or any other process connecting from outside the host's own loopback
interface: set the corresponding host override so the server keeps listening where that caller
expects it. Two shipped topologies already needed this and have been updated as part of this
change, as a reference for anything else you run:

- The `mcp` service in `docker-compose.fullapp.yml` / `docker-compose.fullapp.dev.yml` (and the
  `starters/docker/compose.fullapp*.yml` canonicals, and the `create-app` template) is reached
  by the `app` and `opencode` services over the internal compose network (`mcp:3001`), which is
  not loopback from the `mcp` container's own point of view. Both now set `MCP_HTTP_HOST:
  "0.0.0.0"` on that service — the network is internal and the port is not published, so this is
  not a new exposure, just an explicit opt-in matching the new default-loopback contract.
- `yarn dev`'s full-stack flow (`scripts/dev.mjs`) spawns this server on the **host** so the
  Dockerized OpenCode sidecar can reach it via `host.docker.internal`. On Docker Desktop that hop
  resolves to host loopback, so `yarn dev` keeps the loopback default there. On **native Linux**
  `host-gateway` is the bridge IP (e.g. `172.17.0.1`), which a loopback-only bind refuses, so
  `yarn dev` binds `0.0.0.0` on Linux only. Set `MCP_HTTP_HOST` to override either way — for
  example `MCP_HTTP_HOST=127.0.0.1 yarn dev` restores loopback on Linux. Standalone apps get
  the same behavior from the `create-app` template's `scripts/dev.mjs` / `scripts/dev-mcp.mjs`;
  an app scaffolded before this release must copy `resolveDevMcpHost` into its own copies.

No database schema, event id, or CLI command signature changes — only the new options
(`--host` / `MCP_HTTP_HOST` for `mcp:serve-http`, `MCP_DEV_HOST` for `mcp:dev`) and the changed
default.


### Passkey enrollment requires a WebAuthn registration response (#6800)

Enterprise Security no longer accepts the passkey confirmation shortcut
`{ credentialId, publicKey, challenge }`. The server previously stored that supplied public
key without verifying a WebAuthn registration ceremony. The legacy shape now returns
HTTP 400 without activating the pending method. The shipped browser UI already uses the
supported path.

**Client action:** call `POST /api/security/mfa/provider/passkey`, use its `clientData` options
with `navigator.credentials.create` or the SimpleWebAuthn browser registration helper, and
send the serialized credential to `PUT /api/security/mfa/provider/passkey` as
`{ setupId, payload: { response, label? } }`. Update fixtures that invented public keys to
use an actual or virtual authenticator. A disclosed challenge alone is insufficient.

**Operator action:** this upgrade does not delete or invalidate existing passkeys. Their
stored metadata cannot establish whether enrollment used the shortcut; a key with uncertain
provenance may still be suspect even though login requires a valid signed assertion. Audit
enrollment history and exposure, and arrange reset and re-enrollment through a trusted
ceremony where provenance is uncertain. Preserve alternate MFA/recovery access before a
reset to avoid locking users out. No database migration is needed.

This is the narrow Emergency Security Exception described in
[the enrollment specification](.ai/specs/enterprise/2026-10-01-passkey-enrollment-require-webauthn-attestation.md).
There is no compatibility flag because retaining the shortcut retains the flaw. Credit to @Sawarz for the
original report and proof of concept (#5296, #6710).

### Organization create undo retains a tombstone (#7663)

Undoing organization creation now sets `deleted_at`, deactivates the row and
detaches its parent instead of physically removing it. Redo restores the same
organization and preserves its original creation time. The tombstone reserves
its slug under the existing tenant-wide unique constraint; creating another
organization with that name uses the usual numeric slug suffix.

Consumers that inspect raw organization rows must exclude soft-deleted records
when listing active organizations. Supported list APIs already do so. No schema
migration is required. Existing replay logs remain readable; recreation restores
creation time from the stored after-snapshot when available. A historical log
that lacks that timestamp cannot recover the original time. Rolling back the
code does not remove tombstones or release their slugs.

### Agent page reads enforce domain rules before redirected egress (#7548)

`web_search` inline content and `web_fetch` now check agent domain rules before
each HTTP request, including redirects. Permitted inline content uses the final
page URL. Internal adapter services remain reachable under the operator's
separate `OM_WEB_SEARCH_ALLOW_PRIVATE_HOSTS` setting.

**Operator action:** with a nonempty domain allowlist or denylist, content reads
stay on guarded HTTP: automatic browser rendering is skipped and explicit
`render: 'always'` returns a blocked outcome. Keep domain restrictions configured;
rendered page reads require future browser redirect-policy enforcement. Restricted
searches bypass result caches automatically, including previously enriched entries.
No cache purge or database migration is needed.

**Adapter author action:** existing contract version 1 adapters remain supported
by the version 2 loader and shared contract-test kit. Adapters rebuilt against
the current `CONTRACT_VERSION` advertise version 2 and require a host supporting
version 2; upgrade the host before deploying those rebuilt descriptors.
Custom HTTP clients must honor the new optional
`HttpRequestInit.assertUrlAllowed(url)` callback, awaiting synchronous or async
assertions before DNS and transmission for initial requests and every redirect.
No tool input or result-field migration is required.

### Warranty claim line numbers must be unique within each live claim (#7306)

Creating or renumbering a line with a number already used by another live line now returns `409`, with a localized `error` and `code: warranty_claims.errors.duplicateLineNo`. Initial claim batches also reject duplicate resolved numbers, including collisions between explicit and default numbers. Valid inputs and automatic numbering remain unchanged.

An undo that would restore an occupied line number is refused before changing the line or totals. Remove the occupying line or move it to a free number through the API, then retry the same undo. Existing duplicates are not automatically renumbered. No database migration is required.

### QueryEngine rejects empty OR and unsupported filter operators (#7831)

`BasicQueryEngine` and `HybridQueryEngine` now throw `TypeError` for `{ $or: [] }`
(including nested occurrences) and unsupported field operators in object or array
filters. These predicates previously could be discarded, returning every otherwise
visible row. Objects mixing supported and unsupported operators are rejected too.

Module authors: omit an optional OR condition when no restriction is intended;
use `{ id: { $in: [] } }` to match nothing. Replace unsupported operators with
supported `FilterOp` values. Absent filters, `{}`, `[]`, and `{ $and: [] }` retain
their existing unconstrained meaning. Operators: audit custom modules and saved
filter presets before upgrading. No database migration or configuration change
is required. See the [filter specification](.ai/specs/implemented/2026-04-03-advanced-datatable-ux.md#migration--backward-compatibility).

### Advanced-filter all-of and staff role filters (PR #7996)

The built-in advanced-filter compilers now emit supported `$overlap` predicates
for `has_all_of`. Staff role filtering uses the same operator. Native SQL arrays,
JSONB string arrays, and custom-field value rows preserve their storage-specific
membership semantics. No schema migration or configuration change is required.

The approved additive `FilterOp` member `not_ilike` also accepts the existing
field-level `{ $not: { $ilike: pattern } }` compiler output. Plaintext patterns
retain PostgreSQL ILIKE wildcard/escaping semantics. Encrypted fields use scoped
hashed-token exclusion, including the tokenizer's minimum-length/prefix behavior
and order-independent multiword matching; arbitrary encrypted substring matching
is not promised. Known encrypted base fields reject unindexable terms or disabled
search. Custom-field/document plaintext remains literal, while encrypted values
without usable scoped evidence are excluded. Missing values and empty arrays do
not satisfy negation. Other negative forms remain unsupported and throw TypeError.
Downstream exhaustive switches over `FilterOp` must account for `not_ilike`; no
existing union member or signature is removed. There is no new HTTP 400 mapping.

### Workflow webhook responses have resource limits (#7814)

Each `CALL_WEBHOOK` attempt now defaults to a 30-second deadline covering the
outbound request and response-body consumption. Explicit activity timeouts
(`timeoutMs` or the legacy `timeout` duration) remain authoritative, including
values longer than 30 seconds, in both synchronous and queued execution. Every
attempt accepts at most 1 MiB of response bytes before UTF-8 decoding and JSON
parsing. Oversized or stalled responses fail the activity and cancel its body;
the existing retry policy still applies.

**Workflow author and operator action:** update webhook endpoints that exceed
the byte limit to return a small acknowledgement promptly. Configure an explicit
activity timeout for a slower endpoint, and move large results behind a separate
retrieval or asynchronous workflow.
Existing request configuration and successful response envelopes are unchanged.

### Extension-enabled table tests wait for registry registration (#7484)

Standalone-app tests or isolated hosts that render a `DataTable` with `perspective`
or `extensionTableId`, or call `useInjectionDataWidgets`, must register both injection
registries before expecting rows. Application bootstrap already registers them. Tests
without extensions can use empty registries in setup:

```ts
import {
  registerCoreInjectionWidgets,
  registerCoreInjectionTables,
} from '@open-mercato/shared/modules/widgets/injection-loader'

registerCoreInjectionWidgets([])
registerCoreInjectionTables([])
```

The hook keeps its existing result shape. Pending registration holds the first table
header until columns are known; rejected client registration releases the base table
with an extension-load error. Reloading the page retries bootstrap. No API or database
migration is required.

### Rebuild customer search vectors after the privacy fix (#7826)

The person, company, and customer-account vector builders now use explicit safe
fields. Contact email/phone, `hashOnly` and `excluded` custom fields, unapproved
custom fields, and fields declared encrypted are omitted from embedding text.
Contact details are also omitted from result presenters. Names remain available
for result display; semantic matching no longer uses encrypted name/contact
fields. Customer-account email remains available through hashed search.

Single, by-ID, queued-batch, and bulk indexing now honor the configured safe
source. Failed, null, or empty sources skip vector writes instead of embedding
raw fields; independent fulltext/token indexing continues. Customer sources also
exclude live tenant/organization encryption declarations. Search DI supplies the
existing source-context `container`; integrations invoking customer builders
directly must provide it with `tenantEncryptionService`. Missing dependencies or
failed policy lookup skip the vector write. Restore policy access and reindex any
records skipped during an outage.

When `TENANT_DATA_ENCRYPTION=false`, the policy service cannot read live
declarations. Person/company vector writes are therefore skipped entirely;
fulltext/token indexing continues. Turning encryption off does not authorize
exporting fields classified by retained encryption maps. Re-enable policy access
and reindex to restore these vectors. Encryption-at-rest toggle behavior is unchanged.

Deploy the fix to every app and indexing worker before rebuilding. Existing
embeddings and stored presenters are **not automatically removed** by this code
change. For every affected tenant and organization scope:

1. Pause indexing producers/workers, drain or discard outstanding vector jobs
   using the deployment's queue tooling, and prevent old workers from restarting.
2. Purge the affected vector entries through the configured driver's
   `purge(entityId, tenantId, organizationId)` operation, or the corresponding
   `searchIndexer.purgeEntity({ entityId, tenantId, organizationId })` DI operation.
   The latter purges all configured strategies for that entity. Use the published
   IDs `customers:customer_person_profile`, `customers:customer_company_profile`,
   and `customer_accounts:customer_user`; include soft-deleted records in the purge.
   Verify the affected entries are absent before restarting indexing; the reindex
   API can continue after a failed purge, so `purgeFirst` alone is not proof of deletion.
3. Re-enable only upgraded workers. As an administrator with
   `search.embeddings.manage`, call `POST /api/search/embeddings/reindex` with
   `{ "entityId": "<affected-entity-id>", "purgeFirst": true }` for each ID and scope.
   Run the `vector-indexing` worker and verify completion and sample results.
   The vector reindex endpoint also rebuilds fulltext data when that strategy is
   configured, replacing old presenter metadata; confirm its jobs have drained.

If you use the broader `purgeEntity` operation, rebuild fulltext explicitly with
`POST /api/search/reindex` as well. `yarn mercato search reindex` alone does not
rebuild every search store. Rebuild after purging even when a record has not
changed; otherwise an old checksum can leave stale sensitive metadata behind.
Review backups, replicas, external vector stores, and embedding-provider retention
under your deployment's deletion procedures. Local reindexing cannot retract data
already retained by an external provider. No data purge is run by the upgrade.

### Documents attachments enforce owner permissions at host URLs (#6726)

Host attachment file/image routes, library metadata and attachment mutations now apply
Documents' existing sharing and feature checks. Organization membership or `attachments.manage`
alone no longer grants access to an unshared document's files. Authorized owners, shared
recipients and Documents managers keep their existing capabilities; editing/deleting attachments
still requires document editing permission and a non-archived owner.

**Operator action:** run the additive attachments migration before serving the new binaries,
then regenerate and build modules. It adds `attachment_partitions.access_resolver_requirements`
and backfills the required `documents.document-attachments` provider for existing primary or
assignment references to the historical `documents:document` identifier. This backfill needs
no enabled Documents module or Documents table. It preserves unrelated owners in shared
partitions such as `privateAttachments`, other requirements and malformed policy data (which
fails closed). Disabling or removing the required provider denies those protected owners;
restore the provider/registration to restore access. There is no manager API to erase protection.

Protected responses use `Cache-Control: private, no-store`. Purge any affected CDN/reverse-proxy
copies cached before deployment; the new headers cannot recall cached or downloaded copies.
A policy timeout returns HTTP 504 without bytes or partial list counts. List authorization has
a 15-second total budget and a default 1.5-second per-provider budget.

**Module author action:** modules can export `attachmentAccessResolvers` and
`protectedAttachmentTargets` from `data/attachment-access.ts`, using types exported by
`@open-mercato/core/modules/attachments`. Regenerate registrations after changing declarations.
For a new adopter with existing partitions, invoke the trusted
`syncAttachmentAccessProtection(em)` export during its upgrade/setup while its declarations
are registered, before disabling that provider. Synchronization unions requirements and never
removes them. New partition creation and protected uploads synchronize the active declarations.
Custom code constructing attachment read/link services without DI must provide their optional
lazy policy context when owner policies apply; missing context denies protected reads.
The existing synchronous `checkAttachmentAccess` signature and all service method inputs remain
unchanged. Resolver allows cannot override the baseline; feature checks belong inside the
callback, and a named required provider cannot be replaced by an unrelated wildcard callback.

**Rollback:** keep the additive schema and roll forward. Older binaries ignore these policies;
block affected host endpoints at the deployment boundary before any emergency binary rollback.
Dropping policy data is not a supported security rollback.

This intentional tightening uses the Emergency Security Exception described in
`BACKWARD_COMPATIBILITY.md` and [design PR #6828](https://github.com/open-mercato/open-mercato/pull/6828).
Human maintainer @haxiorz [approved the steps 1–3 waiver and acknowledged the client/operator migration](https://github.com/open-mercato/open-mercato/pull/6829#issuecomment-6505350022)
on 2026-10-29. Independent review, QA and CI remain separate merge gates.

### Public pay-link responses exclude administrative configuration (#7823)

`GET /api/checkout/pay/:slug` now returns an explicit public allowlist, including
after password verification and in authenticated link preview. It no longer
returns the start/success/error email subjects, bodies or send flags, nor
`logoAttachmentId`, `customFieldsetCode`, `templateId`, `maxCompletions`,
`completionCount`, `activeReservationCount`, `isLocked`, `createdAt` or `updatedAt`.
Payer-facing prices, branding, legal text, customer-field definitions, result
messages, public custom fields, and derived availability remain available.

**Client action:** pay-page extensions reading the removed fields must stop doing
so. Read management configuration only in authenticated administration flows via
`GET /api/checkout/links/:id` (`checkout.view`), whose response is unchanged. Use
`logoPreviewUrl`/`logoUrl` and `remainingUses` on public pages. Do not proxy the
administrative response to unauthenticated clients.

**Operator action:** deploy the patched checkout package and app, invalidate cached
public pay-link responses, and review email templates for confidential content
that may already have been publicly exposed. Previously downloaded responses
cannot be recalled. No database migration or stored-data conversion is needed;
existing links, templates, credentials and password sessions remain usable.

This response removal follows the Emergency Security Exception in
[`BACKWARD_COMPATIBILITY.md`](BACKWARD_COMPATIBILITY.md): retaining the old shape
would preserve the disclosure. Human maintainer @haxiorz [approved the waiver](https://github.com/open-mercato/open-mercato/pull/8087#issuecomment-6505348826)
on 2026-10-29 for all 18 removed administrative fields and acknowledged the
client/operator migration. Independent review and QA approval remain required.
The [pay-links spec](.ai/specs/implemented/2026-03-19-checkout-pay-links.md)
records the complete allowlist and regression coverage.

### AI-generated keys respect per-user ACL restrictions (#7825)

Persistent MCP keys generated after this upgrade carry the same user binding as
AI session keys. Their effective feature and organization grants cannot exceed
the owner's ACL, including after an ACL update while caches are warm. Unbound
machine keys retain independent role grants. User-bound keys no longer expose a
raw global super-admin scope-override flag.

Operators must revoke and regenerate existing persistent MCP keys through AI
Assistant settings: legacy keys did not store a reliable user-binding marker and
cannot be distinguished safely from independent machine keys. Existing session
keys already carry the binding and receive the ceiling automatically. Clients
keep the same endpoint payloads and token formats; update MCP client secrets after
regeneration. Custom delegated-key issuers should supply `sessionUserId` to
`createApiKey`; leave it unset only for independently administered machine keys.

Regenerated MCP keys are not available as Business Rules "call Open Mercato"
API-key profiles; use independently administered machine keys for those actions.
A regenerated MCP key becomes invalid if its owner's home organization changes,
including a change from no home organization to a concrete one. Generate a new
key and update the MCP client secret after such a change.

### Cart line contention returns retryable 503 (#8072)

`POST /api/cart/current/lines` and `POST /api/cart/current/lines/bulk` release pooled connections while waiting for the existing cart transaction lock. If contention lasts for the 15-second wait budget, they now return `503` with `code: "cart_busy"`, a localized `error`, `Retry-After: 1` and `Cache-Control: no-store`. This response is issued only after an unsuccessful pre-mutation lock attempt has rolled back; the requested line add/bulk-add mutation phases did not run and no successful idempotency response was recorded. Existing preflight cart activity/reactivation or context-triggered repricing may already have persisted; normal optimistic-lock checks still apply to a retry.

**Client action:** wait at least one second and retry the same body and `Idempotency-Key`. Do not apply this safe-retry rule to unrelated `500` responses or uncertain commit outcomes. Successful responses, request schemas and database structure are unchanged; no operator migration is required. See [Cart API](apps/docs/docs/api/cart.mdx) and the [cart specification](.ai/specs/2026-08-14-cart-module.md).

### Custom-record POST rejects existing UUIDs (#7815)

`POST /api/entities/records` now returns HTTP 409 (`custom_entity_record_exists`)
when the supplied UUID already exists in the current tenant, organization and
entity, including a soft-deleted record. It preserves the existing document and
version. Clients that previously used POST as an upsert must read the current
record and use PUT with its `x-om-ext-optimistic-lock-expected-updated-at` header.
Creating new records, including server-generated IDs, is unchanged.

Internal `DataEngine.createCustomEntityRecord` callers retain upserts by default;
the new optional `createOnly` flag selects conflict-on-existing creation. No
operator configuration or database migration is needed. See the
[locking coverage spec](.ai/specs/2026-05-28-optimistic-locking-coverage-completion.md#custom-record-creation--7815).

### Workflow list pagination bounds (#7534)

Workflow definitions, instances, instance events and global events now reject invalid pagination with HTTP 400. Page sizes are integers from 1 to 100; offsets are integers from 0 to 100,000 (including the offset derived from global-events `page`/`pageSize`). Defaults and response fields are unchanged. Existing task, work-inbox, portal-task, step, would-do and failure-queue lists retain their size clamps and fallback behavior for malformed or negative inputs, but return HTTP 400 when the normalized requested offset exceeds 100,000 rather than returning a different page. The same offset validation applies to `POST /api/workflows/work-inbox/next` before selecting or claiming a task.

**Client action:** split requests larger than 100 into pages, send whole nonnegative offsets, and narrow filters before reaching 100,000. Handle 400 responses for out-of-range offsets on every listed route, including Work Inbox claim-next. The seven fallback/clamping routes return the stable `WORKFLOW_LIST_OFFSET_EXCEEDED` error string; the four strict list endpoints return validation errors and also reject malformed pagination. **Operator action:** deploy the updated application; no database migration or new configuration is required. Definitions now fetch a small DB window around the requested page instead of materializing its entire prefix. Definitions also use consistent UTF-8 byte ordering (`COLLATE "C"` in PostgreSQL): uppercase names precede lowercase names and accented names follow ASCII. This replaces the mixed database/Node locale ordering, so case/accent positions can change; use server-provided ordering across pages.

### Inbound webhook retries resume unfinished receipt stages (#7601)

New inbound receipts track dispatch and received-event publication independently. A provider retry resumes an unfinished stage instead of treating receipt existence alone as completed delivery. Completed stages are preserved; delivery remains at least once, so handlers and persistent subscribers must stay idempotent.

**Operator action:** apply `Migration20261018124142_webhooks` and `Migration20261028234000_webhooks` before deploying this application change. Its additive columns preserve existing receipts as completed and do not recover dispatch failures that happened before the upgrade. No migration is applied automatically by this PR. Older application code resumes its original receipt-existence deduplication behavior on rollback.

Receipt publication now commits a scoped 30-second fenced claim, releases its database
connection, then enqueues dispatch or publishes the received event with stable job IDs.
Unfinished concurrent attempts wait outside transactions within a 5-second publication
budget; a timeout means the outcome is uncertain and the provider must retry. A late
backend write is not cancelled. Queue IDs deduplicate pending/active work, while handler
and subscriber idempotency remains required after completion or checkpoint failure.
The three nullable claim columns require no historical backfill.

Queue callers may opt into `enqueue(data, { jobId, timeoutMs })`; module/event emitters
may use `{ persistent: true, enqueue: { jobId, timeoutMs } }`. Omitted fields preserve
existing random identities and publication waiting. IDs accept letters, digits, underscores
and hyphens and cannot be empty or integer-only; deadlines are positive integer
milliseconds up to 2^31−1. These options preserve event IDs, trusted scope and inline
subscriber delivery defaults. A timeout never guarantees cancellation; retries should reuse
the identity and workers must remain idempotent. Inline callbacks may repeat after an
uncertain timeout; stable queue IDs do not deduplicate inline callback execution.

### Inbound webhook receipt deduplication includes verified scope (#7830)

Inbound receipts now identify duplicates by endpoint, message ID, tenant, and organization.
The same message ID delivered to different verified scopes is ingested independently; repeated
delivery within one scope still returns `200 { ok: true, duplicate: true }`. Explicitly unscoped
legacy adapters retain a separate null/null namespace with the same replay protection.

**Operator action:** apply `Migration20261027193000_receipt_scope` before resuming inbound
traffic, on PostgreSQL 15+. Schedule for the table lock needed to rebuild the receipt uniqueness
constraint. The migration preserves its existing name and every receipt/message ID; data valid
under the previous global uniqueness rule requires no cleanup. Existing receiver code already
writes the scope fields, so mixed-version receivers can use the migrated schema.

**Module author action:** include verified tenant/organization scope in any independent receipt
lookup or deduplication cache key. The source/adapter interfaces, events, and HTTP response
contracts are unchanged, and the named constraint remains available to `ON CONFLICT` consumers.
After cross-scope collisions have been stored, restoring the former global constraint may fail;
there is no automatic rollback that deletes receipts. Inspect those collisions and plan recovery
before reverting the schema. See the [inbound spec](.ai/specs/2026-03-23-inbound-webhook-handlers.md#receipt-scope-migration--backward-compatibility-7830).

### AI attachment tools, AI chat attachments and Messages linking enforce attachment owner policies (#6282)

Owner access resolvers (#6726) guard the attachment routes. Several code paths outside those routes loaded attachment rows by id directly and checked only tenant and organization, so they bypassed a protected owner's policy (for example a Documents file the caller may not open). These paths now evaluate the owner policy through the new `evaluateAttachmentRowAccess` helper (`@open-mercato/core/modules/attachments`):

- AI tools `attachments.list_record_attachments` and `attachments.read_attachment` omit, or report as not found, attachments the caller may not read; `attachments.transfer_record_attachments` leaves attachments the caller may not see in place, as if absent, and refuses the request when any visible attachment may not be reassigned, including into a protected destination.
- `attachments.get_document_sections`, document-section search hits and agent tools that run a nested agent evaluate a session key together with its verified user, like the tools above.
- AI chat attachments (`attachmentIds` on `POST /api/ai_assistant/ai/chat`, also used by the warranty-claim AI assist) drop protected attachments the caller may not read before anything reaches the model; the pending-action confirmation recheck rejects such attachments with `403`.
- The catalog tool `catalog.draft_description_from_media` drops protected `userUploadedAttachmentIds` the caller may not see.
- Messages compose, reply, draft update and draft attachment linking (`linkAttachmentsToMessage`, `linkLibraryAttachmentsToMessage`) refuse the whole request with `403` when any attachment may not be reassigned onto the message.

Attachments whose owner declares no policy behave exactly as before, unless a CLI, worker or MCP process fails to load the policies (see Module authors).

When an AI tool or chat accepts a regular API key as the caller, attachment access uses the key's role grants. Ownership or user-level shares granted to the key's creator do not grant the key access through those paths. An AI session key is evaluated together with its verified user, who keeps access to their own files and files shared with them. HTTP MCP uses the server key for transport authentication and requires a per-user session token for each tool call (#9314).

**Module authors:**
- `linkAttachmentsToMessage` and `linkLibraryAttachmentsToMessage` gain an optional last parameter `access: { auth, container }`. Callers that omit it can no longer link protected attachments. Pass the command context's principal (`resolveAttachmentLinkAccess(ctx)` from `messages/lib/attachmentLinkAccess`) to keep linking files the user may access.
- Custom code that reads attachment rows directly should filter them with `evaluateAttachmentRowAccess`. Code that moves rows should load them with `ATTACHMENT_ROW_WRITE_LOCK` (`lib/access-rows`) and evaluate and write in one transaction.
- If a CLI, worker or MCP process cannot load the generated bootstrap registrations (the file is missing, or any of its imports fails, including `data/attachment-access.ts`), it logs the problem and treats the access registry as invalid: direct readers deny every attachment, and CLI attachment writes and tenant setup (`mercato init`, `createFromBuffer`, scoped uploads) throw. Next.js routes are unaffected. Run `yarn generate` after upgrading so `bootstrap-registrations.generated.ts` exists, and restart long-running CLI, worker and MCP processes after generating, since a process keeps the invalid registry until it restarts.
- MCP tool contexts gain an optional `principalApiKeyId`, so key-authenticated calls are evaluated as the key rather than as the key's creator, and an optional `apiKeyUserId`, the verified user of a session key (`resolveVerifiedSessionKeyUserId` from `api_keys/services/sessionKeyRoles`). Custom MCP entry points should set both from the key record whose ACL they load, session keys included. The existing `apiKeyId` field keeps its meaning: the requester key recorded for audit.
- A module listed in `KNOWN_DIRECT_ATTACHMENT_READER_MODULES` (today the enterprise `agent_orchestrator`) is reported by `listUnguardedAttachmentReaders()` while it is enabled, until it exports `enforcesOwnerAccessOnDirectReads = true` from its `data/attachment-access.ts`; owner modules use the list to keep files away from such readers. Export the flag only once every direct read in the module goes through `evaluateAttachmentRowAccess`.

**Operator action:** no schema, configuration or data change. Grant access to the regular key's role when that key calls an AI tool or chat directly, for example by sharing the document with the role. For HTTP MCP tool calls, supply a session token for a user with access to the file. **Rollback:** these checks add no stored state; rolling them back restores the previous behavior of these paths and reopens the bypass.

This intentional tightening ships under the Emergency Security Exception recorded in `BACKWARD_COMPATIBILITY.md` (Attachment owner access on direct readers); a named human maintainer acknowledgment is required before merge. Specification: [`2026-11-03-attachment-direct-reader-owner-access.md`](.ai/specs/2026-11-03-attachment-direct-reader-owner-access.md).

**Warranty claim AI assist:** the damage-photo assessment and proof-of-purchase extraction (`POST /api/warranty_claims/ai/assess` and the `warranty_claims.assess_damage_photo` tool) now send the attached photo or document to the configured LLM provider. Before, the AI SDK rejected their prompt, so the attachment never reached the model and the request ended as unavailable. A key-authenticated assessment now records no actor user on its claim event.

### Customer interaction authors and owners must belong to the record's tenant (#7531)

Canonical interaction writes and legacy activity adapters now reject foreign-tenant or missing author/owner IDs, and reject new assignments to deleted users with a generic `400` user-not-found response. Same-tenant users from another home organization remain valid references, including an implicit actor working in another organization. Author normalization, valid superadmin delegation, and existing record-level organization/privacy authorization are preserved.

**Client action:** supply live same-tenant author/owner IDs for new assignments, or clear optional references with null on canonical updates. Omitted update fields keep their previous values. Unchanged references may be resent after the referenced user is offboarded; this does not permit assigning that user to another reference. Legacy promotion preserves the author stored on the same tenant/organization/parent activity, including offboarded authors. Routes and response fields remain available. Historical same-tenant profiles remain readable across organizations and after soft deletion; foreign-tenant or missing profiles return null names and emails.

**Operator action:** audit foreign-tenant or missing author/owner references before replaying affected command history. Snapshot restoration permits a same-tenant author or owner who was soft-deleted after the original write; offboarding does not require rewriting historical attribution. Invalid snapshot restoration and legacy promotion fail rather than copying a foreign-tenant reference. No schema migration or automatic data rewrite is required. See [the interactions specification](.ai/specs/implemented/SPEC-046b-2026-02-27-customers-interactions-unification.md#migration--backward-compatibility--interaction-users-7531).

### SCIM deactivation blocks fresh SSO and password sign-in (#7824)

With the enterprise SSO module enabled, an outstanding SCIM deactivation now denies fresh SSO sign-in for that identity's configuration and denies password verification for the linked account in its own tenant and organization. This includes configurations created without a tenant, after verifying organization and configuration ownership. Password changes and email relinking do not reactivate the identity. Final session issuance and all SCIM deactivation writers share a user lock, so a concurrent login cannot leave a usable session after deactivation commits; access in other scopes is preserved.

**Operator action:** restore intentionally deactivated access through SCIM `active:true`. Clients continue handling the existing invalid-credentials response or `sso_failed` callback redirect. No endpoint, token, or database migration is required. Applications replacing the `authService` DI registration must preserve the SSO module's scoped deactivation check in password verification and atomic final session issuance.

### Scoped attachment bytes no longer advertise shared caching (#7220)

The attachment file and image byte routes now return `Cache-Control: private,
max-age=60` for tenant- or organization-scoped records, including records in a
public partition and reads by superadmins. Only records that the existing origin
access policy permits anonymously retain public caching (global public files:
86400 seconds; global public images: 3600 seconds). Private partitions keep their
existing private cache policy. URLs, byte formats, and authorization are unchanged.

**Operator action:** purge previously cached scoped attachment responses from
CDNs, reverse proxies, and other shared HTTP caches when deploying this fix.
Include both `/api/attachments/file/*` (including download query variants) and
`/api/attachments/image/*` (all slugs, sizes, crop options, and query variants).
Changing origin headers cannot invalidate copies already stored with the old
public TTL. Check cache rules honor origin `private` and do not force-cache these
routes. No database or module-code migration is required.

### Dev launchers reject shared-workspace sessions and recover occupied MCP ports (#8044, #8046)

The root and standalone `yarn dev` launchers now claim their canonical workspace before changing
build caches, generated files, configuration, migrations, or development data. A second mutable
dev launch in the same checkout exits non-zero and identifies the owning PID, mode, and URL when
available. This prevents `yarn dev:greenfield` and similar commands from deleting manifests or
resetting data underneath an active session. Managed parent/child processes share one claim, and
stale claims are recovered after their processes exit.

**Operator action:** stop the existing session before starting another in the same checkout. To
run two sessions, use separate checkouts and databases; changing only the HTTP or MCP port does not
isolate Next output, generated files, package artifacts, workers, or destructive database actions.

`MCP_PORT` is now the managed server's preferred port. When it is occupied, the launcher selects a
free port and propagates the resulting endpoint to the app and a running OpenCode compose service.
Explicit external `MCP_URL` and `OPENCODE_MCP_URL` values remain authoritative. No command, flag,
or environment-variable name changed. See
`.ai/specs/2026-07-17-hybrid-dev-runtime-and-starters.md` for the lifecycle details.

### `yarn dev` starts the MCP server on its first request

The root and standalone `yarn dev` launchers still provision the MCP API key at startup and own
`MCP_PORT`, but they now keep the MCP server process (~500 MB) down until a client sends its first
non-health request; that request is held (up to 60 s, at most 16 at once, `429` beyond) until the
server is ready and every later request is proxied unchanged. Until then `GET /health` is answered
by the launcher with the server's response shape plus an additive `lazy: true`: `503
{"status":"starting","tools":0,...}` before the key is provisioned, then `200
{"status":"ok","tools":0,...}`; `tools` reports `0` because no tools are loaded yet and becomes the
real count once the server runs. A request with an `x-api-key` matching the provisioned key or
`MCP_SERVER_API_KEY` (constant-time comparison) may wake the server from any peer. User-created
Open Mercato keys (`omk_<8 hex>.<48 hex>`) may also wake it, but only from loopback (`127.0.0.1`,
`::1`) or explicitly trusted socket peers. Untrusted peers with unknown keys get `401` before
waking or occupying a queue slot, regardless of forwarded headers. The real server still
authenticates every key; trusting a peer authorizes startup work, not MCP access. The MCP CLI
now runs as a direct Node child from the app workspace instead of through a Yarn wrapper.

**Operator action:** the shipped OpenCode sidecar uses the provisioned key and needs no change.
For a trusted container using a user-created key, set `OM_DEV_MCP_TRUSTED_PEERS=172.18.0.2`
on the `yarn dev` process to allow that exact source IP (comma-separated IPv4/IPv6 addresses;
no hostnames, CIDRs, or wildcards). Private networks are not automatically trusted. Only trust
peers you control; a trusted reverse proxy must reject untrusted callers itself. Alternatively,
use the provisioned key, connect through loopback, or set `OM_DEV_MCP_LAZY=0` to restore the
eager start. `--no-mcp` and `OM_DEV_WITH_MCP=0` keep disabling MCP entirely.

### Auth ACL live-row canonicalization

Only live ACL rows and live role memberships now grant authorization. A super-admin grant must belong to the user's own tenant. Users whose `users.tenant_id` is NULL no longer obtain global super-admin access from legacy ACL rows; assign an owning tenant and a valid live grant before deploying, especially if that user is your only platform administrator. Foreign-tenant super-admin rows no longer confer super-admin access.

The migration keeps the most recently changed live ACL row per user/tenant or role/tenant (then creation time and id as tie-breakers) and soft-deletes duplicates. Features present only in a superseded role ACL stop being unioned; user ACL resolution may select a different row than the previously unordered read. Review and reconcile intended grants before upgrading. Historical rows remain available for audit; rolling back the indexes does not reactivate them.

Operators should run these read-only audits before deployment:

```sql
select id from users where tenant_id is null and deleted_at is null;

select 'user' as principal_kind, acl.id, acl.user_id as principal_id,
       acl.tenant_id as grant_tenant_id, principal.tenant_id as owner_tenant_id
from user_acls acl join users principal on principal.id = acl.user_id
where acl.deleted_at is null and acl.is_super_admin = true
  and acl.tenant_id is distinct from principal.tenant_id
union all
select 'role', acl.id, acl.role_id, acl.tenant_id, principal.tenant_id
from role_acls acl join roles principal on principal.id = acl.role_id
where acl.deleted_at is null and acl.is_super_admin = true
  and acl.tenant_id is distinct from principal.tenant_id;

select 'user' as principal_kind, user_id as principal_id, tenant_id, count(*)
from user_acls where deleted_at is null
group by user_id, tenant_id having count(*) > 1
union all
select 'role', role_id, tenant_id, count(*)
from role_acls where deleted_at is null
group by role_id, tenant_id having count(*) > 1;
```

Drain old application instances when deploying the migration and reader changes together. Restarting clears process-local ACL caches, but a shared cache can retain old grants for up to the configured RBAC TTL (five minutes by default); invalidate shared RBAC cache entries or wait out that TTL before treating revocations as effective. Module authors must filter current ACL and membership reads by `deletedAt: null`, keep parent authorization-state locks around writes, and preserve historical rows for audit.

### Bundled Traefik keeps app and collaboration ports private (#7833)

The optional `starters/docker/compose.fullapp.traefik.yml` overlay (and its
legacy root duplicate) now removes inherited `app` and `documents-collab`
host-port publications. Previously the public app port could bypass Traefik's
TLS and custom-domain ForwardAuth controls. This applies to production and dev
stacks, including the dev splash port. `APP_PORT` no longer exposes the app
when the overlay is used. The optional collaboration profile still requires
explicit enablement and no longer exposes port 4101 with bundled Traefik.

**Operator action:** use Docker Compose **2.24.4+**, inspect the merged config
including local overlays, and run `up -d` with the deployment's full file/profile
chain to recreate affected containers. Move direct app-port health probes to
the public HTTPS hostname. For Documents collaboration, configure a TLS
WebSocket proxy and set `NEXT_PUBLIC_DOCUMENTS_COLLAB_URL` to its public `wss://`
URL before rebuilding the app; retain the sidecar's token and Origin checks.
Verify the recreated containers no longer publish these ports.

Deployments that deliberately use an external proxy or direct access can
continue to omit the bundled Traefik overlay; their base-file port mappings
are unchanged. Host-local proxies and diagnostics can use a final loopback-only
override. See [migration, override examples, WSS routing, and deployment checks](docker/traefik/README.md#private-application-ports-and-migration).
No application API, database, or module-code migration is required.

### Search sources no longer receive the plaintext of encrypted custom fields (#7872)

`SearchIndexer` and the exported opt-in `VectorIndexService` now leave custom fields whose definition is `encrypted` out of the records and custom fields they hand to search sources (`buildSource`, `formatResult`, `resolveUrl`, `resolveLinks`), including records a source loads through `ctx.queryEngine`. Before, the customers Company and Person sources wrote such values into their search text, which the vector strategy sends to the embedding provider and stores with the vector document, and any source could copy them into the presenter or links stored in the fulltext and vector indexes. The record fields an index receives (`IndexableRecord.fields`) are unchanged so the hashed `search_tokens` index still covers encrypted custom fields. The `plaintextExcludedCustomFields` metadata added in #7894 separately keeps those values out of fulltext document fields and vector fallback text.

A custom-field key declared `encrypted` by the record's tenant (or globally) is left out for every organization of that tenant, since a build context does not know which organization's definition applies. This follows the Emergency Security Exception in `BACKWARD_COMPATIBILITY.md`: there is no deprecation window, because keeping the old context for a release would keep the plaintext flowing.

**What stops working:** a search source that put an encrypted custom field into its text, presenter, URL or links no longer gets its value, so results stop matching or showing it. Either indexer constructed without the new `encryptedCustomFieldKeysResolver` option leaves out every custom field, encrypted or not; the `searchIndexer` resolved from DI is wired and keeps non-encrypted custom fields.

**Action for module authors:** resolve `searchIndexer` from the container. If you construct `SearchIndexer` or `VectorIndexService` yourself, pass `encryptedCustomFieldKeysResolver: createEncryptedCustomFieldKeysResolver(em.getKysely())` (from `@open-mercato/search/di`). Do not read encrypted custom fields back into a source some other way.

**Action for operators:** text, presenters and links indexed before the upgrade keep their values until their records are reindexed. If you declare encrypted custom fields on searchable entities, reindex those entities from the search settings page (or the vector and fulltext reindex routes) after upgrading. Values of such fields may already have been sent to the configured embedding provider and stored in the fulltext and vector indexes; treat them as disclosed to those services and apply your data-retention or deletion process to them.

### Canonical module origins and duplicate enabled IDs (#8309)

Module generation now rejects duplicate enabled runtime IDs before writing generated artifacts, including duplicate entries from the same package or different dependency aliases. If an existing app fails this check, keep one intended provider for each ID in `src/modules.ts` (including conditional registrations), preserve local overlay files, then rerun `yarn mercato generate`. A single package-backed registration with an app-local overlay remains supported; an explicitly empty enabled-module list does not rediscover disabled local modules.

`locator` and `packageName` are optional provenance fields; existing entries do not need a bulk migration. npm and GitHub sources remain distinct: a package's `repository` field alone does not satisfy a GitHub-qualified requirement. Correct stale retained provenance or restore the intended package binding when it disagrees with the installed source. Before replacing a binding, disable every enabled module that consumes it, then install and enable the new provider explicitly. Disabling discovery preserves source and data and does not remove manual imports; review those before removing the old dependency. See [module installation and recovery](apps/docs/docs/cli/module-add.mdx).

Module descriptors that declare `metadata.requires` must now use a static array of string literals; computed values, spreads, identifiers, and non-string entries fail enablement. npm preflight uses `npm pack` and therefore needs the `npm` executable plus registry access even when Yarn has a cached artifact; offline operators can install with Yarn and then run `yarn mercato module enable <packageName>`. GitHub preflight checks repository layout and export-map coverage but cannot prove that build output exists until Yarn installs the pinned commit, after which the CLI performs the full installed-package validation.

### `yarn setup` in generated apps starts Docker infrastructure first (#7791)

Apps generated by `create-mercato-app` now run a Docker preflight in `yarn setup` (and `setup:classic`, `setup:reinstall`, `setup:reinstall:classic`): it checks the `docker` CLI, the Compose v2 plugin and the engine, refuses ports another process holds, runs `docker compose up -d --wait` for PostgreSQL, Redis and Meilisearch, and only then installs, migrates and initializes. When Docker is missing or stopped, or a port is taken, setup exits with code `2` before any database step. Previously `yarn setup` assumed the services were already running.

**Who is affected:** developers and CI jobs that run `yarn setup` in a generated app against PostgreSQL, Redis or Meilisearch they manage themselves (native installs, remote databases, CI service containers). **What to do:** add `--no-infra` (`yarn setup --no-infra`). It makes no Docker calls and keeps the URLs from `.env`, which is the previous behavior.

Related additive changes: new `yarn infra:up` / `yarn infra:down` scripts in the template (existing apps can copy `scripts/infra.mjs`, `scripts/dev-infra-preflight.mjs` and the two `package.json` entries from a fresh scaffold), `yarn setup` copies `.env.example` to `.env` only when `.env` is missing, and `mercato init` gains `--skip-if-initialized` (used by `yarn setup`; keeps an already initialized database instead of aborting). `mercato init` without the flag is unchanged. In the monorepo, `yarn setup` is a new alias for `yarn om up`.

### AI session keys revalidate staff roles on every request (#7599)

Removing a staff role now removes that role's privileges from already-issued AI session keys on
the next request, including cached ACLs, organization visibility, and the raw superadmin flag.
Role-based resource shares and temporary keys minted by business-rule calls also use current
session-role membership. A key keeps only roles that were present at issuance and are still held by its owner. Independent
API keys retain their existing role policy. Endpoints, token/response formats, and schema are unchanged.

**Action for module authors:** do not rely on a session key retaining removed staff privileges.
After granting a new role, issue a fresh session key to use it. No stored keys need rewriting.

**Action for operators:** deploy and restart every application/worker process that authenticates
or authorizes API keys. Session authorization now reads live memberships instead of reusing
cross-request grants, which adds database work for session requests. Verified session-secret
identities keep the existing bounded authentication cache; live roles and authorization are never
served from it. Ordinary keys retain cached authentication and authorization results, but ACL,
feature-organization and enabled organization-scope lookups now read the API-key row before using
those caches to distinguish session credentials. Last-used write debouncing remains enabled. No
migration is required.

### `yarn mercato <module> <command>` exits with the code the command signalled (#5936)

The CLI's module-command dispatcher discarded the executed command's exit signal: unless the command *threw*, the process exited `0`. A command that detected a failure and signalled it the idiomatic Node way — assigning `process.exitCode` without throwing — reported success to the shell, so `$?` lied to every script, CI step and `&&` chain built around the CLI. The dispatcher now wraps the command in the CLI's existing `runWithCapturedExitCode` helper and returns the captured code, which is what the built-in `umes inspect` and `umes check` commands already did.

No command, flag, or output line changes — the `🚀 Running …`, `⏱️ Done in …ms` and `💥 Failed: …` lines are byte-identical, so anything parsing CLI output is unaffected, and `BACKWARD_COMPATIBILITY.md` §13 (CLI Commands) is not touched. What changes is the process **exit status** on paths that were previously reported as success.

**The first-party commands whose observable exit status changes** are the ones that already set `process.exitCode` on their failure paths, each of which writes an error to stderr immediately before doing so:

| command family | now exits non-zero when |
|---|---|
| `mercato auth setup` | `2` for an invalid `--orgSlug`, missing required arguments, a rejected password policy, or a required derived-user password; `1` for an existing org slug or an existing user |
| `mercato gateway_stripe …` | `1` for a missing Stripe env preset, or any error while applying it |
| `mercato sync_akeneo …` | `1` for a missing Akeneo env preset, or any error while applying it |
| `mercato ai_assistant mcp:ensure-api-key` | `1` when required arguments are missing |
| `mercato ai_assistant test-tools` | `1` when the tool test report contains at least one failure |
| `mercato tillio configure-from-env` | `1` for missing `--tenantId`/`--organizationId`, a blocked provisioning result, or any error while applying the env preset |
| `mercato seeds encrypt` / `decrypt` / `load` | `1` for missing `--in`/`--out`, or a scope that cannot be resolved for `load` |
| `mercato agent_orchestrator eval` | `2` for missing required arguments or an invalid `--repeat`; `1` or `2` when `--gate` is set and the gate cannot run or fails |
| `mercato agent_orchestrator token-usage` | `2` for missing `--dir`/`--agent`, an unknown agent id, a directory with no `AGENT.md`, or a manifest with no baked token usage |
| `mercato scheduler run` | `1` when the schedule id is missing or no schedule with that id exists |
| `mercato catalog omnibus:backfill` | `2` when the command options fail validation |
| `mercato gateway_tpay configure-from-env` | `1` for a missing Tpay env preset, or any error while applying it |

Concretely: `mercato auth setup --orgSlug 'Bad Slug!'` printed a validation error and exited `0` before; it now exits `2`.

**Action for operators:** audit any bootstrap, deployment or CI script that chains CLI invocations with `&&`, checks `$?`, or uses `set -e`. A script of the shape `yarn mercato auth setup … && yarn mercato entities install …` that has been silently tolerating a swallowed failure will now stop at the first step. That is the intended behaviour — the failure was always real — but the stop is new, so plan for it rather than discovering it during an upgrade. Custom module commands are affected the same way: one that assigns `process.exitCode` without throwing now propagates it, and one that signals failure by throwing keeps working exactly as before.
### Cart line contention returns retryable 503 (#8072)

`POST /api/cart/current/lines` and `POST /api/cart/current/lines/bulk` release pooled connections while waiting for the existing cart transaction lock. If contention lasts for the 15-second wait budget, they now return `503` with `code: "cart_busy"`, a localized `error`, `Retry-After: 1` and `Cache-Control: no-store`. This response is issued only after an unsuccessful pre-mutation lock attempt has rolled back; the requested line add/bulk-add mutation phases did not run and no successful idempotency response was recorded. Existing preflight cart activity/reactivation or context-triggered repricing may already have persisted; normal optimistic-lock checks still apply to a retry.

**Client action:** wait at least one second and retry the same body and `Idempotency-Key`. Do not apply this safe-retry rule to unrelated `500` responses or uncertain commit outcomes. Successful responses, request schemas and database structure are unchanged; no operator migration is required. See [Cart API](apps/docs/docs/api/cart.mdx) and the [cart specification](.ai/specs/2026-08-14-cart-module.md).


### `customers`, `portal`, and `workflows` now declare their full runtime module dependencies (#7587)

`customers`'s `setup.ts` imports `FeatureToggle` from `feature_toggles` and `./cli` seeds customer
and currency dictionaries via `Dictionary`/`DictionaryEntry` from `dictionaries`; `portal`'s
`setup.ts` imports `FeatureToggle` from `feature_toggles`; `workflows`'s `setup.ts` resolves the
business-rule discovery cache and `lib/seeds.ts` imports `BusinessRule`, both from
`business_rules`. None of these modules declared the dependency in `requires`, so an app enabling
one of them without its undeclared dependencies previously passed `yarn generate` and the
migrations cleanly and only failed during tenant setup (`mercato init` / `yarn reinstall`) with an
opaque MikroORM error such as `Metadata for entity Dictionary not found` — the same silent-failure
class as `catalog` (#6517) and `auth` → `api_keys` (#7444).

`customers` now declares `requires: ['progress', 'dictionaries', 'feature_toggles']`, `portal` now
declares `requires: ['customer_accounts', 'feature_toggles']`, and `workflows` now declares
`requires: ['business_rules']`. The existing generator-enforced dependency check now covers all
three. If your `src/modules.ts` enables one of them without its new dependencies, `yarn generate`
now fails fast instead of shipping the silent setup failure:

```
Module dependency check failed:
- Module "customers" requires: dictionaries, feature_toggles
```

**Action for module authors:** add the missing module ids to `src/modules.ts` (e.g.
`{ id: 'dictionaries', from: '@open-mercato/core' }`, `{ id: 'feature_toggles', from:
'@open-mercato/core' }`, `{ id: 'business_rules', from: '@open-mercato/core' }` as applicable),
then re-run `yarn generate`. `apps/mercato/src/modules.ts` and the `create-app` template already
enable the full default module set, so this repo's own apps and freshly scaffolded apps are
unaffected.

### `yarn generate` reads `metadata.requires` without executing module code (#6239)

The module dependency check described in
[Module dependency graph](apps/docs/docs/architecture/module-dependencies.mdx) (see "`yarn generate`
now enforces a module's declared `requires` dependencies" in the 0.8.0 → 0.9.0 section) collected
`metadata.requires` by importing each module's `index` with `import()` and falling back to a static
read when the import failed, so module side effects ran at generation time. The generator now reads
`metadata.requires` purely syntactically from the module's `index.ts` (or the compiled `index.js`
of a packaged module): the file is parsed and never executed, and only the exported `metadata`
object counts. The complete enforced set is the edge list in the docs page above.

**Action for app authors:** if `yarn generate` now stops with `Module dependency check failed`,
enable the listed modules in `src/modules.ts` (or disable the module that requires them). Such a
configuration was already broken — it typically surfaced later as
`Metadata for entity … not found` during `mercato init`.

**Action for module authors:** write `requires` as an array of string literals in the exported
`metadata` object. A dynamically built or re-exported list is no longer evaluated: it is skipped
with a `[generate] ⚠` warning naming the file, and that module's dependency check does not run.

### Portal form submissions are limited to the caller's own `customer` subject (#7224)

`POST /api/forms/form-submissions` now answers `403 { error: "SUBJECT_FORBIDDEN" }` unless
`subject_type` is `customer` and `subject_id` is the signed-in portal customer's own id. Nothing is
persisted on a refusal. Both submit routes (`POST /api/forms/form-submissions/:id/submit` and the
customer-session branch of `POST /api/forms/public/submissions/:id/submit`) apply the same rule to a
submission the caller started themselves, so a draft started for another subject before this
release can no longer be submitted. A portal customer that staff assigned as an actor through
`POST /api/forms/submissions/:id/actors` can still submit on that submission's subject, and invitation
(token) submissions are unchanged. The URL, request and response shapes are unchanged.

**Action for module authors:** portal pages that pass any other `subjectType` (for example `patient`)
to `EmbeddedForm` / `FormRunner`, or through the `subjectType` query parameter of the portal
continue page, now get 403 when a submission starts. Start on the caller's own `customer` subject,
or have staff create the actor assignment for other subjects.

**Operator check:** submissions that a portal customer started before the upgrade on a subject that
was not their own, together with any consent records projected from them, can be listed with:

```sql
select s.id as submission_id, s.subject_type, s.subject_id, s.started_by, s.status,
       c.id as consent_record_id, c.status as consent_status
from forms_form_submission s
left join forms_consent_record c on c.submission_id = s.id
where s.started_by in (select id from customer_users)
  and (
    (s.subject_type = 'customer' and s.subject_id <> s.started_by)
    or s.subject_type <> 'customer'
  );
```

Nothing is rewritten automatically. Portal pages that legitimately started submissions on another
subject type (for example `patient`) also match, so review the rows before revoking anything.

<a id="staff-user-create-org-scope"></a>

### Staff user create enforces the caller's organization scope (#7238)

`POST /api/auth/users`, through the `auth.users.create` command, now applies the same destination
check that `PUT /api/auth/users` already applied to an organization change. The organization must
be within the caller's descendant-expanded organization scope, and any roles must belong to its
tenant and be grantable by the caller. This holds whether or not the request sends `roles`. A caller
restricted to some organizations who names another organization of the same tenant now gets `403`
(`Cannot assign user to a destination organization outside actor scope.`) and no user is written.
Before this release the user was created with `201`.

An organization of another tenant still answers `404 Organization not found`, as before.
Superadmins, system actors and callers without an organization restriction are unaffected.

**Action for integrators:** a script or API key that creates staff users with an
organization-restricted principal must either be granted the target organizations or use an
unrestricted principal.

**Backward compatibility** (recorded here because `BACKWARD_COMPATIBILITY.md` is at its agent-context
byte budget): intentional security narrowing of the `auth.users.create` command and
`POST /api/auth/users`, regression-tested in `users.create-destination-scope.test.ts` and
`TC-AUTH-068`. One additive signature change: `targetUserId` of `resolveUserDestinationRoles`
(`@open-mercato/core/modules/auth/lib/grantChecks`) becomes optional; without role tokens and without
a target user it returns `[]`, and every existing call compiles and behaves the same. The route URL,
request and response schemas, event IDs, ACL features, DI names and database schema are unchanged.

### `AI_RUNTIME_BASEURL_ALLOWLIST` matches scheme and port, and saved base URLs are re-checked (#7228)

An allowlist entry used to match only the hostname, so `api.openai.com` also admitted
`http://api.openai.com` and any port. A base URL must now match an entry's scheme, hostname and
effective port. This applies to the chat `?baseUrl=` parameter and to `PUT /api/ai_assistant/settings`;
both keep answering `400 { code: "baseurl_not_allowlisted" }`. Saved tenant and per-agent base URLs
are re-checked on every agent turn: a saved value that the current allowlist does not permit,
including every saved value once the allowlist is empty, is ignored, and the turn uses the provider's
default endpoint. Each ignored turn logs the warning
`Stored AI runtime baseURL is not allowed by AI_RUNTIME_BASEURL_ALLOWLIST; ignoring it` until the
override is re-saved or cleared. Routes, request and response shapes are unchanged.

**Action for operators:** a bare host entry now means HTTPS on port 443. List any other origin
explicitly as `scheme://host[:port]`:

```env
# before: admitted https and http on any port
AI_RUNTIME_BASEURL_ALLOWLIST=openrouter.ai,localhost
# after: https://openrouter.ai plus a local Ollama server over plain HTTP
AI_RUNTIME_BASEURL_ALLOWLIST=openrouter.ai,http://localhost:11434
```

Update the allowlist before upgrading when tenants saved a local or self-hosted base URL: once that
saved value is ignored, prompts go to the provider's default endpoint instead.

### Staff: customer support tickets (helpdesk) need a per-organization seed and a portal ACL sync

New tenants get everything from `setup.ts`. **Existing** tenants must run, once per organization:

```bash
yarn mercato staff seed-support-defaults --tenant <tenantId> --org <organizationId>
yarn mercato customer_accounts sync-customer-role-acls
```

- `seed-support-defaults` is safe to re-run. It creates the "Customer support" fallback project and the fallback routing rule when they are missing. It seeds the default support ticket categories only in the run that creates the organization's support-category dictionary; once that dictionary exists, a re-run never re-adds a category an admin deleted. Without the fallback project and rule, a portal customer cannot file a ticket because there is no project to route it to.
- `sync-customer-role-acls` grants the new portal features to the default customer roles: `portal.support_tickets.view` (buyer, viewer) and `portal.support_tickets.manage` (buyer). It is additive and never creates roles. Add `--tenant <tenantId>` to limit it to one tenant.
- No staff (`acl.ts`) features were added, so `yarn mercato auth sync-role-acls` is not required for this change.

Additive surfaces that third-party code can use. Existing code needs no changes:

- New injection spot `staff.time_tracking.settings:tabs` on the Time Tracking Settings page, with `placement: { kind: 'tab' }` and context `{ moduleId, canManage, settings, onSettingsSaved }`. A tab saves its own changes. It builds each write from `context.settings` and reports the stored result through `onSettingsSaved`.
- Task comments have an optional `visibility` field (`'internal' | 'customer'`, default `'internal'`). It was added to `staffTimeTaskCommentCreateSchema` and `staffTimeTaskCommentUpdateSchema` as an optional field. `staffTimeTaskCommentUpdateSchema` still requires `body`. The task comment `PUT` route validates against the new `staffTimeTaskCommentUpdateRequestSchema`, which also accepts a visibility-only change.
- `TimeTrackingBuiltInSettings` has an optional `support: { referencePrefix }` group, stored as the `support.referencePrefix` setting key (default `SUP`). If a settings `PUT` omits it, the stored prefix is kept.

### `GET /api/attachments` without paging returns at most the newest 100 attachments (#3816)

`GET /api/attachments?entityId=…&recordId=…` used to load, decrypt and return every attachment of the
record when `page` or `pageSize` was omitted. That unpaginated form now returns only the newest `100`
attachments (ordered by `createdAt` descending), the same ceiling as `pageSize`. The response shape is
unchanged: the unpaginated form still returns only `items`, and passing both `page` and `pageSize`
pages as before. Both forms now break `createdAt` ties by `id` descending, so page boundaries are
stable.

**Action for module authors:** a caller that needs every attachment of a record with more than 100
attachments must pass `page` and `pageSize` (at most `100`) and request pages until `totalPages` is
reached. This matters most for code that sends the loaded ids back to a save that removes the
attachments missing from the list: page through the whole list first, as the message composer now
does for draft attachments. Built-in display-only lists (the attachment form field, product and
variant media, sales channel offer media, the warranty claim attachments tab and the warranty claim
line picker for AI assessment) still use the unpaginated form, so they show at most the newest 100
attachments of a record and any count derived from them stops at 100.

### Platform-wide catalogues are indexed once, under the null tenant

An entity type declared through `registerTenantGlobalEntityTypes()` is a catalogue every
tenant reads, and its source table has neither a `tenant_id` nor an `organization_id`
column to scope it by. A tenant-scoped reindex used to stamp such rows with the caller's
tenant, and with the caller's organization when it had one. `entity_indexes` is unique on
`(entity_type, entity_id, organization_id_coalesced)`, so what that did depended on the
path. A reindex without an organization (the CLI) wrote the same key as the event path's
null-scope row and moved that one row into its own tenant: the last tenant to reindex took
the catalogue from every other, whose leftover tokens then produced hits with no presenter,
title or URL. A reindex with one (`/api/query_index/reindex` always supplies it) wrote a
separate copy keyed by that organization, readable there and nowhere else, which only that
organization's next reindex refreshed - the event path writes the null-scope row.

`reindexEntity()` now writes the projection of a declared catalogue under
`tenant_id = NULL, organization_id = NULL`, which is already where the event path files it
(`resolveQueryIndexRecordScope()` resolves a table with neither scope column to a null
scope and requires the payload to say so). The readers in `@open-mercato/search` gained the
matching declaration-gated branch on both axes:

- tenant, in `TokenSearchStrategy` and the presenter enricher: `tenant_id = <tenant> OR
  (tenant_id IS NULL AND entity_type IN <declared catalogues>)`;
- organization, in `TokenSearchStrategy`: `organization_id IN <selected> OR
  (organization_id IS NULL AND tenant_id IS NULL AND entity_type IN <declared catalogues>)`,
  and `SearchService` keeps an organization-less result only for a declared type.
  `SearchService` passes the selected organization even for a superadmin, so without this
  a selected-organization search dropped every catalogue hit.

The entity-type conjunct is load-bearing: a table with neither scope column is stored under
the null scope whether it is a catalogue or private data, so an unqualified NULL branch would
publish `directory:tenant`, `auth:user_role` and their kind to every tenant. A declared type
whose table carries `organization_id` but no `tenant_id` is refused with
`declared-global-but-org-scoped`, so `writesGlobalProjection` and
`loadQueryIndexRowScope()`'s `kind: 'global'` mean the same thing.

Only the projection moves. Vector work for a declared catalogue keeps the caller's scope -
`query_index.vectorize_one`, the force reindex's `query_index.vectorize_purge` and
`removeOrphans` - because the vector consumers need a real tenant and nothing defines a
shared vector; its vectors stay filed per tenant, as before.

The search strategy's single and batch token writes also use the canonical null/null
scope, including writes from the real vector worker. Search results for declared catalogues
are fused across token, vector and fulltext strategies after organization filtering, while
vector/fulltext storage retains caller scope. Document filters resolve the live canonical
projection for declared types; ordinary types keep their tenant correlation.

**Action for module authors.** None beyond the declaration the previous note describes.
Ordinary tenant-scoped entity types retain their tenant/organization scope. Tenant-less
private types are quarantined automatically as described in the security upgrade note below.

**Action for operators.** Reindex each declared catalogue once after upgrading
(`feature_toggles:feature_toggle`, plus any type your modules declare). The sweep writes
the canonical rows, then retires every row an earlier sweep stamped with a caller scope,
whichever tenant stamped it: the projections, their `search_tokens` and their
`entity_index_coverage` rows. Until then an organization that reindexed before the upgrade
can be served its old copy alongside the canonical one, with duplicate token contributions
inflating its search rank. The equivalent manual cleanup,
safe to run once the canonical rows exist, per declared entity type:

```sql
DELETE FROM entity_indexes
 WHERE entity_type = 'feature_toggles:feature_toggle'
   AND (tenant_id IS NOT NULL OR organization_id IS NOT NULL);
DELETE FROM search_tokens
 WHERE entity_type = 'feature_toggles:feature_toggle'
   AND (tenant_id IS NOT NULL OR organization_id IS NOT NULL);
DELETE FROM entity_index_coverage
 WHERE entity_type = 'feature_toggles:feature_toggle'
   AND (tenant_id IS NOT NULL
        OR (organization_id IS NOT NULL
            AND organization_id <> '00000000-0000-0000-0000-000000000000'));
```

### A tenant-scoped reindex of a table with no `tenant_id` column is refused

Contracts: [scoped reindex](.ai/specs/2026-08-28-tenant-scoped-reindex-of-tenant-less-tables.md) and [global catalogues](.ai/specs/2026-08-28-tenant-global-entity-types-in-the-search-index.md).

`reindexEntity()` applied its tenant predicate only when the source table had a
`tenant_id` column, and silently dropped it otherwise — while still stamping every
swept row with the caller's tenant. A tenant-scoped reindex of a tenant-less table
therefore read every tenant's rows and filed them under whichever tenant ran it, and
both index readers (`TokenSearchStrategy.search()`, the presenter enricher) match
`tenant_id` exactly with no NULL branch, so those rows were served as that tenant's
own. That combination is now refused: `reindexEntity()` returns an empty result and
logs *"Refusing tenant-scoped reindex of a table with no tenant_id column"*. A
`tenantId` of `null` or `undefined` is unaffected — it stamps no tenant, so it never
crossed a boundary.

**Action for module authors.** If a reindex of one of your entity types starts
returning 0 with that warning, exactly one of two things is true:

1. The table holds per-tenant rows and is missing its `tenant_id` column. Its index
   was cross-tenant before this release. Add the column, or index the entity through
   the event path only.
2. The table is a platform-wide catalogue every tenant is meant to read. Declare it
   during module registration (a module's `di.ts` is the usual place), before any
   reindex job runs:

   ```ts
   import { registerTenantGlobalEntityTypes } from '@open-mercato/core/modules/query_index/lib/tenant-global'

   registerTenantGlobalEntityTypes('billing:plan')
   ```

   Forgetting the call fails closed: the entity type keeps being refused, and the
   warning names it. `feature_toggles:feature_toggle` is registered by the platform
   and needs no action.

**Security upgrade.** Existing private projections and tokens are automatically quarantined
by physical source-scope verification on the read path, including rows stamped with a victim
tenant by an older sweep. Quarantine requires no operator cleanup and does not delete source
or index records. Token reads exclude unsafe types before ranking; hybrid search and presenter
enrichment enforce the same policy, and query-index document joins for tenant-less sources
require a null tenant. Provider/synthetic strategy results retain their caller scope and supplied presenters.
Persisted local tokens, projections and pgvector results require verified ORM scope or exact
tenant/organization/type/record proof in custom-entity storage; unregistered or disabled-module residue is
quarantined too. Unverified synthetic local writes are declined, and cannot borrow historical
projections. Register the source ORM entity, use tenant-scoped custom storage, or keep a
provider-backed strategy for a virtual source. No unverified source can activate global scope.

Catalogue declarations remain API-compatible but no longer authorize global scope by themselves.
Registered ORM metadata and physical columns must prove that both scope columns are absent.
Incorrect tenant-scoped declarations retain ordinary tenant/organization isolation; private
organization-only types remain quarantined. Verification errors fail closed and are retryable;
cached verification is isolated by ORM driver and invalidated by entity, metadata or declaration
changes. Restart application and worker processes after schema migrations. Tenant-scoped custom
entity storage remains supported. No schema migration or destructive cleanup is introduced.

2026-10-31 follow-up: source identity is the exact registered entity metadata, including
schema and mapped scope columns; duplicate/ambiguous metadata fails closed. Sweeps,
subscriber source rows, index documents, query-engine and coverage probes use that same
qualified source. Same-name tables in another schema cannot supply catalogue proof.
A schema-qualified query that requires the basic fallback (missing base table, explicit
automatic-scope bypass, missing index or partial coverage) is refused because that engine
cannot preserve the source identity. Reindexing can avoid missing/partial-index fallback
when usable projections exist; empty sources and other fallback-dependent cases remain
unsupported. Named queries that stay in the hybrid path work normally. Unqualified
sources retain their existing fallback behavior.
Custom-storage proof also binds organization in SQL and batched writes/results; stale
artifacts from another organization cannot authorize a record. Reviewer-supplied schema
collision and organization regressions ship with the repair.

**Optional operator cleanup.** A deployment that has run an old tenant-scoped reindex
of a tenant-less private entity type may remove quarantined derived artifacts to reclaim storage.
Delete only the
`entity_indexes` and `search_tokens` rows for those entity types and let the event
path refile the ones that still matter. Entity types whose table has no `tenant_id`
column, and which are not catalogues, are the ones to check first. Delete the matching
`entity_index_coverage` rows in the same pass: the guard returns before
`refreshCoverageSnapshot()`, so a coverage row written by an earlier tenant-scoped run
is never refreshed again and the indexer status page keeps reporting a stale
base/indexed pair for that entity type.

A refused sweep is now reported as one. `reindexEntity()` returns
`refused: 'no-tenant-column' | 'column-probe-failed'`, the reindex subscriber writes it
into `indexer_status_logs` at `level: 'warn'` with the reason, and the CLI prints
`reindex REFUSED, nothing was indexed`. Previously a refusal was byte-identical to a
successful zero-row sweep on all three surfaces, so a module author who forgot the
`registerTenantGlobalEntityTypes()` call saw a green completion on the one screen built
to answer "why is this entity type not indexed".

### Canonical customer form hosts also cover creation (#5882, #8269)

Person creation (`people/create` and the company-detail "Add new person" dialog) publishes
`crud-form:customers.person` while preserving `crud-form:customers.customer_entity` through
`legacyInjectionSpotId`. Prefer the canonical host for new registrations. Body/group and `:fields`
widgets registered on both hosts are deduplicated; header widgets registered on both still render
twice. Keep the legacy bridge for at least one minor version before removing it.

Full and quick deal creation use `CrudForm` on `crud-form:customers.deal`, including its `:fields`
spot and shared lifecycle; the former hand-rolled form's save-only and placement limitations no
longer apply. Create hosts have no `recordId` before the native save; successful create callbacks
supply the new identity to `onAfterSave` before navigation or dialog closure. Record-scoped widgets
must tolerate the missing ID. The `customer_accounts` Account Status widget renders no account
content until that ID exists. These runtime changes already landed in #8269; no schema migration
is required.

### New `cart` and `promotions` modules, and buyer-scoped catalog visibility in the cart (#7592)

This release adds the `cart` module (guest/customer cart lifecycle, line pricing, merge/undo,
promotion application) and the `promotions` module (rule-tree evaluation, benefits, discount
codes), plus enforces buyer-scoped catalog visibility inside the cart write path so a product
hidden from browsing cannot be bought through the cart API either.

**Action for operators — existing tenants need two commands.** `setup.ts` `defaultRoleFeatures`
for both modules (`cart.carts.view`/`.manage`/`.settings.manage`/`.proposals.*`/`.channel.*` and
`promotions.view`/`.create`/`.update`/`.delete`/`.codes.manage`/`.evaluate`/`.codes.redeem`/
`.usage.manage`) is merged into seeded staff roles during *tenant setup* only — new tenants get
the grants automatically, **existing tenants receive nothing until you run:**

```bash
yarn mercato auth sync-role-acls
```

It is idempotent, additive (never revokes a hand-added feature) and wildcard-aware (a role
holding `cart.*`/`promotions.*` gains nothing redundant). Until this runs, staff on existing
tenants see the new cart/promotions admin UI but every call answers `403`. On a running
instance the new grants take effect once the permission cache expires (`CACHE_TTL`, about 5
minutes by default), and the "Promotions" menu group appears after
`yarn mercato configs cache structural --all-tenants`.

Both modules also register queue-backed sweeper schedules (cart lock/reservation cleanup,
dynamic-code generation, promotion code-reservation expiry) through the `configs` upgrade-action
mechanism, gated at version `0.9.1`, so they apply to `0.10.0`. An existing tenant sees
these as pending upgrade actions (`configs.manage`, the same admin banner every other upgrade
action uses) once the app reports `0.10.0`; no migration or CLI command runs them automatically.

### Login and portal session routes reject cross-site browser requests with `403` (#7239)

`POST /api/auth/login`, `POST /api/auth/session/refresh`, `POST /api/customer_accounts/login`,
`POST /api/customer_accounts/magic-link/verify` and `POST /api/customer_accounts/invitations/accept`
used to issue session cookies to any request, so a form on another site could sign a visitor's
browser into the attacker's account. They now answer `403 { ok: false, error }` before reading the
body when the browser marks the request as cross-site:

- `Sec-Fetch-Site: cross-site` is always rejected. `same-origin` and `none` are accepted.
- Otherwise the `Origin` header decides. A request without `Origin` and without `Sec-Fetch-Site`
  (CLI, scripts, server-to-server and mobile clients) is accepted unchanged. `Origin: null` and an
  unparsable `Origin` are rejected. Any other `Origin` must equal `APP_URL`,
  `NEXT_PUBLIC_APP_URL`, an entry of `APP_ALLOWED_ORIGINS`, or the request's own
  `X-Forwarded-Host` / `Host` (scheme from `X-Forwarded-Proto` when present). Outside production a
  loopback `Origin` is accepted when a configured origin is loopback too.

URLs, request bodies and success responses are unchanged. The policy is described in
[`apps/docs/docs/framework/security/cross-site-login.mdx`](apps/docs/docs/framework/security/cross-site-login.mdx).

**Action for operators:** only browsers that send no Fetch Metadata, and requests from a sibling
subdomain (`Sec-Fetch-Site: same-site`), reach the `Origin` check. If they report a `403` on
sign-in, set `APP_URL` to the public origin, list the extra origin in `APP_ALLOWED_ORIGINS`, or make
the reverse proxy forward `X-Forwarded-Host`. An `Origin` that matches none of these is logged as a
`Cross-site request rejected` warning with the `origin`, `host` and `forwardedHost` values.

**Action for integrators:** an HTML form or browser app on a different site can no longer sign in
through these routes, and `APP_ALLOWED_ORIGINS` does not re-enable it. A browser marks such a
request `Sec-Fetch-Site: cross-site`, and that is always rejected. Sign in on the application's own
origin, or call the API from a server. A sign-in form on a sibling subdomain of the same site keeps
working once its origin is listed in `APP_ALLOWED_ORIGINS`.
### Browser web research: all egress is now restricted to public addresses (#7218)

The `@open-mercato/web-research-browser` sidecar used to vet only the top-level navigation. A
rendered page's images, scripts, fetches, WebSockets, redirect hops and WebRTC traffic could still
reach loopback, private-network and cloud-metadata addresses. Some of those responses were returned
to the model. Chromium now sends every connection through a loopback egress proxy that vets each
connection and pins it to the vetted public address. Subresources are always filtered, service
workers are blocked, and non-proxied WebRTC UDP and QUIC are disabled. A render that ends on a non-public URL
now returns a `navigation` error instead of the page.

`OM_WEB_RESEARCH_BROWSER_FILTER_SUBRESOURCES` is ignored; when it is set, the sidecar logs a
warning each time it launches Chromium. `LAUNCH_ARGS` now also carries the WebRTC proxy-only policy
and `--disable-quic`. The `filterSubresources` field of `SidecarState` and option of
`installNavigationGuard` are `@deprecated` and have no effect. `installNavigationGuard` now throws a
`SidecarError` of kind `init` instead of warning when `context.route()` is unavailable.

**Action for operators:** nothing to configure. Remove `OM_WEB_RESEARCH_BROWSER_FILTER_SUBRESOURCES`
from your environment. Intranet assets referenced by rendered pages (images, scripts, APIs on
private addresses) no longer load; public pages render as before.

### Cross-process event listeners receive portal-only and truncated envelopes (#2973)

`registerCrossProcessEventListener` (`@open-mercato/events/bus`) now also receives events declared only with `portalBroadcast: true`, so a portal event emitted in the queue worker reaches the web process that serves the customer portal stream. An oversize browser-facing envelope (`clientBroadcast` or `portalBroadcast`) is no longer dropped by the Postgres bridge: its payload arrives as `{ truncated: true, id, entityId, entityType }` plus the audience fields, and clients are expected to re-fetch. Private `crossProcessBroadcast` envelopes are unchanged.

*Action for downstream:* a custom listener that handles every envelope should filter by the event flag it serves (`isBroadcastEvent`, `isPortalBroadcastEvent`, ...) and tolerate `payload.truncated === true`. Detect your own echo with `envelope.originInstanceId === CROSS_PROCESS_EVENT_INSTANCE_ID` rather than `originPid`: containers commonly all run as pid 1, so a pid check silently drops envelopes from a worker container.

The portal stream also now treats trusted emit scope as authoritative, as the backoffice stream does: a portal event whose payload names a tenant, or an organization, outside the trusted emit options is not delivered, and one without payload organizations reaches only the trusted organizations.

### Catalog write commands treat records outside the caller's scope as not found (#3825)

`catalog.products.update|delete`, `catalog.variants.update|delete`, `catalog.prices.update|delete`
and `catalog.offers.update|delete` now load their target only inside the caller's tenant and allowed
organizations. `PUT` / `DELETE` on `/api/catalog/products`, `/api/catalog/variants`,
`/api/catalog/prices` and `/api/catalog/offers` with the id of another tenant's or another
organization's record now answer `404` instead of `403`, exactly like an unknown id. The same
applies to `POST /api/catalog/variants` with another tenant's `productId`. Commands run
with `auth: null` and an `organizationScope` (the Akeneo importer, for example) now also match the
record against `organizationScope.tenantId`. Catalog product bulk-delete jobs (#3826, 0.9.0) now
report a product from another tenant or organization as not found (`404`) instead of `403`. Request and response shapes
are unchanged.

**Action for module authors:** none, unless you branch on `403` for these routes or commands; treat
`404` as the answer for records the caller cannot reach.
### Catalog price kind PUTs keep `displayMode` when it is omitted (#7555)

`PUT /api/catalog/price-kinds` (the `catalog.priceKinds.update` command) used to reset an omitted
`displayMode` to `excluding-tax`. The update schema (`priceKindUpdateSchema`) inherited the
create-time default, so renaming an `including-tax` price kind or toggling its `isActive` switched it
back to `excluding-tax`. An omitted `displayMode` is now left untouched, and the generated OpenAPI document no
longer shows a default for it on the PUT body. `priceKindCreateSchema` keeps its `excluding-tax`
default.

- A caller that relied on omission to reset the display mode must send `displayMode: 'excluding-tax'`
  explicitly.
- Price kinds already changed by a partial update are not repaired. Check the display mode in the
  catalog price kind settings and set it again where needed.

<a id="integration-state-default-enabled"></a>

### Integration state writes keep a default-enabled integration enabled (#6915)

`integrationStateService.upsert` (and so `setReauthRequired`, `PUT /api/integrations/:id/state`,
`PUT /api/integrations/:id/version`, health checks and `data_sync` run telemetry) used to create a
missing integration state row with `isEnabled: false` when the write did not send `isEnabled`. For an
integration that declares `defaultState: { isEnabled: true }` — `sync_excel` and `webhook_custom` —
the first such write in an organization turned it off. The row is now created with the integration's
default state, which is what `resolveState` and the integrations page reported before the write.

- No caller change is needed. To create a disabled row, send `isEnabled: false` explicitly; that
  worked before and still does. Signatures, the `PUT /api/integrations/:id/state` request and
  response shape and the `integrations.state.updated` payload are unchanged; `isEnabled` now reports
  `true` in that case.
- Integrations already turned off this way are not repaired. Check **Excel / CSV Import** and
  **Custom Webhooks** on the integrations page of each organization and enable them again where
  needed.

### Reaction routes answer 404 for messages outside your personal mailbox (#3833)

`POST /api/communication_channels/messages/:messageId/reactions` now answers
`404 { error: "Message not found" }` (localized) both for a message linked to another user's
personal mailbox (was `403`) and for a message that does not exist in the caller's scope (was
`409`). `DELETE /api/communication_channels/messages/:messageId/reactions/:reactionId` answers
`404 { error: "Reaction not found" }` (now localized) for a reaction on another user's personal
mailbox (was `403`) and for a message removed while the request runs (was `409`); its other 404
refusals now carry the same fixed text instead of the command's reason. A message linked to another
user's deleted personal mailbox (was `409`) is refused the same way on both routes. `409` stays for
an existing message in the caller's organization that is not channel-linked (or whose channel cannot
be resolved), and for a duplicate reaction. URLs and success responses are unchanged.

**Action for module authors:** the exported `ToggleOutboundReactionResult` of the
`communication_channels.reaction.toggle_outbound` command gains a `not_found` member, returned when
the message does not resolve in scope (previously `no_channel_link` with reason
`message not found`). Code that switches exhaustively over the result, or treated
`no_channel_link` as "message missing", should handle `not_found` alongside it.

### Forms: the participant PDF holds only the answers the participant's role can read (#7229)

`GET /api/forms/public/submissions/:id/pdf` (access token or portal session) now applies the same
role slice as the JSON read of the submission, and every response carries
`cache-control: private, no-store`. A participant whose role can read every field still gets the
canonical stored snapshot; any other participant gets an uncached, role-filtered copy
(`submission-<id>-v<n>-participant.pdf`) that is never stored or linked. The staff route
`GET /api/forms/submissions/:id/pdf` is unchanged.

**Action for module authors:** code that serves `PdfSnapshotService.ensureSnapshot(...)` to a request
principal should call `readSnapshotForViewer({ organizationId, tenantId, submissionId, viewerRole })`
instead. `ensureSnapshot` / `readSnapshot` still return the full canonical snapshot.
### Notification hrefs must resolve to the application origin (#7240)

Notification `linkHref` and action `href` values were checked only for a leading `/`, so values such as `/\evil.example` or `/<TAB>/evil.example` passed and browsers resolved them to another host. They are now parsed as URLs and must stay on the application origin.

- The create APIs (`POST /api/notifications`, `/api/notifications/batch`, `/api/notifications/role`, `/api/notifications/feature`) answer `400`, and `notificationService.create*` throws, for an href that contains a backslash or a control character, resolves to another origin, or has a path starting with `//`.
- Notifications stored before the upgrade with such hrefs are served with `linkHref: null` and the action `href` omitted: in the list, the portal list, live events, the action endpoint and push data. Email action links fall back to the panel link.
- A stored delivery-config `panelPath` with such characters is ignored and the default panel path is used; the rest of the stored delivery config is kept. Saving the settings with such a `panelPath` answers `400`.
- `NotificationHandlerContext.navigate(href)` in client notification handlers ignores hrefs that do not pass the same check.
- The predicate is available to other packages as `isSafeNotificationHref` from `@open-mercato/shared/modules/notifications/safeHref` (still re-exported from the notifications module's `lib/safeHref`). Custom delivery strategies receive the stored notification entity; pass `linkHref` and action hrefs through `toSafeNotificationHref` from `@open-mercato/core/modules/notifications/lib/safeHref` before sending them out.
- Valid `/backend/...` paths need no action.
### EUDR statement undos refuse to remove or reopen read-only statements (#7506)

Undoing an `eudr.statements.create` through `POST /api/audit_logs/audit-logs/actions/undo` used to
soft-delete the statement whatever had happened to it since. It now refuses in the same cases
`eudr.statements.delete` refuses, answering `409 { "error": "<localized message>", "code": "<key>" }`
and changing nothing:

- the statement is archived (`code: "eudr.errors.archivedReadOnly"`);
- the statement is available and its amendment window has elapsed (`code: "eudr.errors.amendWindowElapsed"`);
- the statement is available and another statement references it (`code: "eudr.errors.referencedDownstream"`).

Undoing an `eudr.statements.update` that would change the statement's status refuses the same way
when the statement is currently in one of those states, so an undo can no longer move an archived
or protected available statement back to an earlier status (and then make it removable). This
includes undoing the update that archived the statement; archived statements stay read-only.
Undos that leave the status unchanged, or start from a deletable state, behave as before.

This is a bug fix that narrows undo behaviour. There is no schema or API-shape change, and explicit
`eudr.statements.delete` responses are unchanged.

**Action for API clients:** match undo refusals on `code`, not on `error`.
### Akeneo imports bound media and response sizes and store media through the attachment upload path

The Akeneo client used to read every response body in full with no deadline once headers arrived.
The importer then wrote media straight to disk, outside the attachment size limit and the tenant
quota. Now:

- Media go through the shared attachment upload path. A file above `OM_ATTACHMENT_MAX_UPLOAD_MB`
  (default 25 MB) stops downloading at the limit. SVG/HTML/XML (active content) and executables are
  rejected. All three are skipped: the product imports without the file and a `warn` integration log
  entry with code `sync_akeneo.media_rejected` is written (linked to the product, not to a sync run).
- Imported media reserve and count against `OM_ATTACHMENT_TENANT_QUOTA_MB` (default 512 MB). When
  the quota is full, the product's import fails and is listed in the sync run.
- Media are stored with the partition's configured storage driver (no longer always `local`), with a
  sanitized file name, a sniffed MIME type and the byte size actually received. Downloads of one
  product's media run one at a time.
- `OM_INTEGRATION_AKENEO_REQUEST_TIMEOUT_MS` (default 30 000 ms) now covers the whole response,
  including reading the body. That includes media downloads.
- JSON and OAuth token responses above the new `OM_INTEGRATION_AKENEO_MAX_RESPONSE_BYTES` (default
  32 MiB) fail the request with `AkeneoResponseTooLargeError`. Error bodies quoted in thrown
  messages are truncated to 64 KiB.
- Removing media that Akeneo no longer lists now goes through `attachmentService.releaseScoped()`: the
  row is deleted before the stored bytes, and media another record still uses are kept.
- `downloadMediaFile()` returns `contentLength` as the number of bytes received, not the remote
  `Content-Length` header.

**Action for operators:** large catalogs may hit the tenant quota on import, so raise
`OM_ATTACHMENT_TENANT_QUOTA_MB` if needed. Raise `OM_INTEGRATION_AKENEO_REQUEST_TIMEOUT_MS` if large
media time out on slow links. Check the integration log for `sync_akeneo.media_rejected` warnings
after the first sync.

### Integration and bundle ids must not end in `__oauth_grant`

The new OAuth2 grant core in `integrations` stores each tenant-level grant as an
`integration_credentials` row with the id `<integrationId>__oauth_grant`, and reserves that suffix
so grant secrets never leave the grant service:

- `GET` and `PUT /api/integrations/:id/credentials` answer `404` for any id ending in
  `__oauth_grant`, even when an integration with that id is registered.
- `integrationCredentialsService.resolve()` and `resolveUpdatedAt()` no longer fall through to a
  `bundleId` ending in `__oauth_grant`; they return the child's own credentials or `null`.

No first-party integration or bundle id ends in the suffix, and every other id behaves as before.

**Action for module authors:** rename any integration or bundle id your module registers that ends
in `__oauth_grant`. To build a provider on OAuth2 grants, see the
[OAuth2 grants guide](apps/docs/docs/framework/modules/integrations-oauth-grants.mdx).

### Deleting an attachment keeps a stored file that other attachment rows still reference

Catalog copies variant media onto the product, and forwarding a message copies the source message's
attachments, by creating new `attachments` rows that reuse the source row's stored file
(`partition_code` + `storage_path`). Every path that deletes an attachment together with its stored
file used to remove that file with the row it was deleting, which broke all the other rows. Deleting a
row now removes the stored file only when no other row references it: `DELETE /api/attachments`,
`DELETE /api/attachments/library/:id`, `attachmentService.releaseScoped()`, `mercato attachments
delete` and the warranty-claims portal delete go through `removeAttachmentRecord`
(`@open-mercato/core/modules/attachments/lib/storageReferences`), and Akeneo media reconciliation
releases through `releaseScoped()`; the deferred `releaseScoped(…, { flush: false })` takes the same
storage-reference lock inside the caller's transaction. When two requests delete the same row at the
same time, `DELETE /api/attachments` and `DELETE /api/attachments/library/:id` now answer `404` to
the one that loses instead of a second `200`, `attachmentService.releaseScoped()` throws a `404`
`CrudHttpError` (not guaranteed in the deprecated mode below), and Akeneo media reconciliation skips
the row instead of failing the product.

Calling `attachmentService.releaseScoped(input, { flush: false })` when the entity manager is not
inside a transaction is deprecated. It still works for at least one minor release, but logs a
`[deprecated]` warning and decides at call time, without the lock: two such releases racing for rows
that share a stored file can leave the file orphaned (a storage leak) instead of deleting it, and a
copy created before the caller flushes is not seen. The lock only protects the decision while the
caller's transaction is open.

**Action for module authors:** if you call `releaseScoped` with `{ flush: false }`, call it inside
your own transaction (for example `withAtomicFlush(em, [...], { transaction: true })`) and run the
returned cleanup after commit — the documented contract. Expect the cleanup to be `undefined` when
the stored file is still referenced by another row. If you delete `Attachment` rows and their stored
files yourself, use `removeAttachmentRecord(em, attachment)` outside a transaction and delete the
file only when it reports `releaseStorage: true`.

The migration adds the index `attachments_storage_reference_idx` on
`attachments (partition_code, storage_path)`, built `CONCURRENTLY` outside a transaction.

### Webhook credential header values are hidden without `webhooks.secrets` (#7237)

`GET /api/webhooks/:id` and the `PUT /api/webhooks/:id` response (and their `/api/webhooks/webhooks/:id`
alias) now return `••••••••` as the value of credential-like custom headers unless the caller has
`webhooks.secrets`. A header counts as credential-like when its name contains (as a substring) `auth`,
`token`, `secret`, `key`, `pass`, `pwd`, `sig`, `hmac`, `session`, `cookie`, `jwt`, `bearer`,
`credential` or `private`, or when its value starts with an auth scheme (`Bearer `, `Basic `) or a
common token prefix. Header names, other values and the response shape are unchanged. The default
`employee` role (`webhooks.view` only) is affected; `admin` and `superadmin` (`webhooks.*`) still see
the stored values.

On `PUT /api/webhooks/:id`, a header whose value is exactly `••••••••` keeps its stored value, so a
client can send back what it read. The route answers `400 { error }` and writes nothing when:

- `••••••••` is sent for a header that has no stored value, or
- a caller without `webhooks.secrets` changes the webhook URL while keeping a stored credential header
  (by sending `••••••••` or by omitting `customHeaders`). Re-enter or remove those headers in the same
  request.

The `makeCrudRoute` update handler behind `PUT /api/webhooks/webhooks` applies the same rules; that route
currently answers `400 { error: "Invalid id" }` to every request for an unrelated reason.

**Action for API clients:** to change a hidden header, send a new value. To keep it, send
`••••••••` back unchanged. To delete it, omit the key (`customHeaders` is still a full replacement).
Grant `webhooks.secrets` to roles that must read the stored values. Code that deep-imports the
module helper `serializeWebhookDetail()` (`webhooks/api/helpers`) now gets redacted values unless it
passes `{ revealCredentialHeaders: true }`.
### Workflow `CALL_API` endpoints must match `APP_URL`'s origin and `/api/` path

A `CALL_API` activity used to accept an absolute endpoint whose host matched `APP_URL`, whatever its
scheme or path. Now the endpoint must have `APP_URL`'s exact origin (scheme, host and port), and its
path must be under `/api/` (under `<base path>/api/` when `APP_URL` has one, such as
`https://shop.example.com/store`). This applies to relative and absolute endpoints, and to every
redirect hop. A non-matching endpoint, an endpoint with embedded credentials, and an `APP_URL`
without an `http(s)` scheme fail the activity before the one-time API key is created.
`fetch` no longer follows redirects on its own: a redirect is followed only when its target passes
the same check, for at most three hops. Any other redirect fails with
`CALL_API refused to follow redirect …`.

**Action for operators:** fix any workflow definition whose `CALL_API` endpoint hard-codes a
different scheme (for example `http://` while `APP_URL` is `https://`) or a non-`/api/` path. Use a
relative `/api/...` path or `{{env.APP_URL}}/api/...` instead.

### MCP: filtered `tools/list`, owner-scoped pending actions, and `OM_MCP_MUTATION_MODE`

Spec: [`.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md`](.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md). Docs: `apps/docs/docs/framework/ai-assistant/mcp.mdx` → "Exposure, audit and mutation modes".

**`tools/list` on `mercato ai_assistant mcp:serve-http` is ACL-filtered.** It used to list every registered tool and check ACL only on `tools/call`. It now lists only the tools that pass the new exposure config (`OM_MCP_TOOL_ALLOWLIST`, `OM_MCP_TOOL_DENYLIST`, `OM_MCP_AGENT_TOOLS`, `--tools`, `--exclude-tools`, `--no-agent-tools`) **and** the list principal's ACL: the session user when the request carries `x-om-session-token`, otherwise the server API key's ACL. A server key with no features now lists only `context_whoami`. **Action:** OpenCode does not send `x-om-session-token` (its MCP config carries only `x-api-key`), so the web chat relies on the server key's roles: the key must carry roles. The key provisioned by `mercato ai_assistant mcp:ensure-api-key` copies its owner's roles and needs no change; if you set `MCP_SERVER_API_KEY` by hand to a key with no roles, grant it the roles the chat needs. Custom clients that discover tools with a featureless server key can instead send `x-om-session-token: <sess_…>` (the same token they pass as `_sessionToken`). Check the effective set with `yarn mercato ai_assistant mcp:list-tools --as-api-key <secret>`.

**Pending AI actions are scoped to their owner.** Before this release `GET /api/ai_assistant/ai/actions/:id`, `/confirm` and `/cancel` checked only `ai_assistant.view` plus tenant/organization, so any user in the same tenant and organization with that feature could read, confirm, or cancel another user's pending action. Now chat rows (`channel = 'agent'`) are reachable only by the user who created them, and MCP / `/tools/execute` rows (`channel = 'mcp' | 'tools-api'`) by their creator or a user holding the new `ai_assistant.pending_actions.approve` feature. Everyone else gets `404 pending_action_not_found`. **Action:** none for the chat UI (users only ever act on their own rows); custom integrations that confirmed other users' actions through these routes must act as the creator.

**New `ai_pending_actions` columns (additive).** `Migration20261022130536_ai_assistant` adds `channel text not null default 'agent'`, `api_key_id uuid null`, `correlation_id text null` and an index on `(tenant_id, organization_id, status, channel, created_at)`. Existing rows read as `agent`. Run `yarn db:migrate`.

**`OM_MCP_MUTATION_MODE` (`direct` | `deny` | `approval`).** Applies to `isMutation` tools called over the three MCP servers. `POST /api/ai_assistant/tools/execute` is not governed by it: that endpoint refuses mutation tools with `403` in every mode (see the issue #3805 entry above) and audits the refusal. Unset keeps `direct`, which is today's behaviour, so nothing changes until you set it; an invalid value falls back to `direct` with a warning. `deny` hides mutation tools and refuses calls with `MUTATION_REQUIRES_APPROVAL`. `approval` queues the write as a pending action that a human approves on **Pending AI actions** (`/backend/config/ai-assistant/pending-actions`); rows expire after `OM_MCP_PENDING_ACTION_TTL_SECONDS` (default `86400`). **Recommendation:** set `OM_MCP_MUTATION_MODE=approval` in production when MCP clients can reach write tools.

**New ACL feature `ai_assistant.pending_actions.approve`**, granted to `admin` through `setup.ts` `defaultRoleFeatures`. New tenants get it automatically. **Action for existing tenants:** run `yarn mercato auth sync-role-acls` (idempotent, additive) so admins can approve MCP pending actions.

**Audit.** Every MCP `tools/call` and `/tools/execute` call now writes an `access_logs` row of kind `ai_assistant.mcp_tool_call` (argument names only, never values). These rows follow the non-core retention window; add the kind to `AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA` to keep them longer.

### AI agent runs are now recorded, and `tool-loop-agent` agents receive their system prompt

**Run recording.** ai-assistant now writes one record per agent run to three new encrypted tables: `ai_agent_runs`, `ai_agent_run_steps` and `ai_agent_run_tool_calls`. This covers chat, `run-object` and internal callers of `runAiAgentText` / `runAiAgentObject`. The tables come from migration `Migration20261026192929_ai_assistant`, which `yarn db:migrate` applies.

- **Capture env vars:** `OM_AI_RUN_TRACE_CAPTURE` (`full` by default, or `metadata` / `off`), `OM_AI_RUN_TRACE_CAPTURE_PROMPT` and `OM_AI_RUN_TRACE_MAX_PAYLOAD_BYTES`.
- **Retention:** a daily `ai-agent-run-prune` worker deletes runs after `AI_AGENT_RUNS_RETENTION_DAYS` (30). On existing tenants, refresh the structural cache so the schedule registers.
- **Action for custom runners** that call `runAiAgentText` / `runAiAgentObject` and persist their own trace: pass `trace: { persist: false }`, or each run is recorded twice. The Agent Orchestrator native runner already does this.
- **Runs API and pages:** `GET /api/ai_assistant/ai/runs`, `/ai/runs/:id` and `/ai/conversations/:conversationId/runs`, plus **Agent runs** under `/backend/config/ai-assistant/runs`. They need the new ACL features `ai_assistant.runs.view` (`admin` and `employee`) and `ai_assistant.runs.view_all` (`admin`; lifts the own-or-shared-conversation scope). **Action for existing tenants:** run `yarn mercato auth sync-role-acls` (idempotent, additive).
- **Citations:** read tools can call `emitCitations(ctx, [...])` to attach sources; the chat shows them as a Sources list and runs captured at `full` keep up to 50 in `ai_agent_runs.citations` (no migration). `search.hybrid_search` and `search.get_record_context` now emit `record` citations. See `apps/docs/docs/framework/ai-assistant/citations.mdx`.

**`tool-loop-agent` system prompt.** Agents with `executionEngine: 'tool-loop-agent'` previously ran without their composed system prompt. They now receive it, so their responses can change. Re-check any prompt-level workaround you added to compensate.

### Agent invoke permission, AO agent dispatch from ai-assistant, agent tools and output integrity

Specs: [`.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md`](.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md) (Phase 4), [`.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-invocation-access-and-identity-binding.md`](.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-invocation-access-and-identity-binding.md) (Phases 1 and 5), [`.ai/specs/enterprise/agent-orchestrator/2026-10-21-output-integrity-guardrails.md`](.ai/specs/enterprise/agent-orchestrator/2026-10-21-output-integrity-guardrails.md) (Phases 1–2), [`.ai/specs/2026-10-21-document-structure-extraction.md`](.ai/specs/2026-10-21-document-structure-extraction.md) (Phase 3). Docs: `apps/docs/docs/framework/ai-assistant/mcp.mdx` → "Agent tools".

**Agent Orchestrator agents can require features to be invoked.** An agent that declares `requiredFeatures` (in `defineAgent` or `AGENT.md` frontmatter) is now checked in `AgentRuntimeService.run()` for every entry point: the run and rerun routes (`403 { code: 'agent_invoke_denied' }`), `delegate_agent` (`{ ok: false, error: 'agent_invoke_denied' }`), workflow `INVOKE_AGENT` steps, eval replays, ai-assistant `run-object` and agent tools. Agents that declare nothing behave as before. `GET /api/agent_orchestrator/agents` now lists only agents the caller can invoke unless the caller holds `agent_orchestrator.agents.manage`; items gain `invocable`, and managers also receive each item's `requiredFeatures` (other callers never see feature names). The bundled example agent `support.ticket_triage` now requires `agent_orchestrator.agents.view`. **Action:** if an agent you ship starts declaring `requiredFeatures`, make sure the roles that run it (and workflow grants that invoke it — saving such a workflow now returns a `warnings` entry `agent_invoke_not_covered`) hold those features. `OM_AGENT_INVOKE_ENFORCEMENT=off` turns the check into a logged warning while you adjust roles.

**`POST /api/ai_assistant/ai/run-object` runs Agent Orchestrator agents through the orchestrator.** It previously ran them as plain ai-assistant agents, outside `agentRuntime.run()` (no `AgentRun`, guardrails or trace). They now go through the `aiAgentRunDispatcher` port: the response keeps `{ object, finishReason, usage }`, returns `runId: null` and adds `agentRunId`, and a caller without the agent's features gets `403 agent_features_denied`. **Action:** callers that read `runId` for these agents should read `agentRunId`.

**Agents as tools.** `defineAgentTool` and `defineAiAgent({ mcpTool })` (from `@open-mercato/ai-assistant`) publish an object-mode agent as one tool for chat, MCP and `/tools/execute`; MCP results carry `structuredContent: { result, agentId, runId, agentRunId }`. `OM_MCP_AGENT_TOOLS=off` hides them.

**Agent-token door (opt-in).** `POST /api/agent_orchestrator/agent-api/agents/:id/run` accepts bearer agent tokens when `OM_AGENT_API_ENABLED=true` (404 otherwise), rate-limited by `RATE_LIMIT_AGENT_ORCH_AGENT_API_RUN_*`.

**Output integrity (opt-in per agent).** Agents can declare `integrity` rules (`evidence_quote`, `reference_exists`, `tool_consulted`, `custom`); the native runner then checks and may drop, repair, flag or block the structured output before it is stored or turned into a proposal. Agents without `integrity` are unchanged. Reference resolvers implement the type-only contract `@open-mercato/shared/lib/ai/referenceResolver` and register in DI as `agentReferenceResolver:<id>`; custom checkers register with `registerIntegrityChecker`. `OM_AGENT_INTEGRITY=off` records checks without changing outputs (shadow mode). `guardrailSetBodySchema` keeps validating grounding sets; read stored set bodies, which may now be integrity sets, with the new `agentGuardrailSetBodySchema`.

**Fixed:** `GET /api/agent_orchestrator/guardrail-checks` and `GET /api/agent_orchestrator/context-bundles` returned `500 DATABASE_ERROR` on every request; they now list rows.

### Agent run step metadata, trace capture policy and OpenTelemetry export

Specs: [`.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-run-observability-full-fidelity.md`](.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-run-observability-full-fidelity.md) (Phase 2), [`.ai/specs/enterprise/agent-orchestrator/2026-10-21-otel-genai-trace-export.md`](.ai/specs/enterprise/agent-orchestrator/2026-10-21-otel-genai-trace-export.md) (Phase 1). Docs: `apps/docs/docs/framework/ai-assistant/agent-trace-capture.mdx` and `agent-trace-otel-export.mdx`.

**Agent Orchestrator `llm` spans carry per-step model-call metadata.** Native runs now write `gen_ai.*` / `om.*` attributes on each `llm` span: parameters as sent, token usage including cached and reasoning tokens, `om.cost.micros`, latency, response id, request/response hashes and `om.capture.fidelity`. The legacy `inputTokens` / `outputTokens` / `finishReason` keys are kept. The trace page shows a "Model calls" card. Readers should use `readLlmSpanMetadata` rather than reading keys directly.

**Trace capture policy.** Each tenant can choose `off`, `metadata` (default) or `full` at `/backend/settings/trace-capture`, with per-agent time-boxed overrides and a separate level for eval runs. `full` records metadata only until content capture ships. Deployment defaults come from `OM_AGENT_TRACE_CONTENT_DEFAULT` and the ceiling from `OM_AGENT_TRACE_CONTENT_MAX`. The new ACL feature `agent_orchestrator.trace.view_content` (admin and superadmin through the module wildcard; not granted to narrower roles) is required to change the policy. **Action:** grant `agent_orchestrator.trace.view_content` to any custom role that should manage capture.

**OpenTelemetry export (opt-in, off by default).** With `OM_AGENT_OTEL_EXPORT=on` and an endpoint (`OM_AGENT_OTEL_EXPORT_ENDPOINT`, or the platform `OTEL_EXPORTER_OTLP_*` variables), tenants that opt in at `/backend/settings/otel-export` export finished runs as OTLP/HTTP JSON with GenAI semantic conventions. Exports carry metadata only, never prompts, responses or encrypted fields. Delivery is at-least-once with deterministic trace and span ids. Backfill with `yarn mercato agent_orchestrator otel:export`. A local collector and Jaeger profile ships in `starters/docker/compose.agent-otel.yml`. `GET /api/agent_orchestrator/runs/:id` gains an additive `otel` field.

**Fixed:** module configuration cached by `moduleConfigService` was scoped by the caller's cache tenant, so persistent subscribers and workers could read settings up to 60 s stale after a change made through an API route (this affected the agent auto-approval policy). Cache entries are now scoped by the configuration row; the cache key version changed, so existing entries are simply re-read.

### Agent integrity routing, agent principals, trace content capture and portable eval sets

Specs: [`output-integrity-guardrails`](.ai/specs/enterprise/agent-orchestrator/2026-10-21-output-integrity-guardrails.md) (Phases 3–5), [`agent-invocation-access-and-identity-binding`](.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-invocation-access-and-identity-binding.md) (Phases 2–4), [`agent-run-observability-full-fidelity`](.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-run-observability-full-fidelity.md) (Phases 3–4), [`chat-run-tracing-and-citations`](.ai/specs/2026-10-21-chat-run-tracing-and-citations.md) (Phases 3–4) and [`eval-reports-and-reproducible-regression`](.ai/specs/enterprise/agent-orchestrator/2026-10-21-eval-reports-and-reproducible-regression.md) (Phases 3–5). Docs: `agent-trace-capture.mdx`, `citations.mdx`, `agent-eval-ci.mdx` under `apps/docs/docs/framework/ai-assistant/`.

**Database migration (`audit_logs`).** `Migration20261028052954_audit_logs` adds `action_logs.correlation_keys text[]` and a GIN index. On a large `action_logs` table, create the index ahead of the deploy with `create index concurrently if not exists "action_logs_correlation_keys_idx" on "action_logs" using gin ("correlation_keys");` so the migration's `create index if not exists` becomes a no-op. Correlation is forward-looking: action logs written before the upgrade carry no run correlation.

**New ACL features.** `ai_assistant.runs.view` (`admin`, `employee`) and `ai_assistant.runs.view_all` (`admin`). **Action for existing tenants:** run `yarn mercato auth sync-role-acls` (idempotent, additive), and grant the features to any custom role that should see chat runs.

**OAuth identity routes are public.** `POST /api/agent_orchestrator/identity/token` and `/identity/agent/auth` now declare `requireAuth: false`; each handler authenticates and rate-limits the client itself. Callers no longer need a staff session. Bad client credentials (including a malformed `client_id`) answer `401 invalid_client`.

**Agents with a declared principal act as that principal.** `defineAgent({ principal })` provisions one principal per organization (`yarn mercato agent_orchestrator principals:sync`, also run by the setup hook). Writes made by such an agent are attributed to its principal rather than to the user who started the run, and a `required` principal that is missing or disabled refuses the run with `409 agent_principal_missing`. With `OM_AGENT_TOOL_ACL_MODE=intersect` (default `caller`) or `principal.toolAcl`, the tool set narrows to features both the caller and the principal hold. `agentPrincipalService.resolve` now returns only enabled principals; **action for custom callers** of that DI service: a disabled principal now resolves to `null` instead of the disabled row.

**Integrity review routing.** An `abstain_or_review` rule with `route: 'review'` emits `agent_orchestrator.run.review_requested` (new event, `clientBroadcast: true`). Auto-approval now honours `holdsAutoApproval` on `warn` checks: a proposal held this way stays pending with `auto_disposition_block='guardrail'`, and the Caseload names the holding rule. **Action:** if you relied on auto-approval for runs whose checks warn, review which rules set `holdsAutoApproval`.

**Trace content capture.** At the `full` capture level, native runs store redacted request and response artifacts in the `agent-trace-content` storage namespace, capped per artifact by `OM_AGENT_TRACE_CONTENT_MAX_BYTES` (default 1 MiB), readable only with `agent_orchestrator.trace.view_content`, and deleted by a daily per-organization retention worker. This needs a tenant storage integration; without one the status is `storage_unavailable`. Keep a bucket lifecycle rule as a backstop for missed retention days. `GET /api/agent_orchestrator/runs` gains an additive `createdBefore` filter, and runs can be compared via `GET /runs/:id/compare`.

**Chat runs and citations.** See the two bullets added under "AI agent runs are now recorded" above.

**Portable eval sets.** New production dependency **`yaml` 2.9.0** in `@open-mercato/enterprise`. Eval sets can be validated, exported and imported as YAML/JSON (`yarn mercato agent_orchestrator eval-set validate|export`, `eval --cases <file>`, `POST /api/agent_orchestrator/eval-sets/import`, `GET /api/agent_orchestrator/eval-sets/:version/export`). Files refuse `gate` severity on `llm_judge` assertions; export writes those as `warn` and reports the keys. Tool fixtures can be recorded and replayed from the CLI only (`--record`, `--replay`, `--on-fixture-miss`), capped by the new `OM_AGENT_EVAL_TOOL_FIXTURE_MAX_BYTES` (default 5 MiB); fixture files contain tenant data and are written with mode `0600`. `defineAgent` accepts `modelSettings` and `evalRubrics`; judge assertions can reference a rubric with `rubricRef`. Eval reports' `environment` block now carries effective settings (never `providerOptions` values), seed `honored`, providers and `toolMode`.

**Additive package exports.** `@open-mercato/ai-assistant` exports `emitCitations`, `aiCitationSchema`, `isSafeHref`, `withToolReplayContext` and related types; `@open-mercato/ui` exports the citation resolver registry (`registerCitationResolver`) and `CitationsPart`; `@open-mercato/shared` exports `intersectFeatureGrants`. `McpToolContext` gains an optional per-call `uiParts` collector. No existing signature changed.

### OTel content export, OTLP protobuf, tenant OTLP endpoints and per-section document search

Specs: [`otel-genai-trace-export`](.ai/specs/enterprise/agent-orchestrator/2026-10-21-otel-genai-trace-export.md) (Phase 2) and [`document-structure-extraction`](.ai/specs/2026-10-21-document-structure-extraction.md) (Phase 4). Docs: `apps/docs/docs/framework/ai-assistant/agent-trace-otel-export.mdx` and `apps/docs/docs/api/attachments.mdx`.

**OTel content export is now possible (off by default).** Prompt and completion content leaves only when all three locks hold: `OM_AGENT_OTEL_EXPORT_CONTENT=allow`, the tenant sets `content: full` (requires `agent_orchestrator.trace.view_content`), and the run was captured at `full`. Exported content gets a second redaction pass that follows the run's captured `redactPii` (secrets always; emails, IBANs, cards and phones only with `redactPii` on), per-attribute and per-run caps, and an access-log entry per exported artifact. Tool arguments/results export only when a tool span carries a tool call id (native and OpenCode runs don't record it yet). The `otel:export --dry-run` output never contains content.

**OTLP/HTTP protobuf.** `OM_AGENT_OTEL_EXPORT_PROTOCOL` accepts `http/protobuf` in addition to `http/json` (hand-encoded; no new dependency).

**Per-tenant OTLP endpoints (off by default).** New integration `agent_orchestrator_otel_export` (credentials per organization: endpoint, secret headers, protocol) and the additive tenant setting `destination: deployment | integration`. Enable with `OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS=allow`; private collectors need `OM_AGENT_OTEL_EXPORT_PRIVATE_HOSTS`. Tenant endpoints are SSRF-vetted and DNS-pinned, never follow redirects, and fail closed (no fallback to the deployment endpoint). With tenant endpoints allowed, export counts as enabled even without a deployment endpoint. The settings API gains `integration: { configured, enabled }` and `deployment.tenantEndpointsAllowed` (additive).

**`SearchEntityConfig.shouldIndex` (additive, `@open-mercato/shared`).** An optional per-record gate honoured by `SearchIndexer` and the `query_index` token writer: a non-`true` result or a throw removes the record from search instead of indexing it. Configs without the hook behave as before. **Action for custom search modules:** none, unless you want per-record opt-in.

**Per-section document search (off by default).** New search entity `attachments:attachment_document_section`, indexed only for partitions with `indexDocumentSections` on; section text then reaches the fulltext/vector stores in plaintext (the partition UI warns about this). Toggling the flag now enqueues a sync job; `mercato attachments structure search-sync --partition <code>` re-syncs on demand. `releaseScoped(…, { flush: false })` may now return a search-only cleanup callback when the stored file is still shared — callers must still invoke a returned callback after commit. `attachments.get_document_sections` now emits `attachment` citations.

**Rolling deploys:** the `attachments-document-structure` queue now also carries `section-search` jobs. Drain the queue or roll workers before web nodes so an older worker never receives the new job kind (it would fail it). Enabling `OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS=allow` without a deployment endpoint makes export count as enabled; tenants left on `destination: deployment` then record `deployment_unconfigured` per run.

### Agent platform follow-ups: enforced output guardrails, principal sync, attachment lifecycle and caller-filtered section search

Specs: the [agent platform roadmap](.ai/specs/2026-10-21-agent-platform-capabilities-roadmap.md) (findings F10–F12, F23), [`output-integrity-guardrails`](.ai/specs/enterprise/agent-orchestrator/2026-10-21-output-integrity-guardrails.md), [`agent-invocation-access-and-identity-binding`](.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-invocation-access-and-identity-binding.md) and [`document-structure-extraction`](.ai/specs/2026-10-21-document-structure-extraction.md).

**`tool_scope` now enforces for every native agent with tools.** Previously the check passed structurally unless the agent declared `integrity`. The native runner now collects the run's tool calls whenever the agent has a non-empty effective allowlist (own + skill + delegate tools) and passes them to `checkOutput`, so a run that called a tool outside that list (or a mutation tool) is **blocked**. Toolless agents are unchanged. **Action:** before upgrading, check that each agent's `tools` lists every tool it really calls; review `agent_guardrail_checks` rows with `kind = 'tool_scope'` and `result = 'block'` after the rollout.

**OpenCode runs now run base output guardrails.** An OpenCode run of an agent without `integrity` runs `checkOutput` (schema + `tool_scope`) on the submitted outcome, persists one check row per check and **fails the run on a block**; the guard results reach the proposal as for native runs. Agents with `integrity` keep running only the integrity rules on the outcome.

**Sync principal endpoint.** New `POST /api/agent_orchestrator/agents/:id/principal/sync` (feature `agent_orchestrator.identity.manage`) and a "Sync principal" button in the agent's Access section re-run the same idempotent provisioning as the setup hook and `principals:sync`; it has no undo. `syncAgentPrincipals` gains an optional `disableUndeclared` flag (additive). Grant `agent_orchestrator.identity.manage` to the roles that should use it.

**Audit projection backfill now applies its filters.** `mercato audit_logs projections:backfill` previously ignored the tenant/organization scope, the not-forced filter and its keyset cursor (a `--force` run re-processed the first batch forever). It now honours them, and a non-forced run also picks up rows whose `correlation_keys` is null. **Action:** if you ran it before for run-to-action correlation, run it again without `--force` (optionally scoped with `--tenant` / `--org`) to fill `correlation_keys`. `GET /api/agent_orchestrator/audit/by-instigator/:humanUserId` now returns decrypted `command_id` / `action_label`.

**`releaseScoped` emits the delete event and always returns the cleanup callback with `flush: false`.** `attachmentService.releaseScoped` now emits `attachments.attachment.deleted` (plus the query-index and thumbnail-cache side effects the DELETE route has) once per removed attachment after commit. With `flush: false` the post-commit cleanup callback is **always** returned, not only when the stored file is shared. **Action for custom modules:** invoke the returned callback after your transaction commits, or the delete event is never emitted. `DefaultAttachmentService` accepts an optional fifth constructor argument (data-engine resolver; additive).

**OCR runs on a durable queue.** LLM OCR is enqueued as an idempotent `attachments-ocr` job (worker `attachments/workers/ocr.ts`, coalesced per attachment) instead of `setImmediate` in the web process, so a restart no longer drops pending OCR. `OM_ATTACHMENT_OCR_MAX_CONCURRENCY` (default `2`) now sets the worker concurrency, capped at 20; the in-process scheduler remains only as a fallback when enqueueing fails. Failed OCR jobs are not retried. **Action:** run a worker that consumes `attachments-ocr` (the default `yarn dev` / worker processes auto-discover it); size `OM_ATTACHMENT_OCR_MAX_CONCURRENCY` per worker, not per web replica.

**Search: `filterResults` visibility hook and caller-filtered section hits.** `SearchEntityConfig.filterResults(ctx)` (optional, `@open-mercato/shared`) and `SearchOptions.viewer` (`{ auth, container }`) are additive. For an entity that declares the hook, `SearchService` drops all of its results when no `viewer` is passed or the hook throws (fail closed). `/api/search/search` and `/api/search/search/global` pass the viewer. `attachments:attachment_document_section` declares the hook: section hits are filtered by the same rule as opening the file (including owner resolvers). **Behaviour change:** `searchService.search()` callers without a `viewer` (AI search tools, CLI, agent retrieval, catalog merchandising) no longer receive section hits — use `attachments.get_document_sections`. Filtering runs after the strategy limit, so a page can come back shorter than requested. **Action for custom code:** pass `viewer` when searching on behalf of a user.

### MCP: an invalid `OM_MCP_MUTATION_MODE` now refuses to start

Docs: `apps/docs/docs/framework/ai-assistant/mcp.mdx` → "Exposure, audit and mutation modes".

Until now, a value other than `direct`, `deny` or `approval` fell back to `direct` with a startup warning. A typo such as `OM_MCP_MUTATION_MODE=aproval` therefore turned approval off and let MCP write tools run with no human in the loop. Now `mcp:serve`, `mcp:serve-http`, `mcp:dev` and `mcp:list-tools --effective` exit with an error naming the bad value, the same way an invalid `--mutation-mode` already did. A valid `--mutation-mode` flag still overrides the env var. Code that reads the setting without starting a server (the `/api/ai_assistant/tools` view, the pending-action re-check) treats an invalid value as `deny`. `collectMcpExposureWarnings` is deprecated in favour of `findMcpExposureConfigError` / `assertValidMcpExposureConfig`.

**Action:** before upgrading, check that `OM_MCP_MUTATION_MODE` is unset or one of `direct`, `deny`, `approval` on every host that runs an MCP server.

### MCP: agent tools are rate-limited

Docs: `apps/docs/docs/framework/ai-assistant/mcp.mdx` → "Agent tools" → "Rate limit".

Calls to agent tools (`defineAgentTool` / `mcpTool`) over `mcp:serve-http`, `mcp:serve`, `mcp:dev` and `POST /api/ai_assistant/tools/execute` now consume a rate-limit bucket per tenant and API key (per user for session-token callers): 30 calls per 60 seconds by default, tunable with `RATE_LIMIT_AI_AGENT_TOOL_POINTS` / `_DURATION` / `_BLOCK_DURATION`. Over the limit the call returns `RATE_LIMITED` without running the agent (`429` + `Retry-After` on `/tools/execute`). When the registered limiter cannot decide (e.g. Redis unreachable) the call returns `RATE_LIMIT_UNAVAILABLE` (`503`). Plain tools, agent tools called inside an agent loop, and workers are not affected; with `RATE_LIMIT_ENABLED=false` nothing is limited. The new `errorCode` values are additive.

**Action:** if an MCP client runs agent tools in bulk with one API key, raise `RATE_LIMIT_AI_AGENT_TOOL_POINTS` for that deployment.
### `staff` EP-40 capacity providers now drive the timesheet targets and may answer asynchronously (#6934)

**Who is affected:** apps that register a capacity provider, or that replaced the
`timeCapacityResolver` DI key. No change is required. The provider contract is additive.

**What changed:**

- The Timesheet footer, load bars, default expanded day and My Work KPIs now resolve their
  target through `timeCapacityResolver.resolveCapacityAsync`, via the new
  `GET /api/staff/timesheets/capacity` route. With no provider registered, every number
  and the "Target (d × h)" caption are unchanged.
- `CapacityProvider` gained an optional `resolveAsync`, for providers that read their own
  data. `resolve` stays synchronous and required.
- `CapacityResult` gained an optional `label` and `labelKey` for the footer caption.
- Answers are now validated more strictly. Any of these falls back to the built-in:
  negative minutes, a date key that is not a real calendar day, or a missing map. Days
  outside the requested range are dropped. The total is recomputed as the sum of the
  per-day targets, and a `null` total clears the per-day map.

**Recommended:**

- Move synchronous callers from `resolveTimesheetCapacity` /
  `timeCapacityResolver.resolveCapacity` (both now `@deprecated`, and they never consult
  `resolveAsync`) to `resolveTimesheetCapacityAsync` / `resolveCapacityAsync`.
- A `timeCapacityResolver` override that implements, or replaces, only `resolveCapacity`
  keeps working. Its answer is treated as contributed, so the footer shows a neutral
  "Target". To report `isBuiltIn` yourself, also replace `resolveCapacityAsync`.

### Time tracking: a new built-in setting key `defaults.entryMode` (#6989)

The staff time-tracking settings gain a new built-in key, `defaults.entryMode`
(`'task' | 'project'`, default `'task'`). It switches the time entry dialog between logging
time against a task (today's behaviour) and against a project with an optional task. Tenants
that never change it see no difference.

**Action for module authors:** none, unless your module already contributes a key with the
same id through `registerTimeTrackingSettingKey({ group: 'defaults', key: 'entryMode', … })`.
A contribution cannot replace a built-in, so that registration now throws at load; rename
your key. Code that asserted the exact `defaults` group shape or counted
`TIME_TRACKING_SETTING_KEYS` should expect the extra key, and an exhaustive
`Record<TimeTrackingSettingKey, …>` needs an entry for `'defaults.entryMode'`. Payloads sent to
`PUT /api/staff/timesheets/settings` and `writeTimeTrackingSettings` may still omit it — the
registry fills in the default.

The time entry dialog's `propsSchema` is now a named export,
`timeEntryDialogPropsSchema` from
`@open-mercato/core/modules/staff/lib/time-tracking-ui/TimeEntryDialog`. A replacement can
import its contract instead of copying it.

### `TimeReportingSettings.lastProjectId` deprecated in favour of a shared staff timesheet preference (#3750)

The Time Reporting dashboard widget used to remember the member's last-used project privately, in its own widget settings (`TimeReportingSettings.lastProjectId`, persisted by the dashboard host into `dashboard_layouts.layout_json`). The timesheets page's `TimerBar` had no memory at all, so the product's two timer surfaces disagreed about the same fact.

That memory now lives in a `staff`-owned store shared by both surfaces:

- Table `staff_timesheet_preferences`, one row per `(organization_id, tenant_id, staff_member_id)`.
- `GET` / `PUT /api/staff/timesheets/my-preferences` — self-scoped (there is no member parameter), gated on `staff.timesheets.manage_own`, and written on a **successful timer start only**.

`TimeReportingSettings.lastProjectId` is **retained and still dual-written** for at least one minor version:

- **Read**: the shared preference wins; the legacy setting is a read-through fallback used only when the shared value is null. Members whose only memory is the legacy setting keep it, and the next successful start writes it through to the shared store.
- **Write**: a successful start **from the dashboard widget** writes both stores, so rolling this change back leaves that member's widget default intact. A start from the timesheets-page `TimerBar` writes the shared store **only** — the legacy field belongs to the widget's own settings and the `TimerBar` has no access to them. A member who only ever starts timers from the timesheets page therefore has no legacy value to roll back to, and after a rollback the widget would fall back to whatever `lastProjectId` it last wrote itself (possibly nothing). That is a one-click cost, not data loss: the shared row survives the rollback and is read again on roll-forward.

**Action for downstream:** none required during the deprecation window. Module authors reading `TimeReportingSettings.lastProjectId` directly should move to `GET /api/staff/timesheets/my-preferences` (or the `useTimesheetPreference` hook in `packages/core/src/modules/staff/lib/timesheets-ui/`) before the field is removed. Authors who *write* it should note that the shared preference now takes precedence on read, so a write to the legacy field alone will not change what the widget preselects for a member who already has a shared row.

### Staff orphan-segment backfill is not reversible (#6409)

Soft-deleting a time entry used to leave its work segments live, some of them still open. #6409 cascades every soft-delete to the segments and ships a one-off data migration, `Migration20260826193000_staff_segment_orphan_backfill`, that repairs the rows written before the fix: each segment of a soft-deleted entry takes the entry's `deleted_at`, and a still-open segment is closed at that same instant.

The migration's `down()` is intentionally a no-op. A rollback cannot tell the rows the backfill stamped from the ones the runtime cascade has stamped since, so rolling the migration back leaves the repaired segments as they are. That is safe: every row it touches belongs to an entry that is already soft-deleted, so no scoped read returns it.

**Action for operators:** none required. To size the repair before deploying, count the affected segments:

```sql
select count(*) from staff_time_entry_segments s
join staff_time_entries e on e.id = s.time_entry_id
where e.deleted_at is not null and s.deleted_at is null;
```

Take a backup first if you may need the pre-repair rows back; rolling the migration back will not restore them.

### Staff time-entries totals cover the whole filtered set and render inside the table (#6990)

The time-entries list (`/backend/staff/time-tracking/entries`) now asks
`GET /api/staff/timesheets/time-entries` for `includeTotals=true`, which adds an optional `totals`
object (`entryCount`, `durationMinutes`, `roundedMinutes`, and `money` per currency for a holder of
`staff.timesheets.rates.view`) computed over every row matching the filters, not just the page.
`money` is priced per entry exactly like the row `cost` (`entryAmount`), so it equals the sum of
the row costs. Without the parameter the response is unchanged.

The totals footer is no longer a separate card under the pagination. It renders inside the table
frame through the `data-table:staff.time_entries.list:footer` injection spot (widget
`staff.injection.time-entries-summary-footer`), and the page passes its own `injectionContext`
(`tableId`, `title`, `entriesSummary`). The `staff.entries_summary_footer` component replacement keeps
its props and gains an optional `totals`.

The page also stops showing each filter twice: it passes the new optional `DataTable` /
`FilterBar` prop `showActiveFilterChips={false}` (default `true`, so other hosts are unchanged),
leaving the presets and entry chips as the only chip layer.

**Action for module authors:** none required. A `staff.entries_summary_footer` replacement that
should show whole-set figures reads `props.totals` (it is `null`/absent when unavailable, in which
case `props.summary` still holds the page sums). A replacement styled as a standalone card may want
to drop its outer border now that it sits inside the table frame.

### Sales quote enrichment and document injection hosts (#7782, #7783)

Sales quote header reads now run registered response enrichers for `sales:sales_quote`, including the list endpoint and its `?id=` detail read path. Order-only enrichers remain targeted to `sales:sales_order`; URLs, native response fields, and document calculations are unchanged.

**Action for extension authors:** review existing quote-targeted and wildcard enrichers that may previously have been dormant. They must add namespaced, scoped data, enforce their declared feature gates, and retain safe timeout/fallback and cache behavior. No database migration is needed.

The four advertised `detail:sales.{order|quote}:{stage-bar|closure}` IDs now mount real render-widget hosts on the Sales document page. Existing registrations for these IDs may begin rendering after upgrade. Their context follows the document detail host (`kind`, `record`, `formId`, `resourceKind`, `resourceId`, `retryLastMutation`) plus `documentId`, `organizationId`, and `tenantId` from the scoped record, with current document data and the standard local data-change callback. Contributors persist their own data through authorized, guarded APIs; the hosts do not introduce native status/closure mutations or automatically save contributed fields. Empty hosts show no placeholder UI.

**Action for widget authors:** check feature gates and order/quote assumptions before enabling previously dormant widgets. Existing tabs/details/shipping IDs and native document behavior remain available.

### Planner availability replace refuses invalid windows (#9171)

`POST /api/planner/availability-weekly`, and `POST /api/planner/availability-date-specific` for
availability, now return `400` with the translated `planner.availability.errors.invalidWindow`
message when a window's end is not after its start (after resolving it in the given timezone) or a
time is outside `00:00`-`23:59`, such as `24:00`. Before, the request returned `200` and still
deleted the hours the bad window was meant to replace. URLs and request/response shapes are
unchanged, and nothing is written when the request is refused.

One bad window refuses the whole request: a batch that mixes valid and invalid windows, which used
to save the valid ones, now saves nothing, and a request whose bad window met no existing rules,
a no-op before, also gets `400`. A date-specific availability request with windows that lists an
impossible date such as `2026-02-30`, which used to be skipped, is refused too. Date-specific
`kind: 'unavailability'` requests still ignore their windows. Because the check uses resolved
instants, a date-specific window that a DST gap collapses or inverts (`02:30`-`03:30` on a
spring-forward day) is refused as well; the availability editor can still send one and now shows
this error instead of deleting that day's hours. Redo of an action log recorded before this change
that contains such a window now fails instead of deleting hours.

**Action for API callers:** split an overnight window into two windows on consecutive days, send
`23:59` instead of `24:00` for the end of the day, send only real calendar dates, and treat a `400`
as "nothing changed" and resend the corrected full set of windows. There is no warn-first bridge
because a bad window never produced a rule; it only deleted existing hours.

Existing data is not repaired: hours already lost through this path are not restored by the
upgrade and have to be re-entered through the editor or the API. No database migration is needed.

### `GET` time-project employees now enforces project membership (#8885)

`GET /api/staff/timesheets/time-projects/{id}/employees` only required the global
`staff.timesheets.projects.view` feature. A staff member holding that feature, but not an
active member of the project in the URL and without `staff.timesheets.projects.manage`, could
read that project's membership roster — roles, status, assignment start/end dates — the same
way the sibling `time-projects` list route already prevents for the project itself.

The route now resolves the caller's project access the same way (`resolveFeatureAccess` +
`resolveProjectAccess` + `assertProjectAccess` from `lib/time-tracking/{featureAccess,access}.ts`)
and denies a non-member with the same non-enumerable `404 { "error": "...", "reason":
"no_project_access" }` the project-list route answers for a project the caller cannot see — so
the response cannot be used to tell "exists but forbidden" apart from "doesn't exist." A caller
with `staff.timesheets.projects.manage` is unaffected. Neither `?timeProjectId=` on the query
string nor an advanced-filter condition on `time_project_id`
(`?filter[conditions][0][field]=time_project_id...`) can override the URL's project id — the
latter is consumed via `consumeAdvancedFilterState`/`mergeAdvancedFilterTree` and AND-combined
with the route's own scope, the same pattern `devices`/`customers.people` already use, so it can
only narrow the result, never redirect or widen it onto another project.

**Action for integrators:** a caller that was relying on this endpoint to read a project it is
not a member of (and does not manage) now gets `404` instead of `200`. This was always a bug —
treat it as the fix it is, not as a behavior to route around. No route path, request shape, or
response schema changed for an authorized caller.

### Gmail connect requires a resolvable mailbox address (#9498)

Gmail OAuth connect now fails with `exchange_failed` (the translated "Failed to connect channel."
message) when neither Google userinfo nor the Gmail profile returns the mailbox address. Before, it
saved a channel with no address, which never matched a Pub/Sub push and sent as `From: me`.
Userinfo is still tried first; when it fails or has no email, the adapter reads `emailAddress` from
`users.getProfile`. With the default scopes this only happens when both Google calls fail, and
retrying the connect is enough.

**Action for operators with custom Gmail scopes:** a scope set that allows neither the userinfo
email nor `users.getProfile`, such as send-only (`gmail.send`), can no longer connect. Add `email`
(or `https://www.googleapis.com/auth/userinfo.email`), or one of `mail.google.com`, `gmail.modify`,
`gmail.compose`, `gmail.readonly` or `gmail.metadata`, then reconnect. Channels already saved
without an address are not repaired. No database migration or API change is needed;
`GmailApiClient.getProfile` only gains an optional `options` argument.

### Shipping carrier cancel and tracking refresh answer 404 for unknown shipments (#9231)

`POST /api/shipping-carriers/cancel` and `POST /api/shipping-carriers/tracking/refresh` now answer `404` with a localized `{ "error": "Shipment not found" }` body when the `shipmentId` does not exist or belongs to another tenant or organization. They used to answer `502` "Carrier provider request failed. Try again later." and log a provider upstream error, although no carrier was called. `GET /api/shipping-carriers/tracking` was documented to answer `404` for this case, but on production builds the lookup miss fell through to `502` there too; this change restores its `404`.

**Action for API clients:** treat this `404` as final and do not retry it; keep retry/backoff for `502`, which still means a real carrier failure. Branch on the status code, not the `error` text, because the text follows the request locale. Alerts on the upstream-error log for these routes stop firing for unknown ids. No database migration is needed. See [the specification](.ai/specs/2026-11-10-shipping-carriers-cancel-refresh-not-found.md).

## 0.8.0 → 0.9.0 (2026-10-09)

### `POST /api/auth/logout` no longer requires a valid access token (#7225)

The staff logout route is now declared `requireAuth: false`. Its handler already revoked the
session named by the `auth_token` JWT's `sid` claim and the one behind the `session_token` cookie,
but the dispatcher used to answer `401` before the handler ran whenever the access token was
missing or no longer verified, and that `401` cleared no cookie. A logout from a tab whose 8-hour
access token had lapsed therefore left the remember-me `session_token` (`REMEMBER_ME_DAYS`, default
30 days) valid in the database and in the browser, so the next visit signed the user straight back
in.

A `POST /api/auth/logout` that carries an `auth_token` or `session_token` cookie, valid or not,
now revokes whatever session those cookies identify, clears both cookies and redirects to `/login`
(`307`). A request that carries neither cookie is only redirected, with no `Set-Cookie`. Every
staff session cookie is `SameSite=Lax`, so a cross-site form POST carries neither cookie: it can
neither revoke a session nor clear the user's cookies. The route stays POST-only.

**Action for integrators:** none, unless a client treated a `401` from logout as "already signed
out". It now receives the `307` redirect instead.

### Warranty claim undo refusals return a localized `error` plus a `code`; claim-line undos refuse stale state

Undoing a `warranty_claims` claim command through `POST /api/audit_logs/audit-logs/actions/undo` used to
answer `409 { "error": "warranty_claims.errors.conflict" }` with the raw i18n key. It now answers
`409 { "error": "<localized message>", "code": "warranty_claims.errors.conflict" }`.

Claim-line undos (`warranty_claims.claim_line.create`, `.update`, `.delete`, `.receive`,
`.release_quarantine`, `.set_assessment`) used to write their stored snapshot over the line whatever had
happened since. Undoing a line update after the line was received, for example, wiped its grade and
quarantine hold. They now refuse with `409` and change nothing when:

- the line changed after the operation, the claim was deleted, or the log entry has no after-snapshot
  (`code: "warranty_claims.errors.conflict"`);
- the claim status no longer allows the edit, for example a closed claim
  (`code: "warranty_claims.errors.lineLocked"` or `"warranty_claims.errors.receivingStatusInvalid"`).

Undoing a line delete no longer re-creates a row that is missing. Undoing a set-assessment now
recomputes the claim header totals.

**Action for API clients:** match undo refusals on `code`, not on `error`.

<a id="discord-proposals"></a>

### Discord AI reply proposals require system origin (issue #7312)

Approving or dismissing an unmarked `channel_discord.ai_reply_proposal` message now fails.
Previously, a user with `messages.compose` could forge an approval card that caused a colleague
to post attacker-written text as a public reply. Proposal creation now records a server-only
origin marker, and both actions verify it against the stored content and tenant/organization.

**Emergency security waiver:** the surface is approval/dismissal through the existing provider
actions and commands; the classification is security behavior narrowing. Route URLs,
action/command IDs, schemas, signatures, and database fields remain unchanged. Continued
acceptance of unmarked cards is itself the exploit: they cannot be distinguished from forgeries.
A legacy fallback, including checking the mutable bot email, would retain the exploitable branch,
so no legacy bridge or toggle exists. The PR must carry `security` and a named human maintainer
approval acknowledging this waiver before merge. The Discord spec contains the corresponding
"Migration & Backward Compatibility — proposal origin" section.
Public compose and draft-update requests cannot supply this marker.

**Module authors:** use the Discord provider's `fileDiscordReplyProposal` helper for new cards.
Posting the message type through `/api/messages` or an unstamped internal compose no longer
produces an actionable proposal. No new dependency, configuration, or database migration is needed.

**Operators:** upgrade all app/worker processes, remove pending unmarked cards, and generate
fresh proposals. Old cards cannot be distinguished from forgeries; do not backfill markers using
their text or sender email. Inspect prior approved replies if forgery is suspected. Normal
messages and fresh system-filed proposals retain their existing behavior.

### AI-chat session tokens: hashed storage, deploy the app and the MCP server together (#2254, #7304)

`api_keys.session_token` (the ephemeral AI-chat/MCP bearer credential) is replaced by a SHA-256
`api_keys.session_token_hash`. The old column is kept as a deprecated, always-`null` bridge —
nothing reads or writes it anymore — rather than dropped, so it is safe to leave in place across
a rolling deploy.

**Deploy the app and the standalone MCP process (`mcp:serve-http`/`mcp:dev`) together.** During
the window where they run different code versions:
- A session minted by the *old* code (plaintext-only) is still resolved by the *new* code — it
  falls back to the plaintext column on a hash miss and self-heals the row onto the hash on
  first use — so upgrading the app ahead of the MCP process is safe.
- A session minted by the *new* code (hash-only) is **not** resolved by an *old* MCP process
  still running against the same database — the old binary has no way to know about the hash
  column. Upgrading the MCP process after the app, or running both from the same deploy, avoids
  this. If hit anyway, the user sees "Your chat session has expired" and recovers by reopening
  the chat window; no data is corrupted.

**Rolling back after this migration is destructive to sessions minted since the upgrade.** The
migration backfills the hash from, and then clears, the plaintext column for rows that already
existed; it cannot retroactively plaintext-store sessions minted by the new code after that
point. Rolling back (`down()`) drops the hash column, so any session minted between the forward
migration and the rollback is unrecoverable — users must reopen their chat windows. This is the
same one-time-TTL (120-minute) cost paid by any session mid-flight at rollback, not an ongoing
state.

### Payment gateway webhooks: opt-in transport, locator and response options; ambiguous matches are rejected

`registerWebhookHandler(...)` accepts new optional options for providers that sign form-encoded bodies or expect a specific acknowledgement:

- `readSessionIdHint(payload, context?)` now also receives `{ rawBody, headers }`.
- `readPaymentIdHint(payload, context?)` is a second locator, intersected with the session hint.
- `rawBody: 'bytes'` hands the verifier and locators the exact request bytes as a `Buffer`.
- `formatResponse(outcome)` maps the route's typed outcomes to a provider-specific status, body and content type.

Verifiers also receive an optional `candidate` snapshot (`transactionId`, `paymentId`, `providerSessionId`, `amount`, `currencyCode`) and may throw `WebhookVerificationUnavailableError` for transient dependency outages.

Registrations that use none of these options keep their current request handling and byte-identical responses.

One behavior is hardened for every provider. The route now verifies every located candidate, up to 10. When more than one stored transaction verifies the same notification, it rejects the request with the existing `401` instead of accepting the first match. If a candidate cannot be checked (its credentials fail to resolve or its verifier reports `WebhookVerificationUnavailableError`) while another verifies, the route also fails closed, because ambiguity cannot be ruled out; the provider's retry settles it once every candidate can be checked. A locator that throws no longer escapes as an unhandled `500`: it is reported and answered with the legacy `401`.

**Action for provider authors:** none unless you want the new options. If your provider can legitimately store several transactions with the same provider session id under credentials that verify each other's signatures, return a more specific locator so a single transaction matches. A provider that locates transactions only by payment id must reject candidates whose `providerSessionId` or `amount` differ from the signed notification, because a retried checkout can leave several transactions for one payment.

<a id="currencies-one-base"></a>

### Currencies keep exactly one base currency through undo, redo and concurrent writes

- `PUT /api/currencies/currencies` with `isBase: false` on the current base currency now answers
  `400`. To change the base, promote another currency with `isBase: true`; the previous base is
  demoted in the same transaction.
- Undoing a create or update that made a currency the base restores the previous base while the
  undone currency is still the base; if another currency has become the base since, the base is left
  unchanged. When no previous base is still live (it was deleted since, there was none, or the
  action-log entry predates this release), the undo answers `409` and changes nothing while the
  undone currency is still the base. Undoing a create is also refused
  when that currency is the live base and the create did not replace a base that is still live (for
  example, a currency promoted after it was created).
- Undoing a currency create while active exchange rates reference it answers `409`. Delete or
  deactivate those rates first, as `DELETE` already required.
- Currency writes in one organization are serialized by a transaction-scoped advisory lock.
- `seedExampleCurrencies` (used by `seedDefaults` and `mercato currencies seed`) inserts USD as
  the base only when the organization has no live base, so re-seeding no longer adds a second base.

**Action for module authors:** none unless a client clears `isBase` to change the base. Existing
data is not repaired: list `GET /api/currencies/currencies?isBase=true` per organization. If it
returns zero rows, promote the intended base currency. If it returns two, promote any non-base
currency first (this demotes both), then promote the intended base. If the organization has no
non-base currency, create one with `isBase: true` instead (this also demotes both).

**Backward compatibility** (recorded here because `BACKWARD_COMPATIBILITY.md` is at its agent-context
byte budget):

- `PUT /api/currencies/currencies`: behaviour change on a previously-corrupting path. `{ isBase: false }`
  on the base answers `400` (`currencies.errors.baseCurrencyUnset`) instead of `200` with no base left,
  matching the rule `DELETE` already applied. Sending `isBase: false` for a non-base currency or
  `isBase: true` for the base is unchanged. Response shapes are unchanged.
- `currencies.currencies.create` / `update` undo: behaviour change. The `409` codes are
  `currencies.errors.undoWouldClearBase` and `currencies.errors.undoHasRates`. Undoing an update that
  did not change the base flag no longer rewrites `isBase`. For action-log entries written before the
  upgrade, undoing an old update that cleared the base flag restores it only when the organization has
  no base. Undoing a delete revives a row still flagged as base (legacy data only) as non-base when
  another base is live. Undos that kept one base still succeed, except a create undo while active
  exchange rates reference the currency.
- `create` / `update` redo: redo of a create restores the logged base flag and demotes the current
  base, recording it so the redo can be undone. Redo of an update replays `isBase` only when the
  original update made the currency the base.
- Command results: additive optional `base: { promoted, demotedBaseCurrencyIds }` when the command made
  the currency the base. HTTP response bodies are unchanged.
- The advisory lock is keyed by tenant and organization; writes in different organizations do not wait
  for each other. No contract change.
- Database schema, event IDs, ACL features, DI names and generated files are unchanged.

### Deactivating the base currency is deprecated (#9674)

`PUT /api/currencies/currencies` with `isActive: false` on an active base currency, or with
`isBase: true` and `isActive: false` on a currency that is currently active, still works but logs a
`[deprecated]` warning; a future minor release will reject it with `400`. Set another currency as
the base first, then deactivate the old one. On the edit-currency form, Active is locked on an
active base, and ticking Base Currency while Active is off is refused, including on a currency that
is already inactive. Existing inactive base currencies are not changed.

### The communication-channels OAuth callback reports its result in `?oauth=`, not `?flash=` (#6402)

`GET /api/communication_channels/oauth/[provider]/callback` used to redirect back to `returnUrl`
with `?flash=<connected|error>&code=…&provider=…&channelId=…`. `?flash=` is the global
`<FlashMessages>` message-text param, so the raw outcome rendered as a green `error`/`connected`
toast. The outcome now travels in `?oauth=<connected|error>`; `code`, `provider` and `channelId`
are unchanged.

**Action for module/app authors:** a custom `returnUrl` page that read `flash=connected|error`
must read `oauth` instead. The built-in **My communication channels** page is already updated.

### `CrudForm` now dispatches the event handlers of `crud-form:<entityId>:fields` widgets (#6142)

Field widgets (`InjectionFieldWidget`, a `fields` array plus optional `eventHandlers`) declared
`eventHandlers` that `CrudForm` never invoked. They now run alongside component widgets, in
priority order: `onBeforeSave` (validation and `requestHeaders`), `onSave`, `onAfterSave`,
`transformFormData`, `transformDisplayData` and the other lifecycle events, as SPEC-041g specifies.
Delete events do **not** fall back to a field widget's save handlers; declare
`onBeforeDelete` / `onDelete` / `onAfterDelete` explicitly if your field widget needs them.

Injected fields that target a group the host form does not declare are also placed differently.
When the injection-table entry maps the widget with `kind: 'group'`, they render as their own card
built from `groupLabel` / `groupDescription` / `column`. Otherwise they are appended to the last
group that renders plain fields, never to a `kind: 'customFields'` or `bare` group, which used to
drop them silently.

**Action for module authors:** if your field widget declared `eventHandlers` that were never
called, review them before upgrading: they now run on every save of the host form.

### New `wms.inventory_profile.deleted` event (#6142)

Deleting a WMS inventory profile emitted no event, so the cached `_wms` product enrichment kept
serving the deleted profile and the product form showed it as still managed. `wms.inventoryProfiles.delete`
now emits `wms.inventory_profile.deleted` with the same payload as `.created` / `.updated`. Undoing a
profile create, update or delete also emits the matching event, so the caches follow undo too.

**Action for module authors:** none. Subscribers bound to `wms.inventory_profile.*` now also receive
`deleted`; check that they handle it.

### Catalog product bulk-delete jobs require tenant, organization and user scope (#3826)

The `catalog-product-bulk-delete` worker used to run `catalog.products.delete` with `auth: null`, so
the command's tenant check was a no-op. `deleteCatalogProductsWithProgress`
(`@open-mercato/core/modules/catalog/lib/bulkDelete`) now runs the command as the enqueueing user,
bound to the job's tenant and organization, so a product from another tenant is rejected with 403.
The bulk delete is also recorded in the action log under that user.

**Action for module authors:** if you enqueue jobs on `CATALOG_PRODUCT_BULK_DELETE_QUEUE` or call
`deleteCatalogProductsWithProgress` yourself, always pass `scope.tenantId`, `scope.organizationId`
and `scope.userId`. A job missing any of them now fails before deleting anything instead of running
without a tenant check. `POST /api/catalog/bulk-delete` already sends all three, so no action is
needed if you only use the API.

### Customer portal password-reset and magic-link requests now send email (#5959)

`POST /api/customer_accounts/password/reset-request` and `POST /api/customer_accounts/magic-link/request`
used to mint a single-use token and emit `customer_accounts.password_reset.requested` /
`customer_accounts.magic_link.requested` without ever delivering it — no subscriber consumed those
events, and the raw token was discarded. Both routes now email the link directly through `sendEmail`
(the same path portal invitations use): password reset links to `/<orgSlug>/portal/reset-password`,
and magic links to a new `/<orgSlug>/portal/magic-link` page that redeems the token when the user
clicks "Sign in". Responses stay `200 { ok: true }` in every case, and the events are still emitted
with unchanged payloads.

**Action for operators:** configure an email sender (`NOTIFICATIONS_EMAIL_FROM`, `EMAIL_FROM` or
`ADMIN_EMAIL`) and transport if portal customers should receive these messages; without one the send
fails, is logged and reported (`customer_accounts.password_reset_email_failed` /
`customer_accounts.magic_link_email_failed`), and the request still answers `200`.

**Action for module authors:** none, unless your app wraps these two routes (an API interceptor or a
proxy endpoint) to mint and deliver its own link alongside the call — remove that delivery, or
customers will receive two emails per request.

### Password-reset and magic-link lookup, token minting and delivery moved to a queue worker (#8889)

`POST /api/customer_accounts/password/reset-request` and `POST /api/customer_accounts/magic-link/request`
used to look up the account, mint the token and await email delivery inline, all only when the email
matched an account — an unknown email returned immediately with no work done. That made the response
time account-dependent: a slow or blocked email transport leaked whether an email was registered. Both
routes now only validate the request and enqueue `{ email, tenantId, locale }` on a new queue
(`customer-accounts-password-reset-delivery` / `customer-accounts-magic-link-delivery`), then answer
`200 { ok: true }` immediately — identically whether the account exists or not. `locale` is resolved
from the request's cookie/Accept-Language, identically for a known and an unknown account, so the
worker renders the recovery email in the requester's language instead of always falling back to the
default locale once delivery moves outside the HTTP request. The lookup, token mint and `sendEmail`
call now run inside `workers/passwordResetDelivery.ts` / `workers/magicLinkDelivery.ts`; the raw token
is minted only inside the worker and never serialized into the queue payload.

**Action for operators:** these two queues process like any other `@open-mercato/queue` queue —
automatically under the local (dev) strategy, or via a running worker process under `QUEUE_STRATEGY=async`
(`yarn mercato customer_accounts worker customer-accounts-password-reset-delivery` and the magic-link
equivalent, or `worker --all`). If no worker processes these queues in production, password-reset and
magic-link emails are silently never sent even though the request still answers `200`.

**Action for module authors:** none, unless your app enqueues directly on these queue names — the
payload shape (`{ email: string; tenantId: string; locale: Locale }`) is new and additive; it does not
replace any existing contract.

### Standalone apps must keep `pdfjs-dist` out of the server bundle (#6398)

Production builds bundled `pdfjs-dist` into a Next server chunk, so pdfjs looked for its
`pdf.worker.mjs` in the chunks folder, where the build never emits it. PDF text extraction and PDF
OCR then returned nothing: uploaded PDFs kept `attachments.content = NULL`, and the OCR path logged
`Setting up fake worker failed: Cannot find module '…/chunks/pdf.worker.mjs'`. Development
(`yarn dev`) was not affected.

The monorepo app and the `create-mercato-app` template now list `'pdfjs-dist'` in
`serverExternalPackages`, so newly scaffolded apps are fixed.

**Action for standalone app authors:** apps scaffolded before this release keep their own
`next.config.ts`. Add the package to the existing list:

```ts
serverExternalPackages: [
  // ...existing entries
  'pdfjs-dist',
],
```

Rebuild with `yarn build`, then restart the server. pdfjs caches a failed worker setup for the
lifetime of the process.

### Redoing an `auth.users.create` no longer restores the account's password

Creating a user writes an audit entry, and that entry used to carry the credential twice: the
plaintext `password` from the command input (persisted verbatim in `action_logs.command_payload`
as the redo input) and the derived `password_hash` (persisted in the undo snapshot). Both are now
withheld — the redo input is stored without `password`, and the undo snapshot without
`passwordHash`.

The operation itself stays fully undoable and redoable, and redo still restores the original row
with its original id (#2506). What changes is that an account restored by **redo** comes back
**without a credential** and must go through a password reset before it can sign in again. Undo is
unaffected: it only deletes the row and never needed a secret.

**Action for operators:** after redoing a user-create, send the account a password reset. The
account is otherwise intact (same id, email, name, roles, organization, custom fields).

**Action for module authors:** none, unless your own command takes a secret in its input. In that
case set the new `redoInput` on the metadata your `buildLog` returns — a projection of the input
with the secret removed — instead of marking the whole entry `replayable: false`:

```ts
buildLog: async ({ input, result }) => {
  const { password: _secret, ...redoInput } = input
  return { redoInput, /* …the rest of the metadata… */ }
}
```

`replayable: false` suppresses the undo token as well, which removes the operator's ability to
revert a write that may carry no secret of its own. Reach for `redoInput` first; keep
`replayable: false` for the case where replaying genuinely cannot be made safe (an `auth.users.update`
that changes a password still uses it, because restoring the previous credential would require
storing it).

### Module API routes answer a thrown `CrudHttpError` with its own status instead of `500`

The `/api/[...slug]` dispatcher now maps a `CrudHttpError` that escapes a route handler onto that
error's own status and body. Previously only handlers that caught it themselves produced the right
answer; an uncaught one reached Next.js as an unhandled throw, and the caller saw
`500 Internal Server Error` — so a deliberate 403/404/409 was indistinguishable from a crash.

**Action for module authors:** none to make it work — a handler may now `throw forbidden()` /
`notFound()` / `conflict()` without wiring its own `isCrudHttpError` catch. Review any code that
treated a 500 from your route as the expected outcome of a guard; it now receives the real status.
Routes that already catch `CrudHttpError` are unchanged.

### Stripe webhook bodies over 1 MiB are rejected with `413` before they are read (#7222)

`POST /api/payment_gateways/webhook/stripe` used to buffer the whole request body before verifying
the signature, with no size limit. The Stripe webhook handler now registers a `maxBodyBytes` limit of
1 MiB (`DEFAULT_WEBHOOK_BODY_LIMIT_BYTES`), or `OM_WEBHOOK_MAX_BODY_BYTES` when that is set lower, so
a body over the limit, by its `Content-Length` or by the bytes actually streamed, is answered
with `413 {"error":"Webhook payload too large"}` before signature verification or the transaction
lookup runs.

**Action for operators:** none, unless your Stripe account sends webhook events larger than 1 MiB;
those are now refused with `413` and Stripe retries them.

### `resolveAttachmentOrganizationId` is deprecated in favour of `resolveAttachmentRequestScope`

`@open-mercato/core/modules/attachments/lib/requestScope` now exports
`resolveAttachmentRequestScope(container, auth, request)`, which returns
`{ denied, organizationId }` rather than a bare organization id. A principal whose organization
visibility resolves to the empty set is reported as `denied`, so each route answers with the status
its own contract documents (the file and image routes answer `404`, keeping a foreign-tenant id
indistinguishable from a missing one).

`resolveAttachmentOrganizationId` remains exported and now **throws** `forbidden()` for a denied
scope instead of returning `null` — returning `null` there would drop the organization predicate
entirely and read across the tenant. Migrate to `resolveAttachmentRequestScope` so the deny becomes
a response your route chooses.

### Business rule and rule set PUTs keep `enabled` / `priority` / `version` when they are omitted (#6940)

`PUT /api/business_rules/rules` used to reset an omitted `enabled` to `true`, `priority` to `100` and
`version` to `1`, and `PUT /api/business_rules/sets` reset an omitted `enabled` to `true`. The update
schemas (`updateBusinessRuleSchema`, `createLocalizedUpdateBusinessRuleSchema`, `updateRuleSetSchema`)
inherited the create-time defaults, so disabling a rule also reset its priority and renaming a
disabled rule set re-enabled it. Omitted fields are now left untouched; the create schemas keep their
defaults.

- A caller that relied on omission to reset these fields must send the values explicitly.
- Rules and rule sets already changed by a partial update are not repaired. Check `enabled` and
  `priority` on the business rules pages and set them again where needed.

### `directory.organizations.update` keeps `parentId` / `childIds` when they are omitted

`directory.organizations.update` (and so `PUT /api/directory/organizations` and
`PUT /api/directory/organization-branding`) used to read an omitted `parentId` as "no parent" and an
omitted `childIds` as "no children". Any partial update — including saving a sidebar logo — moved the
organization to the top level and detached all of its children. Both fields are now left untouched
when they are absent from the input, like every other field of the command.

- To detach an organization from its parent send `parentId: null`; to remove its children send
  `childIds: []`. Both worked before and still do.
- A caller that relied on omission to clear the hierarchy must send those explicit values.
- A request that sends `childIds` without `parentId` and lists the organization's current parent is
  rejected with `400 Child cannot equal parent`.

This does not repair trees that were already flattened. An affected `directory.organization` update
in the audit log either lists `parentId` among its changes although only branding or name fields were
edited, or — for a top-level organization that only lost its children — differs between the `before`
and `after` `childParents` of its undo snapshot (the detached children get no log entry of their own).
Re-assign the parent or the children on the organization edit page.

### `SUB_WORKFLOW` output ports are validated against the child context before `outputMapping` (#6714)

When a child workflow declares `definition.io.outputs`, a `SUB_WORKFLOW` step now validates and
coerces the child's context against **every** declared output port first, and only then applies
the parent step's `config.outputMapping` (`{ parentKey: childPath }`). Before, the mapped result
was checked against the child's port names, so a renamed mapping (`renamedValue ← childValue`)
failed with `Required port "childValue" is missing`. Both the inline completion and the resumed
parent (`resume_subworkflow_parent`) use the new order. Children that declare no `io.outputs` are
unaffected.

- **Tightened:** declared ports the parent does not map are now validated too. A required port
  missing from the child context, or a value that cannot be coerced to its declared type (for
  example `"n/a"` in a `number` port), now fails the parent step with `OUTPUT_VALIDATION` where
  the run previously completed.
- **Relaxed:** callers no longer need to map every required child output port just for
  validation to pass.

**Action for workflow authors:** make each child satisfy its declared output-port contract, or
remove or relax (`required: false`, a broader type) any port declaration that is not actually
part of the child's contract.

### Optional strict attachment storage configuration

Attachment factory resolution now supports `OM_ATTACHMENT_STORAGE_POLICY=strict` across web, worker, CLI and direct/late factory instances. The default `legacy` policy preserves local fallback. Before opting in, verify partitions select explicit drivers and register provider-owned synchronous validators with `registerStorageDriverValidator`; the S3 package registers its validator automatically when enabled. Strict invalid configuration produces redacted typed errors instead of selecting local storage. The `attachments` module's own routes map these errors to HTTP 503 and validate deletion before removing metadata; its quota recovery worker and CLI preserve typed failures. Missing requested partitions are rejected before substituting defaults.

Follow-up [#7941](https://github.com/open-mercato/open-mercato/issues/7941) extends these guarantees to warranty portal downloads/deletion/replacement and document attachment reads. Warranty deletion validates before metadata removal, preserves shared stored objects and deletes final-reference bytes after commit; replacement validates the old attachment before uploading new bytes. Enterprise staging retains the typed rejection, run/rerun endpoints expose the localized redacted 503, and run/workflow failure records retain the stable code and reason. Audit independent callers beyond these documented paths before enabling strict mode. Legacy defaults and provider validation remain unchanged. Agent attachment staging now applies the existing owner policy using the run's authenticated subject; missing identity or a required owner-policy provider fails closed.

No migration or data rewrite is required. Set the policy consistently in every process; rollback is returning to `legacy` and restarting. Supported explicit-local storage, ambient S3 credentials and existing endpoint allowances remain available. See [the attachment API policy guide](apps/docs/docs/api/attachments.mdx#storage-configuration-policy) and [design PR #6819](https://github.com/open-mercato/open-mercato/pull/6819).

### Catalog validates its required modules during generation (#6517)

Standalone apps enabling `catalog` must also enable `attachments`, `currencies`,
`dictionaries`, `entities` and the latter's `query_index` dependency in `src/modules.ts`.
Run `yarn generate` after updating the selection, then use the normal initialization
and migration workflow. Incomplete selections now fail generation instead of failing
later during Catalog setup or CRUD. Default module sets already include these modules.

`sales` remains optional. Catalog's commerce demo dataset is skipped when Sales is
disabled; Catalog defaults and ordinary product CRUD remain available. Enable Sales
when that demo dataset is desired. See the [dependency specification](.ai/specs/2026-10-01-catalog-runtime-module-dependencies.md).

### Catalog product search now requires the `unaccent` and `pg_trgm` PostgreSQL extensions

Accent-insensitive product search (`GET /api/catalog/products?search=hustawka` now finds `huśtawka`)
is implemented in the database: a migration installs the `unaccent` and `pg_trgm` extensions, creates
an `IMMUTABLE` `om_immutable_unaccent(text)` wrapper in `public`, and builds a GIN trigram index on
`catalog_products`.

**Action for operators: make sure the migrating role can enable both extensions.** Enabling an
extension requires `CREATE` on the database, and some managed PostgreSQL providers additionally
require the extension to be allowlisted. The migration skips the create when an extension is already
installed, and otherwise fails with a message naming the extension and the statement to run, rather
than a bare `permission denied to create extension`. To pre-empt it:

```sql
CREATE EXTENSION IF NOT EXISTS "unaccent" SCHEMA public;
CREATE EXTENSION IF NOT EXISTS "pg_trgm" SCHEMA public;
```

The index is built with `CREATE INDEX CONCURRENTLY`, so product writes are not blocked during the
upgrade, but the build is not instantaneous on a large catalog. Deploy the migration **before** the
new application code: until `om_immutable_unaccent` exists, every product search fails with
`function om_immutable_unaccent(text) does not exist`.

**Action for module authors: none**, unless you query `catalog_products` with your own
accent-insensitive predicate — in that case build it from
`@open-mercato/shared/lib/db/accentInsensitiveSearch` so your expression matches the index verbatim.
A predicate that differs by so much as whitespace is still correct, but PostgreSQL will not use the
index for it.

`buildAccentInsensitivePatternSql()` is deprecated (#6465): `unaccent` folds fullwidth `％ ＿ ＼`
into the ASCII LIKE metacharacters, so a pattern escaped with `escapeLikePattern` before that call
regains live wildcards. Bind the **raw** search term to `buildAccentInsensitiveContainsPatternSql()`
instead — it unaccents first, then escapes, and adds the surrounding `%`. The deprecated helper is
unchanged and will be removed no earlier than 0.9.0.

### Shipping carrier webhooks now update shipments; status sync applies forward skips

Carrier webhooks were acknowledged (`202`) but never applied: `POST /api/shipping-carriers/webhook/[provider]`
queued the job inside an extra `{ name, payload }` envelope, so the `shipping-carriers-webhook` worker found no
provider key and returned without touching the shipment. The route now queues the job payload itself, and the
worker still accepts the old envelope, so jobs already waiting in a queue at upgrade time are applied too.
After upgrading, carrier webhooks start changing `carrier_shipments.unified_status` and emitting the shipment
lifecycle events.

Carriers report the current status, not every step, so `shipping_carriers` now applies a
carrier-reported status that skips intermediate steps: from `label_created` and `picked_up` the
shipment can move straight to `out_for_delivery`, `delivered`, `failed_delivery` or `returned`
(previously only `picked_up` / `in_transit` / `cancelled`, and such reports were silently dropped).
Backwards moves and moves out of `delivered` / `returned` / `cancelled` are still refused, and the
user cancel gate is unchanged. Webhook and tracking-refresh updates now decide and write under a
row lock, so concurrent carrier updates for one shipment cannot regress it. A user cancel
(`POST /api/shipping-carriers/cancel`) still writes `cancelled` without that lock after the carrier call
returns, so a `delivered` webhook committed while the cancel call is in flight can still be overwritten.

`shipping_carriers.shipment.status_changed`, `.delivered` and `.returned` emitted by the webhook
worker used to carry the raw carrier string of the **new** status in `previousStatus`. They now
carry the unified status the shipment had before the change (as the tracking-refresh path already
did), and gain an additive `carrierStatus` field with the raw carrier string.

Every `shipping_carriers.shipment.*` event is now emitted with the shipment's tenant and organization as
trusted event scope. Subscribers that act only on trusted scope — such as
`warranty_claims:return-shipment-tracking`, which receives an `awaiting_return` claim when its return
shipment is delivered — skipped these events before. Workflow and agent event triggers configured on
`shipping_carriers.shipment.*` events need the same scope, so they also start firing after the upgrade.

**Action for subscriber authors:** if a subscriber read the carrier's raw status from
`previousStatus` on webhook-originated events, read `carrierStatus` instead. Subscribers waiting
for `delivered` / `returned` may now receive them for shipments that never reported the
intermediate statuses.

### New `ecommerce` module (stores, storefront read API) is enabled in `apps/mercato`

`apps/mercato/src/modules.ts` now enables `{ id: 'ecommerce', from: '@open-mercato/core' }`. It
requires `catalog`, `sales`, `customer_accounts` and `customer_groups`; the `create-app` template keeps
it off.

- **Migrations.** `ecommerce` ships new tables (`ecommerce_stores` and its domain/channel binding
  tables). `customer_groups` adds a nullable `customer_group_terms.assortment_scope` (jsonb) column;
  `NULL` keeps today's behavior (no assortment restriction).
- **Non-transactional index build.** `query_index`'s `Migration20261005201500_query_index` builds a GIN
  index (`entity_indexes_catalog_product_scope_keys_gin_idx`) on `entity_indexes` with
  `CREATE INDEX CONCURRENTLY`, outside a transaction. It does not block writes, but it can take a long
  time on a large `entity_indexes` table. If the build is interrupted, PostgreSQL leaves an `INVALID`
  index behind; re-running the migration drops it and builds it again.
- **Reindex products for restricted assortments.** The storefront filters a buyer group's
  `assortment_scope` against a new `scope_keys` key on each product's `entity_indexes` document. Products
  indexed before the upgrade have no `scope_keys` and fail closed, so a storefront serving a group with an
  assortment scope shows an empty catalogue until the products are reindexed. Groups without a scope are
  unaffected. Run `yarn mercato query_index reindex --entity catalog:catalog_product` (add
  `--tenant <tenantId>` to limit it to one tenant) after the migrations, before you set an assortment scope.
- **New ACL features** `ecommerce.stores.view`, `ecommerce.stores.manage`, `ecommerce.branding.manage`,
  `ecommerce.domains.manage` and `ecommerce.channels.manage`. New tenants get them from `setup.ts`;
  existing tenants get nothing until you run `yarn mercato auth sync-role-acls`.
- **Upgrade action `ecommerce.seed-draft-store`.** Existing organizations get one draft store, named
  after the organization, when an admin runs the action from the upgrade banner. It does nothing when the
  tenant already has a store. New tenants get it automatically.
- **Additive `customerIds` on `ResolveGroupsInput` / `ResolveTermsInput`**
  (`@open-mercato/core/modules/customer_groups/services/customerGroupsService`). When it is non-empty it
  takes precedence over `customerId` and resolves the groups of all listed buyer identities (for example a
  person and their company), earlier ids winning ties. Callers that pass
  only `customerId` see no change.

**Action for operators:** apply the migrations (allow time for the concurrent index build on large
installations), run `yarn mercato auth sync-role-acls`, reindex `catalog:catalog_product` if any
customer group will use an assortment scope, then run the "Create the default store" upgrade
action per organization if you want a starting store. **Action for module authors:** none.

### `FilterOp` gained `overlap` and `noverlap` members; `query_index` gained a doc-enrichment hook (storefront public API §3.3, §14a)

`FilterOp` (`@open-mercato/shared/lib/query/types`) is now
`'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'nin' | 'like' | 'ilike' | 'exists' | 'overlap' | 'noverlap'`,
and `WhereOps` accepts the matching `$overlap` and `$noverlap`. `overlap` means "has any of" over a multi-valued
field: on an index-document string array it compiles to jsonb `(doc -> '<key>') ?| $n::text[]`, on a
`cf:*` key to "any stored value is in the set", and on an array-typed base column to `&&`. Values are
always bound as parameters. **An empty value list matches nothing** (it compiles to `false`, never to
a dropped predicate).

A second member, `noverlap` (`$noverlap`), is its negation — "has none of": on an index-document
string array it compiles to `(jsonb_typeof(<expr>) = 'array' and not (<expr> ?| $n::text[]))`, so a
missing, JSON-`null` or scalar key never matches; on an array-typed base column to `not (<col> && $n)`.
An empty value list excludes nothing. It is not supported on `cf:*` keys (values are stored one row
per value) and compiles to `false` there, so it can never widen a query.

**Action for module authors:** only if your code has an exhaustive `switch (op)` over `FilterOp` that
ends in a `never` check (or a `Record<FilterOp, …>` lookup) — add `'overlap'` and `'noverlap'` cases,
otherwise TypeScript reports the new members as unhandled. Code that passes filters to the query
engine needs no change.

`query_index` also exposes an optional, programmatic extension point —
`registerIndexDocEnricher({ id, entityType, keys, enrich })` from
`@open-mercato/core/modules/query_index/lib/doc-enrichers` — that lets the module owning an entity add
computed keys to its `entity_indexes.doc` once per indexing batch. It is registered from a module's
`di.ts`; there is no new auto-discovered file. Entities without an enricher index exactly as before.
An enricher that throws writes its declared keys as `null`; consumers MUST read `null` (or a missing
key) as "not indexed". Enriched keys are kept out of `search_text` and `search_tokens`.

### Search strategies can receive an index-document filter (`SearchOptions.indexDocFilter`) (storefront public API §8.2, D19)

`SearchOptions` (`@open-mercato/shared/modules/search`) gained an optional `indexDocFilter` — a
predicate over the record's `entity_indexes` row in disjunctive normal form
(`{ anyOf: SearchIndexDocCondition[][] }`, conditions `exists` / `eq` / `overlap` / `noverlap` over
`doc` keys and `recordIdNotIn`). A strategy that supports it ANDs it into the query that ranks, so a
restrictive filter cannot starve the result set the way post-filtering a top-k retrieval does.
One exception: when the `pgvector` planner uses its `ivfflat` index (default `probes = 1`), the
predicate is still applied to the candidates of the probed list only, so a very restrictive filter can
return fewer hits than exist — raise `ivfflat.probes` for heavily restricted buyers if that matters.
`SearchStrategy` gained an optional `supportsIndexDocFilter` flag, and `VectorDriver` the same flag plus
`VectorDriverQuery.filter.indexDocFilter`. The built-in `tokens` strategy and the `pgvector` driver
support it; `fulltext` (Meilisearch), `chromadb` and `qdrant` do not. `SearchService.search` skips any
strategy without the flag for a filtered search, and the vector and fulltext strategies return no
results for one, so the filter fails closed rather than being ignored.

**Action for module authors:** none for callers — searches without the option behave exactly as before.
A custom `SearchStrategy` or `VectorDriver` keeps working unchanged and is simply not used for filtered
searches; to take part in them, apply the filter inside its ranking query (`buildIndexDocFilterExists` for Kysely
and `compileIndexDocFilterExists` for raw SQL, both from `@open-mercato/search/strategies`) and set `supportsIndexDocFilter: true`.

### Catalog records an append-only price history for the EU Omnibus reference price

The `catalog` module ships a new `catalog_price_history_entries` table (migration
`Migration20261005150824_catalog`). Every create, delete, undo and redo of a tracked price, and every
update that changes its amounts, scope or schedule, writes one row, and the Omnibus resolver reads it to present the "lowest price in the prior 30 days" (EU Price
Indication Directive, Art. 6a). Omnibus itself stays off until a tenant enables it.

- **The history is immutable.** The migration installs a `history_immutable` trigger (function
  `catalog_price_history_prevent_modification()`) that rejects every `UPDATE` and `DELETE` on the
  table. Any tooling that removes tenant or organization data with `DELETE` — a tenant purge, a
  data-retention job, a test-database reset — fails on this table. Plan such purges as a table-owner
  maintenance step (`ALTER TABLE catalog_price_history_entries DISABLE TRIGGER history_immutable`,
  delete, re-enable); in disposable environments `TRUNCATE` still works because row triggers do not
  fire on it.
- **Production hardening (recommended):** grant the application role `INSERT`/`SELECT` only:
  `REVOKE UPDATE, DELETE ON catalog_price_history_entries FROM <app_db_role>;`. The trigger is the
  active guard until you do.
- **Backfill before enabling.** Run `mercato catalog omnibus:backfill --tenant <tenantId>` (`--dry-run`
  first) before turning Omnibus on. It writes one baseline row per price that has no history yet and
  records the backfill coverage that the configuration endpoint requires before it accepts
  `enabled: true`. Re-run it after raising `lookbackDays`.
- **Which channels a tenant-wide run covers.** Without `--channel-id`, the backfill covers channel-less
  prices plus the EU channels **already saved** in the Omnibus configuration. Enabling Omnibus and
  mapping a new channel in one save is refused until that channel is backfilled. Either save the
  channel mapping with Omnibus still off, run the backfill, then enable it; or run
  `--channel-id <channelId>` for each channel listed in the "Backfill required" alert, then save again.
- **Coverage is tenant-wide.** `--org <organizationId>` narrows which prices are backfilled, but such a
  run does **not** record coverage — only a run without `--org` does, so recorded coverage always means
  every organization of the tenant has its baselines.
- **Only public prices are tracked.** Prices scoped to a customer, customer group, user or user group,
  and quantity-tier prices (`minQuantity > 1`), are never recorded and never feed the public
  reference; the backfill reports them as `skippedUntracked`.

**Action for operators:** apply the migration, run the backfill, then enable Omnibus per tenant; add
the `REVOKE` to your production deploy runbook and review any purge tooling that deletes from
catalog tables.

### Translation entries accept field keys up to 400 characters

`PUT /api/translations/:entityType/:entityId` (`translationBodySchema` in
`@open-mercato/core/modules/translations/data/validators`) now accepts field keys of up to 400
characters, up from 100, so catalog option-schema labels can be translated under dotted keys such as
`options.<optionCode>.choices.<choiceCode>.label`. Payloads that were valid before stay valid.

**Action for module authors:** none, unless you mirror this limit in your own validation — raise it to
400 to accept the same keys.

### OpenAI-compatible presets call Chat Completions by default (#4638)

`createOpenAICompatibleProvider(preset)`
(`@open-mercato/ai-assistant/modules/ai_assistant/lib/llm-adapters/openai`) used to build every
model with `openai(modelId)`, which `@ai-sdk/openai` v4 routes to the Responses API
(`POST {baseURL}/responses`). OpenAI-compatible backends (DeepInfra, Groq, Together, Fireworks,
OpenRouter, LiteLLM, Ollama, LM Studio, …) only implement Chat Completions, so every call answered
`404 Not Found`.

`OpenAICompatiblePreset` gained an optional `apiMode?: 'chat' | 'responses'` (type
`OpenAICompatibleApiMode`). A preset that omits it now calls `POST {baseURL}/chat/completions`.
The built-in `openai` preset sets `apiMode: 'responses'`, so native OpenAI keeps the Responses API
and its provider-executed tools such as `web_search`.

**Action for app authors:** a custom preset registered with `createOpenAICompatibleProvider` now
uses Chat Completions. If its backend implements the Responses API and you rely on it, add
`apiMode: 'responses'` to the preset.

### Customers calendar event-type extension contract (#6684)

Customers now exposes the scoped `GET /api/customers/activity-types` catalog and the additive `calendar:customers.event-types` headless widget spot. Modules can use widget `eventTypeOverrides` and `eventTypePatches` payloads to replace, patch, or hide event types, and use the Customers-owned `calendarEventTypeRegistry` service for process-local contributions. React panels use the new `section:customers.calendar-event-editor.type-panel` UMES handle. The six existing keys and persisted `interactionType` values remain unchanged; the existing `KIND_CONFIG`, `EDITOR_KINDS`, `EditorKindConfig`, and `editorKindOfInteractionType()` exports remain available.

**Action for module authors:** declare new types in an ordinary `widgets/injection/<name>/widget.ts` mapped through `widgets/injection-table.ts`, then run `yarn generate`. No calendar-specific convention file or generated registry is supported. A custom panel must receive the versioned capability-only props and leave submission with the host `CrudForm`. A type-specific widget must check its own selected type and keep an authoritative server rule for direct API writes. Shared form components, widget metadata, and the override dispatcher have no calendar-specific contracts. Calendar-picker writes opt into scoped selectability and applicable-field enforcement with `enforceSelectableType: true`; ordinary existing `POST`/`PUT /api/customers/interactions` callers retain their previous acceptance of hidden/arbitrary keys and same-type fields, including explicit `null` clears of fields the type hides and custom-field values outside its fieldsets. Type-change confirmation is part of the same opt-in: a caller that sends `enforceSelectableType: true` and would clear values must handle the typed `calendar_type_change_confirmation_required` 409 and retry with `confirmDiscardInapplicableValues: true` after user confirmation, while a caller without the flag keeps the pre-catalog behavior exactly — the switch succeeds, only the fields it sent are written, and nothing stored is cleared, even when the new type cannot display it (a Meeting switched to a Note keeps its duration, location and participants, as it did before this release). Stored values are cleared only when a request sends `confirmDiscardInapplicableValues: true`. Judging a type change on the merged stored row would otherwise reject switches legacy clients (the schedule dialog, the deal composer, the kanban quick actions) have always been able to make, because they send partial payloads. One narrowing applies to every caller regardless of the flag: on a same-type edit of a type that has no resources field, a `linkedEntities` payload cannot remove stored `resource` links — they are retained so a partial payload never releases a booking it did not mean to. Existing interactions retain their exact stored keys and can use the historical fallback when a contributor is disabled.

`GET /api/customers/dictionaries/activity-types` is now scoped to the selected organization plus its ancestors, matching the effective catalog. It no longer returns entries from readable sibling organizations; callers that intentionally inspect another organization must select that organization explicitly.

The optional `example` module demonstrates a fixed-behavior `visit` type. Its Meeting label patch requires `OM_EXAMPLE_CALENDAR_DEMO_OVERRIDES=true`; Example preserves every built-in type with either flag value. Missing Staff, Resources, or Planner modules show a warning and skip only the absent integration checks. Visit names each unavailable subject and distinguishes working-hour failures from scoped overlapping bookings of any Customers event type, including recurrence; editing excludes the current interaction. An empty custom-fieldset configuration preserves existing interaction custom-field writes. See the [calendar event-type guide](apps/docs/docs/framework/modules/calendar-event-types.mdx) and the [source specification PR](https://github.com/open-mercato/open-mercato/pull/6687).

### Planner availability replace endpoints honour the declared `timezone`; unresolvable zones are deprecated (#5868)

`POST /api/planner/availability-weekly` and `POST /api/planner/availability-date-specific` used
to build every `DTSTART` with the host process's local clock and ignore the required
`timezone` field (#5862). They now anchor each wall-clock time in the declared IANA zone, so
for a non-UTC zone the stored instant moves by that zone's offset. Rows written before the
upgrade are not re-anchored; they stay offset from newly written rows until they are replaced.
On DST days a wall time the zone skips moves forward by the gap, a repeated one takes its
earlier occurrence, and a full-day block spans local midnight to the next local midnight (23
or 25 hours instead of a fixed 24).

A recurring window now keeps its local end time on DST days. The weekly save anchors each
window on a week whose exact length matches the requested local length (the previous week
when the upcoming one spans a transition), so `DURATION` is always the local length. The
zone-aware expander (`getMergedAvailabilityWindows` with `respectTimezone`) now ends each
occurrence at its local end time instead of adding `DURATION` as an exact span. Existing
weekly and daily rows are therefore 1 hour shorter or longer on DST-transition days only:
Sunday 00:00–08:00 in `Europe/Warsaw` ends at 08:00 local on every Sunday, rather than at
09:00 on the spring-forward Sunday and at 07:00 on the fallback Sunday.

Saving the weekly schedule replaces every weekly row, so legacy weekly rows go away on the next
save. A date-specific save only replaces rows whose start falls on the saved date *in the
rule's own zone*, and a legacy row can fall on the neighbouring day there — a full-day block in a
negative-offset zone such as `America/New_York` (stored `T000000Z`, which is the previous day
locally), or a late window in a large positive-offset zone such as `Pacific/Auckland`. Re-saving
the intended date then leaves the legacy row in place on the adjacent date; clear it there.

Because `timezone` now decides the stored instant, a value the runtime cannot resolve (a typo
such as `Europe/Warszawa`, or `UTC+2`) is anchored to UTC and logged as a `[deprecated]`
warning. The request schemas (`plannerAvailabilityWeeklyReplaceSchema`,
`plannerAvailabilityDateSpecificReplaceSchema`) still accept it for now, so the request
contract is unchanged. A future minor release will reject it with `400`.

**Action for API callers:** send a valid IANA zone name (anything `Intl.DateTimeFormat`
accepts, e.g. `Europe/Warsaw`, `UTC`, `Etc/GMT+2`). Look for
`Unresolvable availability timezone` warnings in the `planner` logs to find callers that will
start failing.

### `reviveSnapshotSeed` throws on an unparsable snapshot date; `extractUndoPayload` can revive dates (#6336)

`reviveSnapshotSeed` (`@open-mercato/shared/lib/commands/redo`) now delegates to the new
`reviveSnapshotDates` helper and throws `[internal] Invalid <field> snapshot date` for a date
field holding an unparsable string, instead of seeding an `Invalid Date` that failed later on
flush. Valid ISO strings, `null` and `Date` values behave as before.

`extractUndoPayload(logEntry, options?)` gained an optional second argument. Undo snapshots
round-trip through `jsonb`, so `Date` fields come back as ISO strings; pass
`{ datePaths: ['before.<entity>.<field>'] }` (exact paths) or `{ dateFields: ['<field>'] }`
(key name at any depth) before assigning snapshot dates to entities. Without options the
payload is returned unchanged.

### Gmail adapter no longer reads OAuth client config from `credentials._client`

`GmailChannelAdapter.refreshCredentials` previously fell back to
`credentials._client` (with a one-time deprecation warning) when
`RefreshCredentialsInput.oauthClient` was absent. That legacy path is **removed**.

**Action:** any custom caller or test fixture that refreshed Gmail tokens without
`oauthClient` must pass `oauthClient: { clientId, clientSecret, scopes? }` —
the same shape the `communication_channels` hub already supplies from the
tenant-scoped `channel_gmail` integration credentials. A missing `oauthClient`
now throws; a smuggled `_client` key on the per-user credentials blob is ignored.

See #3828 and
[`BACKWARD_COMPATIBILITY.md`](BACKWARD_COMPATIBILITY.md) (`RefreshCredentialsInput`).

### `loadDictionary` now lets a host app's own locale file override a module-defined translation key (#5995)

`loadDictionary` (`@open-mercato/shared/lib/i18n/server`) used to merge the host app's dictionary
(`apps/<host>/src/i18n/<locale>.json`) first and then layer every registered module's dictionary
on top, so a module-defined key always won over the host's own value for the same key — with no
error or warning. A host that added, say, `"customers.columnGroups.crm"` to its own locale file
would see it silently overwritten by `packages/core/src/modules/customers/i18n/<locale>.json`.

The merge order is now reversed: module dictionaries are layered first (registration order,
unchanged relative precedence between modules), and the host app dictionary is applied last, so it
is always the final word. `apps/<host>/src/i18n/<locale>.json` is now the supported way to
override any translation key a module defines.

**Action for module/app authors:** if your app's locale file happens to define a key that
collides with a module-defined key, your app's value now wins where the module's used to. Audit
your own locale files for accidental collisions with module dictionaries if you rely on a
module's translation for a key your app also happens to define.

As part of this change, `apps/mercato/src/i18n/*.json` (and the mirrored `create-app` template)
had 90 stale, drifted duplicate keys removed — mostly `inbox_ops.*` copies left over from before
that module owned its own translations, plus a handful of `common.*`/`catalog.*` keys. Those
duplicates had already diverged from the module's current wording in at least one locale; leaving
them in place would have flipped several translated strings to outdated text the moment this
precedence change landed. If you maintain a fork with its own `apps/<host>/src/i18n/*.json`, audit
it the same way before upgrading: a key that duplicates a module key with a different value now
silently wins, for better or for worse.

### `CrudForm` now submits injected fields that reuse a host field id (PR #6709)

A `crud-form:<entityId>:fields` injected field whose `id` matches a field the host form already
declares replaces the host's input for that field (the injected entry wins the id lookup). Until
now `CrudForm` still stripped every injected field id from the host payload before schema
validation and `onSubmit`, so such an override silently dropped the edited value — the host
received the stale initial value (or nothing). `CrudForm` now strips only **injected-only** ids
(no host-declared counterpart); an injected field that reuses a host id is treated as the host
field: its value reaches schema validation and the host `onSubmit` payload, and a dot-path id
(e.g. `metadata.channel`) is collapsed into its nested shape like any declared dot-path field.
Injected-only fields are unchanged: still stripped from the host payload and still delivered to
widgets through `onBeforeSave`/`onSave`.

**Action for module authors:** none if your injected field ids are unique (the common case). If
a widget deliberately reuses a host field id, the host's `onSubmit` now receives that field's
value — make sure the value matches what the host schema expects. If a widget reused a host id
only by accident and persists the value itself in `onSave`, rename the injected field id so the
host does not also submit it.

### `ChannelAdapter.fetchHistory` receives `scope.organizationId: null` for a channel with no organization (#6331)

The `communication_channels` poll worker used to hand `adapter.fetchHistory` a scope in which a
channel's missing organization (`communication_channels.organization_id IS NULL` — tenant-wide
channels and channels created before organization scoping) was replaced by the tenant id. An
adapter that scoped its own storage or provider queries by `input.scope.organizationId` therefore
looked in a bucket that does not exist.

`FetchHistoryInput.scope` is now typed as the new exported `ChannelScope`
(`{ tenantId: string; organizationId: string | null }`), and the poll worker passes the channel's
own organization — `null` when it has none. The Gmail push path and the reaction adapter inputs
follow in the same release — see the next entry (#6634). `TenantScope` and the remaining adapter
inputs are unchanged, and the hub still resolves channel credentials under the key they are written
with (the tenant id for an organization-less channel).

**Action for adapter authors:** if your `fetchHistory` reads `input.scope.organizationId`, handle
`null` (a tenant-wide channel). TypeScript now flags code that passes it where a `string` is
required. If you previously worked around the substitution by resolving the channel's real
organization yourself, that workaround keeps working and can be dropped.

### `applyPushNotification`, `sendReaction` and `removeReaction` receive `scope.organizationId: null` for a channel with no organization (#6634)

Follow-up to #6331. The `communication_channels` Gmail push worker (`gmail-history-sync` →
`adapter.applyPushNotification`) and the outbound reaction worker (`reaction-processor` →
`adapter.sendReaction` / `adapter.removeReaction`) also replaced a channel's missing organization
with the tenant id in the scope they hand the adapter. For Gmail this reached `fetchHistory` too,
because `applyPushNotification` forwards its scope there.

`ApplyPushNotificationInput.scope`, `SendReactionInput.scope` and `RemoveReactionInput.scope` are
now typed as `ChannelScope` (`{ tenantId: string; organizationId: string | null }`), and both
workers pass the channel's own organization — `null` when it has none. Channel credentials are
still resolved under the key they are written with (the tenant id for an organization-less
channel), so existing credential rows keep working.

**Action for adapter authors:** if your `applyPushNotification`, `sendReaction` or
`removeReaction` reads `input.scope.organizationId`, handle `null` (a tenant-wide channel).
TypeScript now flags code that passes it where a `string` is required. The in-repo Gmail and
Discord adapters needed no change.

### `customers` now requires `progress` to be enabled (#6302)

`customers`'s deal bulk-update workers and lib (`lib/bulkDeals.ts`,
`workers/deals-bulk-update-owner.ts`, `workers/deals-bulk-update-stage.ts`) resolve
`progressService` from the DI container, which is registered only by the `progress` module. An
app that enabled `customers` without `progress` previously got no build-time warning: the bulk
deal-update API routes still returned a job id and a `200`, and the worker then failed on every
retry with `AwilixResolutionError: Could not resolve 'progressService'`, with no error surfaced
to the user and no `progress_jobs` row to inspect — the same silent-failure class as
`communication_channels` (#6094).

`customers`'s `ModuleInfo` now declares `requires: ['progress']`, so the existing
generator-enforced dependency check (already used by `sales`, `wms`, `push_notifications`,
`api_keys`, and `communication_channels`) now covers it too. If your `src/modules.ts` enables
`customers` without `progress`, `yarn generate` now fails fast instead of shipping the silent
worker failure:

```
Module dependency check failed:
- Module "customers" requires: progress
```

**Action for module authors:** add `{ id: 'progress', from: '@open-mercato/core' }` to
`src/modules.ts` before `customers`, then re-run `yarn generate`. `apps/mercato/src/modules.ts`
and the `create-app` template already enable `progress`, so this repo's own apps and freshly
scaffolded `classic`/`crm` apps are unaffected; the `wms` starter preset has been updated to add
`progress` alongside `customers` for the same reason.

### `ai_assistant` now ships its own encryption map (#6332)

`@open-mercato/ai-assistant` previously declared no `encryption.ts`, so AI chat messages
(`content`, `ui_parts`, `files_metadata`, `metadata`), conversation titles and pending-action
payloads (`normalized_input`, `field_diff`, `records`) were stored in plaintext even with tenant
data encryption enabled. The module now exports `defaultEncryptionMaps` for
`ai_assistant:ai_chat_message`, `ai_assistant:ai_chat_conversation` and
`ai_assistant:ai_pending_action`.

`getDefaultEncryptionMaps` rejects two modules declaring a map for the same entity id, and the
app bootstrap rethrows that error when encryption is enabled. An app that worked around the gap by
declaring these maps in one of its own modules' `encryption.ts` will now fail to start with
`Duplicate default encryption map for "ai_assistant:…"`.

**Action for app authors:** delete any app-side `defaultEncryptionMaps` entries for the three
`ai_assistant:*` entity ids. To keep a different field set, replace the shipped map through
`overrides.encryption.maps['ai_assistant:ai_chat_message']` (and the other two ids) on a
`src/modules.ts` entry instead of redeclaring it. Existing tenants pick the new maps up with
`yarn mercato entities seed-encryption --tenant <tenantId> [--organization <orgId>]`; rows written
before that stay plaintext (still readable) until rewritten, or until
`yarn mercato entities rotate-encryption-key --tenant <tenantId>` encrypts them.

### `encryptEntityPayload`/`encryptFields` can now throw `TenantDataEncryptionError` (`WRONG_KEY`) instead of silently corrupting data (#5951)

`TenantDataEncryptionService.encryptFields` treated a field as "already encrypted" whenever it
decrypted under the **current** tenant DEK — a deliberate anti-forgery check (#2720). Real
ciphertext sealed under a *different* key (a DEK mid-rotation, or the PBKDF2 fallback key the KMS
falls back to during a Vault outage) failed that check too, so it was encrypted a **second** time,
producing a nested envelope no read path can undo, plus a lookup hash computed over ciphertext
instead of plaintext. This is not limited to a deliberate rotation: the ORM subscriber
re-encrypts every mapped field on `beforeUpdate`, so a transient Vault blip plus an unrelated
column update was enough to trigger it.

The write now fails closed instead. A structurally well-formed envelope (12-byte IV, 16-byte tag,
non-empty ciphertext — `isEncryptedPayloadShape`, new additive export from
`@open-mercato/shared/lib/encryption/aes`) that does not decrypt under the current DEK now raises
`TenantDataEncryptionError` with code `WRONG_KEY` instead of returning a corrupted payload.

**Action for module authors:** any code that calls `encryptEntityPayload`/`encryptFields`
directly — not through `mercato entities rotate-encryption-key --old-key <key>` (which skips a
value neither key opens and reports it in the run summary) or `backfill-system-encryption` /
`rotate-encryption-key` run without `--old-key` (both skip such a value silently — the
overwhelmingly common cause is a value already encrypted under the current key, and neither CLI
has a signal to distinguish that from a value sealed under a key that is gone) — now needs to
handle this exception explicitly if it does not already propagate uncaught errors to a place that
surfaces them to an operator. See `apps/mercato/src/modules/example/commands/todos.ts` for the
reference pattern (the scaffolded app template calls `encryptEntityPayload` and lets the error
propagate). If you hit `WRONG_KEY` in production, see "Key mismatch fails the write" in
[`apps/docs/docs/architecture/data-encryption.mdx`](apps/docs/docs/architecture/data-encryption.mdx)
for how to resolve an affected row.

### The company create form publishes `crud-form:customers.company`, and bridges the entity-derived spot (#5875)

`packages/core/src/modules/customers/backend/customers/companies/create/page.tsx` rendered its
`CrudForm` without an `injectionSpotId`. `CrudForm` therefore fell back to deriving the injection
host from the first entry of `entityIds`, which on that page is `E.customers.customer_entity`, so
the create form published `crud-form:customers.customer_entity` (and its
`crud-form:customers.customer_entity:fields` child). The company **edit** surface passes the
module's declared host explicitly, so the two surfaces of the same logical form addressed
different spots and a widget registered against the declared company host reached editing but
never creation. The create page now passes `injectionSpotId={extensionPoints.hosts.companyForm.spotId}`,
so both surfaces publish `crud-form:customers.company` and its `:fields` child.

**This is an additive change — no action required for existing widgets.** Rather than remove
`crud-form:customers.customer_entity` (§6, FROZEN) as a live surface on this page, the page also
passes `legacyInjectionSpotId={crudFormExtensionSpotId('customers.customer_entity')}` — the same
`CrudForm` bridge prop #6017 introduced for the sales quick-create dialogs, which dual-publishes a
prior spot id's header, body, and field widgets alongside the primary one. Any widget still
targeting `crud-form:customers.customer_entity` or its `:fields` child keeps rendering here,
unchanged.

No other frozen surface is touched: `entityIds` still drives custom-field resolution and the
component-replacement handle, `CrudForm`'s fallback spot resolution is unchanged for every other
host, the context shape published at the surviving spots is unchanged, and no prop, API route,
event or database column changes.

**Deprecation window.** `legacyInjectionSpotId` on this page is intended to be removed after at
least one minor version, in step with the same bridge on the #6017 sales dialogs. Until then, no
action is required from module authors targeting either the legacy id or the declared host.

**Action for module authors — none required to keep current behavior.** Widgets already
registered against `crud-form:customers.company` need no change and now additionally render during
company creation — including the `customer_accounts` portal-users group, which finds no `recordId`
in create mode and renders its empty state. The bridge also keeps the shipped `example` module's
`example.injection.customer-priority-field` field widget rendering on this page exactly as before,
via the dual-published `:fields` child.

### The CLI dispatcher answers `--help`/`-h` for module commands (#5581)

Asking the `mercato` CLI what a command's flags are used to run the command. `mercato db generate --help` performed a full migration generation, `mercato db migrate --help` applied every pending migration, and in a checkout without `.env` any invocation — help included — silently materialized `.env` from `.env.example` against that file's placeholder `DATABASE_URL`. Help is now a no-op that prints usage: the dispatcher intercepts `--help`/`-h` before calling a command's `run()`, and the `.env` bootstrap is skipped for any help invocation.

For a first-party command this is invisible, and no command or flag was renamed or removed. The actionable change is for **out-of-tree modules**: a `ModuleCli` whose `run()` parses `-h` or `--help` itself — a `-h` host shorthand is the obvious case — no longer receives that flag, because the dispatcher answers it first. `-h` meaning help is the overwhelming CLI convention, so it is the new default, but a command that means something else by it needs to say so.

**Action for module authors:** if one of your CLI descriptors parses `-h`/`--help` in its own `run()`, set `handlesHelp: true` on that descriptor and the dispatcher will forward the flag through unchanged:

```typescript
import type { ModuleCli } from '@open-mercato/shared/modules/registry'

const cli: ModuleCli[] = [
  {
    command: 'sync',
    // The dispatcher forwards --help/-h to run() instead of intercepting it.
    handlesHelp: true,
    run: async (argv) => { /* parses -h itself */ },
  },
]
```

Setting `handlesHelp: true` moves the no-op guarantee onto your command: the dispatcher stops standing between the flag and your `run()`, so your handler must answer it before doing any work — including when it follows a subcommand (`mercato mymod cache purge --help`). Check the whole argument list, not just the first position, or a help request executes the very path it was asking about.

Every other descriptor needs no change. Two optional fields were added to `ModuleCli` (`packages/shared/src/modules/registry.ts`), so existing descriptors still typecheck untouched — an ADDITIVE-ONLY change under [`BACKWARD_COMPATIBILITY.md`](BACKWARD_COMPATIBILITY.md) § 13. The companion field `help?: string` is purely opt-in: set it to the usage text the dispatcher should print under `Usage: mercato <module> <command> [args]`, and omit it to get the generic usage line plus the module's command list.

### An explicit OTLP telemetry backend now fails startup when OpenTelemetry is not installed (#5799)

Only relevant if `TELEMETRY_BACKEND` is set to `otlp`, `signoz`, or `newrelic`. `initTelemetry()`
(`@open-mercato/telemetry`) used to catch a failed import of the optional `@opentelemetry/*`
packages, log one warning, and start the console provider instead, so the deployment reported
`Telemetry initialized` while exporting nothing to the configured endpoint. That fallback is gone:
`initTelemetry()` now rejects with an `OtlpDependencyUnavailableError` that names the selected
backend and the remediations below, with the original import failure kept as `cause`.
`registerTelemetryForNextjs()` (`@open-mercato/telemetry/nextjs`) was documented as never letting a
rejection escape Next's `register()`; it now rethrows this one error. Every other init failure still
degrades to "no telemetry" with a warning, and function signatures and import paths are unchanged.

**Who is affected:** deployments that select one of those three backends **and** run without the
optional dependencies installed (for example, an image or install that omits optional
dependencies). Telemetry-off (`TELEMETRY_BACKEND` unset, blank, `noop`, or unknown), `console`, and
registered custom providers behave exactly as before. Standard Open Mercato images install optional
dependencies and are unaffected.

**What stops working:** those hosts no longer start. The `mercato` CLI, workers, and the scheduler
print the message and exit with code 1. The Next.js web host depends on its `src/instrumentation.ts`:

- `apps/mercato` and newly scaffolded create-app projects wrap the call, write the one-line message
  to stderr, and exit with code 1;
- a standalone app scaffolded earlier still has a bare `await registerTelemetryForNextjs()` in
  `register()`, so the rejection escapes it and Next.js rethrows it as `An error occurred while
  loading instrumentation hook: …` while preparing the server. There is no longer a warning and
  console fallback.

**Action for operators:** choose one:

1. Rebuild or reinstall with optional dependencies included.
2. Set `TELEMETRY_BACKEND=console` if local diagnostic output is what you want.
3. Unset `TELEMETRY_BACKEND`, or set it to `noop`, to disable telemetry.

No stored data or credentials are affected.

**Action for standalone app authors:** after upgrading, re-run `yarn mercato telemetry init`. It
upgrades both previously generated bootstrap shapes (the `NEXT_RUNTIME === 'nodejs'`-only guard and
the `isTelemetryBackendEnabled()` guard) to the wrapped form below and is idempotent. If you
customized `register()` so the shape no longer matches, it leaves the file alone, reports `manual`,
and prints the canonical snippet for you to apply:

```ts
if (process.env.NEXT_RUNTIME === 'nodejs' && isTelemetryBackendEnabled()) {
  const { registerTelemetryForNextjs } = await import('@open-mercato/telemetry/nextjs')
  try {
    await registerTelemetryForNextjs()
  } catch (err) {
    const nodeProcess = process
    nodeProcess.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    nodeProcess.exit(1)
  }
}
```

**Docker Compose (additive):** `starters/docker/compose.fullapp.yml` (and its repo-root copy
`docker-compose.fullapp.yml`) and the create-app `docker-compose.fullapp.yml` now forward
`TELEMETRY_BACKEND`, `TELEMETRY_SAMPLING_RATIO`, `TELEMETRY_TRUST_INBOUND_TRACE`,
`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`, and
`OTEL_RESOURCE_ATTRIBUTES` into the `app` container. They also add an opt-in `telemetry` profile
that runs a diagnostic OpenTelemetry Collector. Before this change the `app` container never saw
these variables, so if your `.env` already sets `TELEMETRY_BACKEND` to an enabled backend,
telemetry now starts inside the container. Check that value before upgrading. See
[`apps/docs/docs/framework/runtime/telemetry.mdx`](apps/docs/docs/framework/runtime/telemetry.mdx).

### `yarn generate` now enforces a module's declared `requires` dependencies

A module's `metadata.requires: ['<other-module>']` used to be documentation only. The generator
collected it, but the collection step used a bare `require()` call — and `@open-mercato/cli` is
built as an ES module, where `require` is undefined. The resulting `ReferenceError` was swallowed
by a `catch {}`, so the dependency map stayed empty and `yarn generate` never refused any
combination, no matter what `requires` declared. An installation could enable `eudr` or
`sync_excel` (or `sales`, `wms`, `push_notifications`, `documents`, `sync_akeneo`, `tillio`, or any
other module with a `requires` list) without the modules they depend on, generate successfully,
and only find out at runtime — in `eudr`'s case, by losing the login screen.

`yarn generate` now actually enforces every existing `requires` declaration: it reads
`metadata.requires` through a real `import()` of the module's `index.ts` with a static,
AST-based fallback (no `require()` left to break under ESM), and still exits with "Module
dependency check failed" plus the missing module name when a requirement is not enabled.

**Action for standalone app authors:** if `src/modules.ts` enables a module from the table below
without the module(s) it requires, `yarn generate` now fails where it previously succeeded. Enable
the missing module(s), or remove the dependent module, before upgrading.

| Module | Requires |
|---|---|
| `api_keys`, `devices` | `auth` |
| `channel_resend`, `channel_ses` | `communication_channels`, `integrations` |
| `communication_channels`, `customers` | `progress` |
| `documents` | `auth`, `directory`, `attachments` |
| `entities` | `query_index` |
| `eudr` | `catalog` |
| `portal` | `customer_accounts` |
| `push_notifications` | `auth`, `devices`, `notifications`, `communication_channels`, `integrations` |
| `resources` | `planner` |
| `sales` | `catalog`, `customers`, `dictionaries` |
| `staff` | `planner`, `resources` |
| `sync_akeneo` | `integrations`, `data_sync`, `catalog`, `sales` |
| `sync_excel` | `customers`, `data_sync` |
| `tillio` | `integrations`, `phone_calls` |
| `wms` | `catalog`, `sales`, `feature_toggles` |

### The SSE event stream rejects API keys and closes connections after a bounded lifetime

`GET /api/events/stream` (the DOM Event Bridge) now accepts staff cookie and Bearer authentication
only. A request carrying `x-api-key`, `Authorization: ApiKey …`, or one that resolves to an API-key
principal is answered `401` before the stream opens.

Every open stream also re-resolves the caller's auth and organization scope from the original
request credentials on an interval, and closes fail-closed when the scope is rejected, validation
fails, or the user, tenant, selected organization, or roles change. Independently of that, each
stream is closed after a maximum age so the browser reconnects through fresh authorization. The
age is jittered by ±15% per connection so clients do not reconnect in synchronized waves.

| Variable | Default | Meaning |
|---|---|---|
| `OM_EVENTS_SSE_AUTH_REVALIDATION_INTERVAL_MS` | `30000` | How often an open stream re-checks auth and organization scope |
| `OM_EVENTS_SSE_CONNECTION_MAX_AGE_MS` | `300000` (5 min) | Base maximum lifetime of one stream before the server closes it (±15% jitter) |

Both take positive integer milliseconds. Values below `1000`, non-numeric values, and `Infinity`
fall back to the default; values above Node's timer maximum (`2147483647`) are capped there.

**Action for integrators:** a server-side consumer that subscribed to the stream with an API key
must switch to webhooks (or another server-to-server channel). Any non-browser client must expect
the server to close the stream periodically and reconnect; the shipped browser bridge already does.

**Action for operators:** expect one reconnect per open browser tab roughly every 4¼–5¾ minutes
with the default max age, and one canonical auth lookup per stream every revalidation interval.
Tune both variables if connection-level monitoring or database load requires it.

### An explicitly empty organization scope now denies access everywhere

When a principal's organization scope resolves to an explicitly empty set (`filterIds: []` or
`allowedIds: []` — e.g. a user whose organization visibility list was cleared, or whose only
organizations were deleted), every module now treats it as deny-all instead of widening it back to
the home organization. CRUD list routes return an empty page, and routes that need a single
organization (`resolveSingleOrganizationIdOrDeny`) answer `403`.

**Action for operators:** a user who suddenly sees empty lists or `403` responses after the upgrade
has no organization visibility; grant the intended organizations in the user's access settings.

**Action for module authors:** resolve an organization through `resolveSingleOrganizationIdOrDeny`
(or `isExplicitlyEmptyOrganizationScope` when the route must answer its own not-found), and let a
thrown `CrudHttpError` propagate — or map it with `isCrudHttpError` — instead of turning it into a
`500` in a generic `catch`.

### Progress APIs follow the selected organization

`/api/progress/*` now resolves scope through the same organization switcher as other modules. With
a specific organization selected, the progress bar and job lists show only that organization's
jobs; with **All organizations** selected, an unrestricted user sees every job in the tenant, and a
new job is stored against the caller's home organization. A user with finite access and no single
organization selected cannot create a tenant-wide job (`403`).

**Action:** none. Users who expected to see jobs from other organizations in the top bar should
switch to **All organizations**.

### API interceptors match the dispatcher's canonical route identity

Interceptor `targetRoute` matching now uses the route the `/api/[...slug]` dispatcher actually
matched (authored static segments plus matched params) instead of re-parsing the caller-controlled
URL, so case or percent-encoding aliases (`/api/EXAMPLE/todos`, `/api/%65xample/todos`) can no
longer bypass an interceptor.

- A path with a malformed percent escape fails route matching and is answered `404` before the
  handler runs.
- A request that carries a forged, unknown, or evicted `x-open-mercato-route-identity` header is
  answered `400` by interceptor-aware routes instead of falling back to URL-based matching.

**Action for integrators:** fix clients that send malformed percent-encoded paths, and never set
`x-open-mercato-route-identity` yourself — it is internal. Proxies that strip or rewrite unknown
headers are unaffected because the dispatcher sets it per request.

### Run the encryption-map uniqueness migration before serving writes

`Migration20261004120000_encryption_map_scope_uniqueness` (module `entities`) soft-deletes
duplicate live encryption maps per `(entity_id, tenant_id, organization_id)` and creates the unique
index `encryption_maps_entity_scope_live_unique`. Saving an encryption map now uses
`INSERT … ON CONFLICT` on that index, which PostgreSQL rejects when the index does not exist.

**Action for operators:** run `yarn db:migrate` (or your deployment's migration step) **before** the
new application version serves traffic. Until it has run, saving an encryption map in the admin UI
or through `upsertCanonicalEncryptionMap` fails. Rolling deploys that start new pods before
migrating must migrate first.

### Saved views keep their legacy filter record; `maybeMigrateLegacyFilterValues` is deprecated (#7046)

Every perspective read path (`GET /api/perspectives/<tableId>`, `loadPerspectivesState`, and the
save responses) used to run `maybeMigrateLegacyFilterValues`, which dropped `settings.filters`
unless it was a v2 advanced-filter tree (`v: 2` or a `root` key). Every `DataTable` page still on
the legacy `FilterBar` (`filterValues` / `onFiltersApply`) saves a flat `FilterValues` record, so
views saved from those pages came back without their filters. The read path now returns
`settings.filters` exactly as stored. No data migration is needed, because the records were
always persisted.

**Action for module authors:** none for code that reads perspectives through the API or the
service: flat records now come back where they were missing before, and `DataTable` already
applies each shape only on pages that handle it. If you imported `maybeMigrateLegacyFilterValues`
from `@open-mercato/core/modules/perspectives/services/perspectiveService`, it still behaves as
before but is `@deprecated` and will be removed in a future minor release. Use the stored settings
as-is, or keep `filters` only when it has `v === 2` or a `root` key if you really need the
tree-only view. See "`maybeMigrateLegacyFilterValues` — deprecated" in
[`.ai/specs/implemented/2026-05-10-crm-list-filter-redesign.md`](.ai/specs/implemented/2026-05-10-crm-list-filter-redesign.md).

### Timesheet undos respect the closed-report lock (#7507)

A time entry a closed report has locked (`locked_report_id` set) already refused forward
writes with `409 time_entry_locked`. Undoing an earlier `staff.timesheets.time_entries.create`,
`.start_timer` or `.update`, or an earlier `staff.timesheets.tags.assign_entry` /
`.unassign_entry`, through `POST /api/audit_logs/audit-logs/actions/undo` used to remove or
rewrite that entry, or change its tags, anyway. These undos now answer with the same
`409 { "code": "time_entry_locked", "error": "<localized message>", "lockedReportId": "…" }`
and change nothing; undoing a `.delete` runs the same check as a precaution. Unlock the report
first; the same undo then works again. No schema, route or permission changes. Undoing a tag
delete is not covered by this change.

## 0.7.0 → 0.8.0 (2026-09-18)

Companion skill: [`om-auto-upgrade-0.7.0-to-0.8.0`](.ai/skills/om-auto-upgrade-0.7.0-to-0.8.0/SKILL.md).

### The sales document quick-create dialogs publish the declared customers hosts (#6017)

The "Create person" and "Create company" quick dialogs on the sales document form
(`packages/core/src/modules/sales/components/documents/SalesDocumentForm.tsx`) rendered an embedded
`CrudForm` with `entityIds` and no `injectionSpotId`. `CrudForm` therefore derived the injection host
from the **first** entity id — `E.customers.customer_entity` on both dialogs — and published
`crud-form:customers.customer_entity` and its `:fields` child instead of the hosts the customers module
declares in its `extension-points.ts`. A widget registered against `crud-form:customers.person` or
`crud-form:customers.company` reached the person and company detail pages but never these two dialogs.
Both now pass `injectionSpotId={extensionPoints.hosts.personForm.spotId}` and
`…hosts.companyForm.spotId`, read from the customers module's own declaration so the surfaces cannot
drift apart again.

**This is an additive change — no action required for existing widgets.** Rather than remove
`crud-form:customers.customer_entity` (§6, FROZEN) as a live surface on these two dialogs, `CrudForm`
gained a new `legacyInjectionSpotId?: string` prop that dual-publishes a prior spot id's header, body, and
field widgets alongside the primary one. Both dialogs pass
`legacyInjectionSpotId={crudFormExtensionSpotId('customers.customer_entity')}` — the exact id `CrudForm`
used to auto-derive here — so any widget still targeting it keeps rendering in both quick-create dialogs,
unchanged. See the [bridge record](#customers-quick-create-injection-spot-bridge-2026-09-16) and
[`.ai/specs/2026-09-16-customers-quick-create-injection-spot-bridge.md`](.ai/specs/2026-09-16-customers-quick-create-injection-spot-bridge.md)
for the full contract analysis.

Nothing else about the dialogs changes: `entityIds` is untouched, so custom-field resolution and the
component-replacement handle behave exactly as before, and validation and save are unaffected. Widgets
already registered against `crud-form:customers.person` / `crud-form:customers.company` need no change and
now additionally render in the matching quick dialog — including the `customer_accounts` Account Status and
Company Users groups, which find no `recordId` in create mode and render their empty state.

**Deprecation window.** `legacyInjectionSpotId` on these two call sites is intended to be removed after at
least one minor version — track the removal against this entry and the spec above. Until then, no action is
required from module authors targeting either the legacy id or the declared hosts.

**Action for module authors — required if you target `crud-form:customers.person` / `…company` (or their
`:fields` children), or the legacy `crud-form:customers.customer_entity` (or its `:fields` child), today.**
Before this release, the only publishers of `crud-form:customers.person` / `…company` were the person and
company **detail** pages, so every widget registered there has only ever rendered with a saved record present
(`operation: 'update'`, a concrete `recordId`). These two sales quick-create dialogs are the first surfaces
to mount either host — or the bridged legacy id — in **create mode**: no `recordId`, `operation: 'create'`.
If your widget assumed a record always exists (e.g. it queries by `recordId` unconditionally), it now also
mounts in the dialogs and must tolerate `recordId` being `undefined` — render an empty/pending state instead
of querying, the way the in-repo `customer_accounts` Account Status and Company Users groups already do.

### `catalog`'s `PricingContext` gained an optional `currencyCode` filter (opt-in, strictly safer)

`PricingContext` (`@open-mercato/core/modules/catalog/lib/pricing`) gained two additive, optional
fields: `currencyCode` and `customerGroupIds` (a set-membership replacement for the still-supported
`customerGroupId`). Neither field is required, and omitting both leaves every existing caller's
behavior byte-for-byte unchanged — `resolveCatalogPrice`/`selectBestPrice` never filtered by
currency before, and still do not unless the caller opts in.

**The one real behavior change, and it is opt-in only:** before this release, a caller resolving a
price without a currency-aware context could silently match a `CatalogProductPrice` row in a
*different* currency than intended — there was no check. If your code starts passing
`currencyCode` in the `PricingContext`, a row that previously matched across currencies now
correctly resolves to "no price found" instead. This is the intended fix (it closes an
undocumented cross-currency bug), but it is a visible behavior change for whatever call site
opts in first.

**Action for module authors:** none required to keep current behavior. If you want currency-aware
resolution, pass `currencyCode` in your `PricingContext` and audit any `CatalogProductPrice` rows
that only differ by currency for the product/variant you resolve most often — those are the rows
whose resolution outcome can change.

### `SEND_EMAIL` activity forwards an optional `signal` to `emailService.send` (no action required)

The `SEND_EMAIL` activity handler now passes a `signal?: AbortSignal` field inside the object it sends to `emailService.send()`. Implementations that ignore unknown fields are unaffected. Implementations that wish to cancel an in-flight send on activity timeout may read the field:

```ts
// your email service adapter — honoring signal is optional
async send(input: { to: string; subject: string; signal?: AbortSignal; … }) {
  const result = await someMailClient.deliver(input, { signal: input.signal })
  return result
}
```

If your adapter serializes the payload for a message queue, strip `signal` before enqueuing to avoid a non-serializable field in the job data.

### `EXECUTE_FUNCTION` passes an optional `AbortSignal` as its third argument (no action required)

Registered workflow functions (`workflowFunction:<name>` in DI) now receive `(args, context, signal?: AbortSignal)` instead of `(args, context)`. Existing two-argument functions are unaffected — the third parameter is additive. Functions that want to cancel cooperative work on activity timeout can read it:

```ts
container.register('workflowFunction:myFn', asValue(
  async (args, _ctx, signal?: AbortSignal) => {
    return await someSlowOperation(args, { signal })
  }
))
```

### `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS` opt-in now ANDs per word (#5803, tracked by #5383)

`OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS`, introduced as an opt-in carve-out in #4622, still
**defaults to `false`** — #5383 tracks making `search_tokens` tokenization semantically equivalent
to ILIKE before this can default on with confidence, and that plan is unchanged. **No action is
required for a default installation.**

For a deployment that already sets it to `true`, or opts in now: a multi-word term is applied as
**one containment predicate per word, ANDed**, instead of one verbatim literal —
`?search=Warehouse 12` now becomes `name ILIKE '%Warehouse%' AND name ILIKE '%12%'` rather than
`name ILIKE '%Warehouse 12%'`. That is deliberate: the token subquery this switch replaces matched a
value carrying every token in any order with anything between them, so a single literal predicate
would stop matching `Warehouse A 12`. Per-word ANDing preserves that word-order independence —
`smith john` still matches a `John Smith` value — while applying the declared predicate on a
plaintext column exactly, closing the #5803 defect for anyone who opts in: `?search=2026-08` no
longer answers with a `2026-01` row, and `?search=08` filters instead of matching every row.
Columns the tenant encryption map reports as encrypted keep the token path either way, because
ILIKE against ciphertext cannot match.

**What to check if you already opt in.** One capability narrows: with `OM_SEARCH_ENABLE_PARTIALS`
on, the token index also matched prefixes, so `?search=warehou` could match `Warehouse` through
expanded tokens even where the fragment was not a contiguous substring of the stored value.
Containment matches only real substrings. Fuzzy, typo-tolerant search belongs on `SearchService`
(`/api/search`, `/api/search/global`), which is unaffected by this change.

A second capability widens: multi-word terms such as document numbers containing a space now also
match values holding the words non-contiguously or in another order — `?search=ZK 1/2026` also
matches `ZK 11/2026` and `1/2026 ZK`, where the previous single-literal ILIKE matched neither. This
is the same word-order independence the `Warehouse 12` example above relies on; it is a trade-off,
not a strict improvement, over the single-literal behavior this switch previously had.

Encrypted-column search is unchanged in both settings, and no schema, route, or response shape moved.

### `AssignableStaffMember.teamMemberId` is now `string | null` (staff-absent fallback)

When the optional `staff` module is absent, assignable-owner rosters resolve via
`GET /api/auth/users`. Auth user ids are **not** staff team-member ids — passing them to a staff
API would produce a wrong lookup.

**Type change:** `AssignableStaffMember.teamMemberId` is now `string | null` (`null` on the auth-users
fallback path). Downstream code that assumed a non-null team-member id must branch on `null` or use
`userId` for owner assignment (owner fields store auth user ids).

**Import path:** prefer `@open-mercato/core/modules/customers/lib/assignableStaff`. The
`components/detail/assignableStaff` re-export is deprecated and will be removed in 0.7.0.

**Existing tenants:** default CRM roles now include `auth.users.list` so owner pickers work without
the `staff` module. Run `yarn mercato auth sync-role-acls` (or your app's equivalent) so existing
admin/employee roles pick up the grant.

### WMS `wms.inventory.reserve` excludes staging/dock balances

`wms.inventory.reserve` (and sales-order reservation automation that feeds it) no longer treats
inventory sitting on `staging` or `dock` locations as reservable pick candidates. Those locations
hold inbound stock until putaway completes; reserving them blocked putaway and overstated Available
in sales/WMS widgets.

When only staging/dock quantity remains for a variant, reserve returns the same `409` body as a true
shortage: `{ error: 'insufficient_stock' }`. Callers that previously reserved straight off receive
staging must either wait for putaway into storage (or another reservable location type) or retype
stock into a reservable location before calling reserve.

**Action for module authors:** treat `insufficient_stock` after inbound receive as a possible
"not yet put away" signal when balances still sit on staging/dock; do not assume every on-hand qty
is reservable.

### WMS custom POST routes honor body `organizationId` when allowed

`executeWmsCustomPostRoute` (shared by WMS inventory/ASN/putaway custom write routes such as
`POST /api/wms/inventory/receive`, ASN receive/complete, putaway complete/assign/…) used to
**silently overwrite** request-body `organizationId` with the session-selected / auth org.
Multi-org callers that sent a different allowed org therefore mutated the selected org instead.

It now:
- passes through body `organizationId` when present and validates it with `ensureOrganizationScope`
  (allowed org ids / Pattern C) — disallowed orgs return `403`
- defaults to the session-selected / auth org only when the body omits `organizationId`
- still always takes `tenantId` from auth (never from the body)

**Action for module authors:** if a client relied on the old overwrite (sending org B while
expecting writes in selected org A), stop sending `organizationId` or send org A explicitly.
Barcode scan resolve/receive/putaway routes keep their session-only resolve policy and still
force session org onto the body before this helper runs.

### `Locale` is now derived from an augmentable `LocaleRegistry` (no action required)

`Locale` in `@open-mercato/shared/lib/i18n/config` used to be a closed union literal. It is now
derived from an interface:

```ts
export interface LocaleRegistry { en: true; pl: true; es: true; de: true; ko: true }
export type Locale = keyof LocaleRegistry & string
```

**Nothing changes for an application that does not opt in.** Unaugmented, `Locale` resolves to
exactly `'en' | 'pl' | 'es' | 'de' | 'ko'` — the same assignability, the same exhaustiveness. Your
existing `Record<Locale, T>` maps and `switch` statements keep compiling and keep failing when a
member is missing. `locales` and `defaultLocale` are unchanged in name, type, value and order, and
no new language is shipped. `detectLocale()` and `I18nProvider` each gained one **optional**
parameter, so existing call sites are unaffected.

**Action for module authors: none.** This entry exists because `Locale` is a published type and
its *shape* changed even though its meaning did not.

**To serve a language Open Mercato does not ship**, you no longer need to patch `node_modules`.
Three steps, all in your own app:

1. Widen the type from any file in your app's source tree:

   ```ts
   declare module '@open-mercato/shared/lib/i18n/config' {
     interface LocaleRegistry { cs: true }
   }
   ```

2. Register it at runtime, next to your `registerAppDictionaryLoader` call:

   ```ts
   import { registerLocales } from '@open-mercato/shared/lib/i18n/server'

   registerLocales(['cs'])
   ```

3. Add `src/i18n/cs.json` and a `case 'cs':` arm in your app dictionary loader. Any key you have
   not translated falls back to the default locale rather than rendering a raw key, so a partial
   dictionary is a valid starting point.

Note that the type layer is advisory: declaration merging applies when a package is *installed*,
not when it is *enabled*, so the runtime registry — not the type — is what actually decides which
locales are served.

One published type gained a required field: `I18nContextValue.supportedLocales`. `I18nContext`
itself is not exported, so nothing outside `@open-mercato/shared` can construct or inject that
value — the only way to notice is annotating an object literal with the type.

Full reasoning: `.ai/specs/2026-09-03-extensible-locale-set.md`.

### ⚠️ `translations.supported_locales` now also drives the UI language switcher (check before upgrading)

**This is the one change in 0.8.0 that can alter behaviour for an existing installation with no
code change on your side. Review your saved selection before you deploy.**

Settings → Module Configs → Translations (feature `translations.manage_locales`) writes a
tenant-scoped `translations.supported_locales` config value. Until now that value governed only
the **content-translation editor** — which languages you could enter product copy in. It now also
governs the **UI locale set**: which languages the admin language switcher offers, and which ones
`detectLocale()` will accept from a `locale` cookie or an `Accept-Language` header.

**Who is affected.** Any tenant that has ever saved a narrowed selection on that screen. If you
picked, say, `en` and `de` because those are the only two languages you translate content into,
then after upgrading:

- `pl`, `es` and `ko` disappear from the admin language switcher for that tenant, and
- an admin whose `locale` cookie holds one of those is served English instead on their next page
  load, with no explanation.

**What to do.** Before upgrading, open Settings → Module Configs → Translations for each tenant
and confirm the selection lists every language your **users** work in, not just the ones you
translate content into. A tenant that has never saved a selection is unaffected — no stored value
means "no opinion", and the full shipped set is served.

**Guard rails.** A configured code with no dictionary behind it can never reach the switcher (the
selection is intersected with what the app can actually serve), an empty intersection falls back
to the full set, and `defaultLocale` is always kept in the served set — so a narrowed tenant can
never end up rendering a language its own switcher does not offer.

**API contract.** `POST /api/auth/locale` and `GET /api/auth/locale` now validate against the
**request's** served set rather than the process-wide one, so a locale outside the caller's tenant
selection returns `400` instead of `200`/`302` with a cookie every later render discards. The
accepted set is therefore per-tenant, and the generated OpenAPI documents it as a reference to
`GET /api/translations/locales` rather than a static `enum` that would be wrong for most tenants.
A caller that only ever sends a locale it read from the switcher is unaffected.

### `entry.overrides` now actually applies in CLI, worker and scheduler processes (#5582)

`entry.overrides` declared in your app's `src/modules.ts` used to take effect only in the Next.js
runtime. Every process that boots through `bootstrapFromAppRoot()` instead — `yarn mercato …`
commands, the event/queue workers, and the scheduler — never dispatched them at all, so each
declaration was a silent no-op there. It is now dispatched in both paths.

**This flips runtime behavior for apps that already declare overrides, with no code change on your
side.** Overrides you wrote expecting them to apply everywhere will now finally do so; overrides you
wrote against the Next runtime only will start affecting your CLI and background processes too. The
domains that become newly effective in those processes are `encryption`, `acl`, `cli`, `workers`,
`events`, `setup`, `di`, and `ai`.

Concrete cases to re-check before upgrading:

- `overrides.encryption.maps` — `mercato entities seed-encryption` previously seeded the **base**
  module maps while reporting success, leaving override-added fields written as plaintext at rest.
  It now seeds your overridden maps. **Re-run it after upgrading** and re-encrypt any field that was
  silently skipped.
- `overrides.cli['<command>'] = null` — that command now genuinely disappears from the `mercato` CLI.
- `overrides.setup.seedDefaults: false` — `mercato setup` now genuinely stops seeding for that module.
- `overrides.workers` / `overrides.events` — worker and subscriber overrides now apply to the queue
  and event workers, not just to in-request handlers.

**Action:** review every `entry.overrides` entry in your `src/modules.ts` and confirm the CLI/worker
behavior it now produces is the behavior you intended.

A second, related change: a `src/modules.ts` that is **present but fails to compile or import** now
aborts the CLI/worker bootstrap with an explicit error instead of logging and continuing with an
empty override set. Continuing was what let `seed-encryption` print success while seeding base maps.
An app with **no** `src/modules.ts` at all is still skipped without error, as before.

### `yarn mercato auth sync-role-acls` now syncs **customer/portal** roles too (#5900)

`setup.defaultCustomerRoleFeatures` — the way a module declares which portal features its
pages need (`portal.time_reports.view`, and every other `portal.*` grant) — used to be merged
into `CustomerRoleAcl` rows only during `customer_accounts.seedDefaults`, i.e. at tenant
bootstrap. A module shipping a **new** portal page therefore never reached the `Buyer` and
`Viewer` roles a tenant was already using: the page was not merely forbidden, it was invisible
(the portal nav is RBAC-filtered), and someone had to grant the feature by hand for every
tenant.

`sync-role-acls` now runs the same idempotent, additive merge for customer roles after the
staff ones, and reports what it granted. Run it once per upgrade, as you already do for staff
features:

```bash
yarn mercato auth sync-role-acls
```

It only *adds* newly declared default grants to roles that already exist, never removes an
operator's customizations, and never creates roles or ACL rows. `--tenant <tenantId>` still
scopes it to one tenant. A deployment without the `customer_accounts` module is unaffected —
the portal half is skipped and staff roles sync exactly as before.

**Module authors:** declaring a portal feature in `setup.defaultCustomerRoleFeatures` is now
enough for existing tenants to pick it up on the documented upgrade command; note the new
grant in your own release notes so operators know to run it.

### Sales line `discount_amount` is now read as a line total, and the percentage wins (#3757)

`sales_order_lines.discount_amount` and `sales_quote_lines.discount_amount` have always been
*written* as the discount for the whole line, but the totals engine read them back as a
per-**unit** rate. Every recalculation therefore multiplied the discount by the line quantity
again, so on a discounted line with `quantity > 1` the stored discount grew on each pass —
`12.75 → 38.25 → 114.75 → 255` on the reported 3 × 85.00 line — until it equalled the line's
whole subtotal and the line's net collapsed to `0` while its gross stayed correct.

The column's meaning is now normative (a **line total**, net, quantity-inclusive) and the read
path was corrected to match. The full reasoning is in
`.ai/specs/2026-08-07-sales-line-discount-amount-contract.md`.

**Three behaviour changes affect callers of `/api/sales/orders`, `/api/sales/quotes`,
`/api/sales/order-lines` and `/api/sales/quote-lines`.** All three follow from the new
precedence rule: when `discount_percent` is set and non-zero it wins, and a stored
`discount_amount` of `0` counts as *absent* rather than as a suppressing value.

| you send | before | now |
|---|---|---|
| a percent **and** a different amount | the amount won | **the percent wins** — your amount is dropped |
| only `discountAmount`, onto a line whose stored `discount_percent` is non-zero | the amount won | **the inherited percent wins** — your amount is dropped, with nothing in your own request to warn you |
| `discountPercent: 12` together with `discountAmount: 0` | no discount was applied | **the 12% is applied** |

**The third row is the dangerous one, and it is different in kind from the other two.** It
*inverts* behaviour rather than dropping a value. `discountAmount: 0` used to be a working way
to suppress a percentage, and sending it is exactly the workaround an integration would have
built to defend itself against this very defect — quite possibly while already netting the
discount out of the unit price it sends. Such an integration will now discount **twice**, and
the resulting totals are larger, not smaller, so it fails in the direction nobody notices.
Audit for `discountAmount: 0` before upgrading.

For the first two rows the migration is mechanical: **send `discountPercent: 0` alongside your
explicit amount** and it will be honoured.

#### Keeping an explicit amount, and the new `discountAmountBasis`

A supplied `discountAmount` is still interpreted **per unit** by default, so no existing caller
has to change how it computes the value. An optional `discountAmountBasis: 'unit' | 'line'` was
added to the order and quote line request schemas; omitting it reproduces today's documented
meaning exactly. Send `'line'` when the amount you are posting is already the whole line's
discount:

```jsonc
// 60 units at 50.00 net, discounting 300.00 across the line
{ "quantity": 60, "unitPriceNet": 50.00, "discountAmount": 5.00 }                            // per unit — 300.00 total
{ "quantity": 60, "unitPriceNet": 50.00, "discountAmount": 300.00, "discountAmountBasis": "line" }
```

The field is additive and is never persisted or returned; it only describes how an input is
read. `sales_invoice_lines.discount_amount` is unaffected — invoice lines never pass through the
calculation engine, so no basis field was added to the invoice schema.

#### Existing data

Recalculation now *changes* totals on documents whose rows are currently wrong, and it does so
on the next write to each document rather than at deploy time. Two of the three affected row
shapes repair themselves, because they still carry the percentage the discount derives from:

- `discount_amount = 0` with `discount_percent > 0` (the discount was dropped) — **heals**.
- `discount_amount` inflated with `discount_percent > 0` — **heals**, the amount is re-derived.
- `discount_amount` inflated with **no** percentage — **does not heal.** Nothing in the row
  records how many times it was multiplied. An opt-in operator repair tool is tracked in #5641;
  until then, `discount_amount := max(unit_price_net × quantity − total_net_amount, 0)`
  recovers the correct value wherever the persisted `total_net_amount` is trustworthy.

Affected rows are self-detecting without instrumentation: a supplied `totalGrossAmount` is kept
verbatim while net is recomputed, so any line whose `total_net_amount × (1 + taxRate)` diverges
materially from `total_gross_amount` is a candidate, with undiscounted lines as the baseline.

### Search tokens fold `ł`, `ø`, `đ` and friends — affected records need a reindex (#5666)

The search tokenizer in `@open-mercato/shared/lib/search/tokenize` normalized text with NFKD followed by combining-mark stripping. That folds every diacritic composed of a base letter plus a mark (`ą`, `ó`, `ś`, `ż`, `ć`, `ü`, `é`), but a number of Latin letters are atomic codepoints with no decomposition at all — `ł`/`Ł`, `ø`/`Ø`, `đ`/`Đ`, `ð`/`Ð`, `þ`/`Þ`, `ħ`/`Ħ`, `ı`, `ĸ`, `ŋ`/`Ŋ`, `ŧ`/`Ŧ`, the `æ`/`œ` ligatures and `ß`. Those survived normalization and were then eaten by the token splitter, which treats any non-`[a-z0-9]` character as a separator. `Łukasz` indexed as `ukasz`, `Łódź` as `odz`, `Zażółć` was cut mid-word to `zazo`, and `Guðmundsdóttir` was split into `gu` and `mundsdottir`. Because the same function runs on both sides, an affected record was unreachable from the diacritic spelling *and* from the ASCII one. The tokenizer now applies an explicit fold for those letters, so `Łukasz` and `lukasz` produce the same token — and therefore the same hash — from either side. The fold runs *after* NFKD and mark stripping, which additionally covers the characters that decompose into one of those letters rather than being one — `ǿ` (U+01FF → `ø` + combining acute), `ǽ`, `ǣ` and `ℏ` among them.

The fold table covers every letter in Latin-1 Supplement and Latin Extended-A that NFKD leaves un-folded, and a range test pins that so a gap cannot silently reopen. Note that `Đ` (U+0110) and `Ð` (U+00D0) are distinct codepoints that render identically in uppercase; both now fold to `d`, so the same rendered name is findable whichever one your data happens to contain.

No exported signature changes: `tokenizeText`, `hashToken` and `TokenizationResult` are untouched, and the fold is internal to the private `normalizeText`. What changes is the **token value**, and by extension the `token_hash` written to `search_tokens`.

**Action for operators:** this is an index-format change for the affected records only. Rows already written for text containing one of those letters still hold the old truncated hashes, so those records stay unfindable until they are reindexed:

```bash
yarn mercato search reindex          # query_index projection + search_tokens
yarn mercato query_index rebuild-all # equivalent when driving query_index directly
```

Records whose indexed text contains none of these characters produce byte-identical hashes before and after, so a reindex is only required where the bug actually applied — but reindexing everything is harmless and is the simpler operational choice. Installations running Meilisearch may not have noticed the bug in global search (its own normalizer handles `ł` correctly), yet the backend users-list filter routes through the token path regardless, so the reindex still applies.

**Action for module authors:** none, unless you persisted `tokenizeText` output outside `search_tokens`. If you did, recompute it; comparing a stored pre-fix token against a freshly computed one will not match for affected text.

### `AlertDescription` renders a `<div>` instead of a `<p>` (#5487)

`AlertDescription` from `@open-mercato/ui/primitives/alert` rendered a `<p>`, which may only contain phrasing content. Every caller that nested a paragraph, a list, or any other block element inside it therefore produced invalid HTML: the browser's parser closed the paragraph early, the resulting DOM stopped matching what React rendered on the server, and hydration failed with `In HTML, <p> cannot be a descendant of <p>`. Eleven call sites across `ui`, `ai-assistant`, `core`, `enterprise`, and `scheduler` were nesting block children this way. The primitive now renders a `<div>` with the same `text-sm leading-5` classes, which removes the whole class of bug at once.

Nothing changes at runtime beyond the tag name — no prop was added, removed, or renamed, and `<p>` and `<div>` render identically under the design system's Tailwind preflight, so no visual regression accompanies the change. What changes is the **type**:

- `AlertDescriptionProps` widens from `React.HTMLAttributes<HTMLParagraphElement>` to `React.HTMLAttributes<HTMLDivElement>`.
- The forwarded ref type changes from `HTMLParagraphElement` to `HTMLDivElement`.

**Action for module authors:** if you hold a ref to `AlertDescription` as `useRef<HTMLParagraphElement>(null)`, or annotate one of its event handlers with `React.*Event<HTMLParagraphElement>`, change the element type to `HTMLDivElement`. Nothing else is affected: the component is used by composition in 97 files across this repository and not one of them passes a ref, so the practical migration surface is very small. There is no runtime bridge to stage because the element type is the entire changed surface — a mismatched annotation is a compile error in your own package, never a silent behavior change. Callers that previously worked around the restriction by rendering block `<span>`s inside the description (for example the record-locks settings page shipped in #5481) keep working unchanged and may be simplified back to real paragraphs at leisure.

### A saved DataTable view stores one entry per column, and a pre-existing view may hide one column once (#5117)

`PerspectiveSettings.columnVisibility` — what a saved `DataTable` view persists through `/api/perspectives/*` — used to be a **sparse** map: it carried only the columns the user had explicitly toggled. TanStack Table treats a missing key as *visible*, so a view saved before a column existed described nothing about that column, and a module's declared `meta.hidden` default (which the CRM lists derive from a custom field's `listVisible: false`) was skipped for anyone who had a saved view at all. `DataTable` now serializes an explicit boolean for every leaf column it can see, unioned with any decision the stored view holds for a column that has not registered yet.

The type is unchanged — the schema has always been `z.record(z.string(), z.boolean()).optional()` — so a dense map validates and round-trips through existing storage without migration, and nothing about the API surface moves. Two consequences are worth knowing about:

- **Stored payloads grow.** A view's `columnVisibility` goes from a handful of keys to one per column. It is a flat boolean map, so the increase is small in absolute terms, but a downstream consumer that assumed "the keys present are the columns the user hid" must now read the value rather than the key's presence. `true` still means visible and is still treated as equivalent to an absent key everywhere in the platform's own comparisons.
- **One column may hide once, on the first load after upgrading.** A view saved under the old sparse format that un-hid a column declaring `meta.hidden` carries no `true` for it — the old format simply could not express "shown on purpose", because the column chooser *deletes* an entry when a column is turned back on. That map is genuinely ambiguous, and the platform now resolves the ambiguity in favour of the module's declared default, so the column is hidden once. Re-showing it and saving the view records the explicit `true` and it sticks from then on.

**Action for module authors:** none for normal use. Only code that reads or writes `PerspectiveSettings.columnVisibility` directly — a module seeding a role perspective, or a migration that rewrites stored views — should switch from testing key presence to testing the boolean value, and may seed dense maps to avoid the one-time wrinkle above for its own views.

### Device API responses are camelCase; the snake_case keys are deprecated aliases (#5513)

`GET /api/devices`, `GET /api/devices/admin/devices` and `GET /api/devices/admin/devices/:id` returned the raw database column names (`device_id`, `user_id`, `last_seen_at`, …) while every other module returns camelCase. A client written against the platform convention read `undefined` for every field on this one module. All three routes now return camelCase keys as the canonical shape:

| Deprecated alias | Canonical key |
|------------------|---------------|
| `tenant_id` | `tenantId` (list routes only) |
| `organization_id` | `organizationId` (list routes only) |
| `user_id` | `userId` |
| `device_id` | `deviceId` |
| `client_app_version` | `clientAppVersion` |
| `os_version` | `osVersion` |
| `push_provider` | `pushProvider` |
| `push_token_updated_at` | `pushTokenUpdatedAt` |
| `last_seen_at` | `lastSeenAt` |
| `created_at` | `createdAt` |
| `updated_at` | `updatedAt` |

`id`, `platform` and `locale` are spelled the same either way and are unchanged. Nothing was removed: **every snake_case key is still returned**, holding the same value as its camelCase counterpart, and is marked deprecated in the OpenAPI document. The aliases are removed no earlier than the next minor release.

Request-side contracts are untouched — query parameters, the `sortField` values (`lastSeenAt`, `createdAt`, `updatedAt`, already camelCase), request bodies, and the `POST`/`PUT`/`DELETE` response shapes are unchanged, as are the database columns themselves. The one behavior difference for a caller already reading the snake_case keys is that timestamp columns now always serialize as ISO-8601 strings under both spellings. `push_token` remains absent from every response under either spelling.

**Action for API consumers:** switch to the camelCase keys. A client that keeps reading the snake_case ones works unchanged until the aliases are removed.
### The lost-deal status is spelled `lost`, not `loose`

`customer_deals.status` used `loose` as its canonical lost-deal spelling, a misspelling of `lost` that no other surface shared: `closure_outcome` stores `lost`, the AI tool `customers.update_deal_stage` writes `lost`, and every operator-facing label reads "Lost". `lost` is now the canonical status. Writers persist it, `canonicalDealStatus` normalizes `loose` to `lost` rather than the reverse, and the seeded `deal_status` and `pipeline_stage` dictionaries ship `{ value: 'lost', label: 'Lost' }`.

Nothing that was previously accepted is now rejected. `loose` remains a read alias in `LOST_DEAL_STATUS_LIST`, `expandDealStatusAliases`, `TERMINAL_PIPELINE_STAGE_LABELS` and the win/loss SQL, so a status filter, a KPI count and a closure-outcome derivation all behave identically whichever spelling a row carries. The deal `status` field was already a free-form `z.string().max(50)`, and the `closureOutcome` enum (`won` / `lost`) is unchanged.

`Migration20260824180000_deal_status_lost` rewrites stored `loose` values in `customer_deals.status` and `customer_deals.pipeline_stage`, renames the `loose` dictionary entry for the `deal_status` and `pipeline_stage` kinds, and replaces the seeded `Loose` stage label with `Lost`. It deletes nothing. A dictionary entry is left alone when the same scope already holds a `lost` entry, because `customer_dictionary_entries_unique` covers (organization, tenant, kind, normalized value), and a label is only corrected when it is still the seeded `Loose`, so a tenant that renamed the option keeps its own wording. Rows the migration deliberately skips keep classifying correctly through the read aliases.

**Deploy order matters in one direction only, and it is the rollback.** Running the new code before the migration is safe: every reader accepts both spellings, so an un-migrated instance keeps classifying its `loose` rows correctly. Rolling the *code* back to 0.7.0 after the migration has run is not. `lib/dealsSummaryQueries.ts` at 0.7.0 matches `status = 'loose'`, the rows now say `lost`, and the quarter win/loss KPI and the monthly trend series report **zero lost deals** on an instance whose data is perfectly fine. Nothing errors, so the only symptom is a blank number. `down()` is a documented no-op, so there is no automated way back either: if you must roll the code back, either reverse the status values by hand (`update customer_deals set status = 'loose' where status = 'lost'`, which is lossy for any deal that was already `lost` before the migration) or stay on 0.8.0.

**Action for module authors:** replace `DEAL_STATUS_LOSE` with `DEAL_STATUS_LOST`. The old constant is still exported and still equals `'loose'`, now marked `@deprecated` and scheduled for removal no earlier than 0.9.0. Code comparing a status literally against `'loose'` should call `isLostDealStatus`, which matches both spellings; code that consumes `canonicalDealStatus` output must expect `'lost'` where it previously saw `'loose'`. See `.ai/specs/2026-08-24-deal-status-lost-spelling.md`.

### Outbound system email now routes through the Communications Hub

Transactional email (password reset, invitations, MFA email OTP, notifications, quotes,
checkout, Messages) no longer talks to a provider SDK directly. It resolves a
`communication_channels` row plus that tenant's integration credentials, and the concrete
providers ship as pluggable packages (`@open-mercato/channel-resend`,
`@open-mercato/channel-ses`).

**No configuration change is required.** If your tenants predate this change and you configure
email the way `.env.example` documents — `RESEND_API_KEY` plus one of
`NOTIFICATIONS_EMAIL_FROM` / `EMAIL_FROM` / `ADMIN_EMAIL` — email keeps sending. A tenant with
no email channel of its own falls back to those instance-wide environment credentials, and
logs a warning each time it does so.

**But a standalone app MUST enable the provider module, or all outbound email stops.** The
provider is no longer compiled into `@open-mercato/shared`; the adapter is contributed by the
`channel_resend` / `channel_ses` module, and `src/modules.ts` is your app's file, so upgrading
the packages does not add it. An app scaffolded before 0.8.0 keeps sending nothing and throws
`No ChannelAdapter registered for providerKey 'resend'` on the first send — a password reset or
invitation — with no failure at boot to warn you. Add the dependency and the entry:

```jsonc
// package.json — match your other @open-mercato/* versions
"@open-mercato/channel-resend": "0.8.0",
// and "@open-mercato/channel-ses": "0.8.0" if you set SYSTEM_EMAIL_PROVIDER=ses
```

```ts
// src/modules.ts — the hub and its dependencies first, then the provider entries
{ id: 'progress', from: '@open-mercato/core' },
{ id: 'integrations', from: '@open-mercato/core' },
{ id: 'communication_channels', from: '@open-mercato/core' },
{ id: 'channel_resend', from: '@open-mercato/channel-resend' },
{ id: 'channel_ses', from: '@open-mercato/channel-ses' },
```

Enable the package matching `SYSTEM_EMAIL_PROVIDER` (default `resend`); the other is optional.
The monorepo app (`apps/mercato`) and newly scaffolded apps already carry both.

**The provider module alone is not enough — `communication_channels` MUST be enabled too
(#6278).** The provider package's `di.ts` only registers its channel adapter and its system-email
config resolver; the outbound email transport itself (`registerEmailTransport()`) is registered
by `communication_channels/di.ts` and nowhere else. An app that adds `channel_resend` /
`channel_ses` but not `communication_channels` typechecks, passes tests that mock `sendEmail`,
and then throws `EMAIL_TRANSPORT_NOT_CONFIGURED: enable an outbound email provider module` on the
first real send. `communication_channels` in turn needs `integrations` (the provider credentials)
and `progress` (its import-history worker, see "`communication_channels` now requires `progress`"
below). From 0.9.0 the provider modules declare `requires: ['communication_channels',
'integrations']`, so `yarn generate` fails fast instead (see "`yarn generate` now enforces a
module's declared `requires` dependencies" in the 0.8.0 → 0.9.0 section).

**`yarn generate` also expects `@open-mercato/web-research` to be installed.** The generated
`.mercato/generated/web-research-adapters.generated.ts` always contains
`import type { AdapterRegistryEntry } from '@open-mercato/web-research'`, even when no installed
package declares a web-research adapter and the registry is empty. An app that does not depend on
`@open-mercato/web-research` (directly or through `@open-mercato/enterprise`) fails its typecheck
with `TS2307: Cannot find module '@open-mercato/web-research'`. Add it to `package.json` at the
same version as your other `@open-mercato/*` packages:

```jsonc
"@open-mercato/web-research": "0.8.0",
```

From the release that ships #10129 the generator declares the `AdapterRegistryEntry` type inline,
so the generated registry no longer imports `@open-mercato/web-research`. After upgrading the CLI
and re-running `yarn generate`, the dependency above is only needed if the app actually uses
web research.

Only the **selected** provider's env preset seeds anything. Enabling both packages is therefore
safe: with `SYSTEM_EMAIL_PROVIDER` unset or `resend`, the SES preset stores no credentials, creates
no channel and leaves the SES integration disabled — which matters because `AWS_REGION` is not an
email variable (`.env.example` ships it for vector search, and every AWS runtime injects it), so an
ungated SES preset would advertise a connected channel nobody configured. Switching
`SYSTEM_EMAIL_PROVIDER` and re-running `yarn mercato seed:defaults --module channel_<provider>`
seeds the new provider.

Credential resolution for a tenant-scoped send runs in this order:

| Tenant state | Credentials used |
|---|---|
| Has credentials for the provider (seeded, or saved in the admin UI) | The tenant's own. The Hub channel row is created if missing. |
| Has a configured channel but no credentials | **None — the send fails.** Never falls back to env. |
| Has neither | Instance-wide env credentials, with a logged warning. |

The middle row is deliberate: a tenant that configured its own provider must never silently
send through the instance-wide account. Note also that a channel belonging to a *different
organization* is never borrowed — organization is a scoping boundary, so that case reaches
the environment fallback instead. `SYSTEM_EMAIL_CHANNEL_ID` narrows the lookup to one channel
without lifting that boundary: the pinned row must be the sending organization's own or the
tenant-wide (`organization_id IS NULL`) one, and a pin never falls back to the environment.

**Tenant-scoped delivery resolves credentials for a tenant and organization pair.** A send with a
`tenantId` and no `organizationId` probes the tenant-wide (`organization_id IS NULL`) channel. To
use a tenant provider for that mail, add a tenant-wide channel row alongside the per-organization
rows. For mail tied to a specific organization, pass its `organizationId` from the caller.

**Password resets and invitations for superadmins use the instance provider.** Configure the
provider selected by `SYSTEM_EMAIL_PROVIDER` (default `resend`), its deployment credentials, and
an instance sender address such as `EMAIL_FROM`. This delivery path bypasses tenant channel
settings, including `SYSTEM_EMAIL_CHANNEL_ID`. Previously issued links retain their original
expiry.

**An explicit `from` is always honoured.** When the caller passes `from` to `sendEmail`, that
address is used verbatim; only a send that left `from` to the instance default
(`NOTIFICATIONS_EMAIL_FROM` / `EMAIL_FROM` / `ADMIN_EMAIL`) is rewritten to the resolved channel's
sender. One consequence worth naming, because the rule above invites the opposite assumption:
notification email passes its own configured sender (`module_configs` →
`strategies.email.from`), so notifications keep sending from that address rather than from the
tenant channel's identity. Clear the notification strategy's `from` if you want notifications to
follow the tenant sender too.

**How far "the tenant's own credentials" goes depends on the provider.** For Resend the stored
credentials include the API key, so each tenant genuinely sends through its own Resend account.
For Amazon SES the stored credentials are the region, the sender identity and an optional
configuration set — the AWS identity itself comes from the instance's default AWS credential
chain (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` or the container's IAM role), so every SES
tenant sends through one AWS account and the fail-closed rule above protects the sender identity
rather than the account. Choose Resend when tenants must bring their own provider account.

**Recommended (not required):** move existing tenants onto the Hub so email is managed per
tenant and visible in the admin UI. The seed hook is idempotent and safe to re-run — it
iterates every organization of every tenant:

```bash
yarn mercato seed:defaults --module channel_resend
```

**For module authors:** `sendEmail(...)` from `@open-mercato/shared/lib/email/send` is
unchanged, and remains the supported entry point. Pass `tenantId` and `organizationId`
whenever you have them so the send resolves that tenant's provider rather than the
instance-wide one. Code that calls a provider SDK directly should migrate to `sendEmail`.

**One trap worth knowing:** the Resend env preset needs `RESEND_API_KEY` *and* a from-address.
With the key but no from-address it previously seeded nothing in silence; it now logs a
warning naming the missing variable.

### Interaction participants may omit `userId` — external calendar guests (#5115)

`interactionParticipantSchema` required `participants[].userId` to be a UUID, so an attendee with no person/customer/staff record — an external guest identified only by their email — could not be recorded at all. `userId` is now optional; a participant must still be identifiable, so one without a `userId` **must** carry a valid email address (`participants[].email`), and one with neither is still rejected with a `400`.

Nothing that was previously accepted is now rejected, and no field was removed from any response. What changes for consumers is that `participants[].userId` in the `GET /api/customers/interactions` response — and in the OpenAPI document generated from `interactionListItemSchema` — is now **optional rather than required**. Every participant that could exist before still carries its `userId`; the key is absent only on guest participants, a row shape that could not be stored until this release.

**Action for API consumers:** treat `participants[].userId` as optional. A generated client or hand-written type that declares it required keeps working until someone in that tenant actually invites an external guest, at which point a strict response validator will reject the payload and a `participant.userId` dereference will yield `undefined`. Identify a participant by `userId` when present and fall back to the normalized (trimmed, lower-cased) `email` otherwise — that is exactly the canonical actor key the platform's own calendar mapping, participant dedupe and conflict detection now use (`lib/calendar/participantIdentity.ts`). No database migration is required: `customer_interactions.participants` is a schemaless JSONB column with no foreign key or constraint.

### CRM deal status filters and closures now use one canonical vocabulary (#5107)

`customer_deals.status` is a lenient text column whose writers disagreed on spelling: UI closure flows persist `win` / `loose`, the AI tool `customers.update_deal_stage` persists `won` / `lost`, and the seeded dictionary also carries `closed`. Deal filtering previously matched whatever spelling the caller sent, so "won" results differed between the CRM list view, the Kanban board, and deals closed through different surfaces.

Three behavior changes ship together — additive on the wire, but visible to operators:

1. **Status filters are expanded through the canonical vocabulary** (`expandDealStatusAliases` in `@open-mercato/core/modules/customers/lib/dealStatus.ts`, shared by the deals list route, the Kanban lane queries, the map route, and the Kanban aggregate route). `win` / `won` both match won deals, `loose` / `lost` both match lost deals, values are matched case-insensitively (each result also keeps the caller's original token), and **the seeded `closed` option now matches the whole terminal set (`win`, `won`, `loose`, `lost`, `closed`) instead of the single literal `closed` status**, which no writer ever persisted. Any other value passes through trimmed, alongside its lower-case form, for exact matching.
2. **Closing a deal by status alone now records full closure state.** `customers.deals.update` derives `closureOutcome` from a terminal status spelling when the request carries no explicit outcome or stage (UI spellings `win`/`loose` and AI spellings `won`/`lost` behave identically) and relocates the deal to the pipeline's terminal Won/Lost stage when one exists. Conversely, updating an already-closed deal to a non-terminal status without an explicit `closureOutcome` now clears `closureOutcome`, `lossReasonId`, and `lossNotes`.
3. **The AI mutation-approval card projects these derived writes** (terminal stage, closure outcome, cleared loss columns), so what the operator approves matches what the command persists.

No API route, method, request field, or response field was removed; the aggregate route's accepted `status` values were widened. On `GET /api/customers/deals/aggregate` an injected `status = 'open'` for `isOverdue=true` is now suppressed when the caller supplies an explicit status filter (matching `GET /api/customers/deals`), so combined overdue+status lane header counts change accordingly. A deal moved into a terminal stage by Kanban drag-and-drop keeps its previous status — it is placed by stage but not matched by status filters until it is closed through a closure flow; recording that gap is deliberate, and automating status on drag is future work. Existing rows closed by the AI tool before this change keep their stored status and lane — they match the corrected filters via spelling expansion but are not retroactively moved to a terminal stage; re-saving such a deal through any closure flow applies the new state. No data backfill runs automatically.

**Action for module authors:** if you filtered deals with raw status spellings outside the shared helpers, prefer `lib/dealStatus.ts` (`expandDealStatusAliases`, `isClosedDealStatus`) so your reads stay consistent with the platform views.

### `makeCrudRoute` list routes keep every value of a repeated query parameter (#5548)

Every handler built by `makeCrudRoute` assembled its query object with `Object.fromEntries(url.searchParams.entries())`. `URLSearchParams.entries()` yields one pair per occurrence, so each repeated key overwrote the previous one and `?status=win&status=loose` reached the route schema as the bare string `'loose'` — every earlier selection was discarded before validation ran. Any schema declaring `z.union([z.string(), z.array(z.string())])` advertised an array branch this path could never deliver, and the CRUD response cache made it worse: it keys repeated values order-insensitively, so `?status=win&status=loose` and `?status=loose&status=win` shared one cache entry while resolving to *different* filters, and whichever ordering warmed the cache first decided the answer for that entry's lifetime.

The query object is now built by `buildQueryParams` from `@open-mercato/shared/lib/crud/query-params`, applied at the list handler and at the three non-`GET` handlers that assembled `raw.query` the same way. The grouping rule is deliberately narrow:

- A key that occurs **once** still reaches the schema as a **string**, exactly as before. Existing `z.string()` filter params are unaffected.
- A key that occurs **twice or more** reaches the schema as a **`string[]`**, which is the branch its schema already advertised.
- Values are **never split on commas** at this layer. `?ids=a,b` and `?search=Smith, John` keep their literal string value, so the comma-separated `?ids=` contract from SPEC-042 and every free-text filter are untouched. Where a field's own contract says a comma separates values, use `readQueryParamList` / `toQueryValueList` from the same module — they treat the repeated and comma forms as equivalent.

`parseIdsParam` and `isIdsParamProvided` in `@open-mercato/shared/lib/crud/ids` now accept the repeated form too. Without that, a repeated `?ids=` would have arrived as an array, read as "no ids filter supplied", and silently widened the response to the full list — the record-count side channel #4143 closed.

**One behavior change worth planning for.** A list route whose schema types a filter param as a plain `z.string()` (no array branch) now returns **400** when a client sends that param twice, where it previously accepted the request and silently used the last value. That is the correct failure mode — quietly discarding a caller's filter is the defect this fixes — but a lenient client may be relying on the old behavior. Callers using the comma form, or sending each param once, are unaffected; a caller sending repeats starts receiving the values it already asked for, which is strictly a widening.

**Action for module authors:** audit your own list-route schemas for filter params that clients may repeat. Where a param is genuinely multi-valued, widen it to `z.union([z.string(), z.array(z.string())])` (or `z.array(z.string())`) and normalize it with `toQueryValueList`. Where it is genuinely single-valued, no change is needed — a repeated occurrence should be rejected. No route URL, HTTP method, response field, `makeCrudRoute` signature, options type, or database column changes, so `BACKWARD_COMPATIBILITY.md` §2, §3 and §7 are not violated.

### `columnChooserGroup` / `filterGroup` are resolved as translation keys when they look like one (#5924)

The column chooser (`ColumnChooserPanel`) and the advanced-filter field picker (`FilterFieldPicker`) used to render a column's declared group string verbatim. Both now run it through `resolveGroupLabel` from `@open-mercato/ui/backend/utils/groupLabels`, so a group that is *shaped like a translation key* — dot-separated, no whitespace, e.g. `customers.columnGroups.crm` — is looked up in the active dictionary and falls back to the raw string when no key is registered. The bundled customers pages now declare their 12 group labels this way and ship them translated in `en`, `pl`, `de`, `es` and `ko`.

**This is opt-in and additive for module authors.** A group string that is not key-shaped (`'Contact'`, `'Basic Info'`, and every plain-English label third-party modules pass today) renders exactly as before. To localize your own groups, declare the group as a dotted key and register it in your module's locale files.

**Two behavior changes to be aware of.**

- **Group *identity* no longer depends on the active locale.** Fields and columns that declare no group are collected under an internal sentinel (`UNGROUPED_GROUP_ID`) and only translated at render time; previously the translated fallback label itself was the grouping key. A column or filter field that explicitly declares the literal group `'Other'` (column chooser) or `'More'` (field picker) therefore no longer merges into the ungrouped bucket under `en` — it renders as its own group in every locale, which is what it already did in every non-English locale. If you were relying on that English-only merge, drop the explicit group instead.
- **Tenant-authored group titles are never treated as keys.** Custom-field fieldset titles reach the column chooser through `useAutoDiscoveredFields`, and those are free text a tenant types into the product. The key-shape gate is what keeps a tenant who happens to type a dotted string from having their label silently replaced by a dictionary value.

**One limitation, stated plainly:** the 12 `customers.columnGroups.*` keys this ships are defined by the `customers` module dictionary, and `loadDictionary` (`packages/shared/src/lib/i18n/server.ts`) merges module dictionaries **over** the host app's `src/i18n/<locale>.json`. Adding those keys to your app locale file therefore does **not** override them. Overriding a module-owned key from an app dictionary is not supported today; only keys no module defines — such as the new `ui.advancedFilter.fieldPicker.ungrouped` — are host-overridable.

### `PortalShell`'s `authenticated={false}` no longer overrides a signed-in portal context (#5678)

`PortalShell` from `@open-mercato/ui/portal/PortalShell` resolved its chrome with `authenticatedProp ?? !!user`, so an explicit `authenticated={false}` won even when the `PortalProvider` above it held a real customer. That was not a safe default: the `(frontend)` layout that supplies the prop sits above the `[...slug]` segment precisely so portal navigation does not remount the client subtree, which means a client-side navigation never re-runs it and the prop can describe the route the visitor *arrived* on rather than the one being rendered. Entering the portal at `/{orgSlug}/portal` and following its `router.replace` to the dashboard left `false` in place, and the shell painted the logged-out header — Log In / Sign Up, no sidebar, and `enableEventBridge={false}` so the portal SSE bridge never mounted — around fully authenticated content.

The precedence is now inverted: `!!user || (authenticatedProp ?? false)`. A context user upgrades the chrome, and a stale prop can no longer contradict what is actually rendered below it.

**No prop was added, removed, or renamed, and the component's type is unchanged**, so nothing here breaks at compile time. What changes is the semantics of one value: `authenticated={false}` is now a *default* rather than a *veto*. For the documented use this is a no-op — public portal pages render `PortalShell` without a provider, where `user` is `null` anyway, and a test pins that case. The server layout was updated in the same change to withhold the session (`customerAuth`, `userName`, `userEmail`) on the public auth routes rather than only lowering the flag, which is what keeps `/portal/login`, `/signup`, `/invite`, `/reset-password` and `/verify` on the public chrome now that the context can win.

**Action for module authors:** if you deliberately render force-public portal chrome for a signed-in customer — an unusual case, and none exists in this repository — `authenticated={false}` alone will no longer achieve it; render that surface outside the `PortalProvider`, or open an issue and an explicit opt-out prop can be added. No exported type, import path, widget spot ID, component-replacement handle, API route, event ID, DI key, or database column changes, so no `BACKWARD_COMPATIBILITY.md` protected surface is affected.

### `createTimeProjectFixture` needs a customer, and now says so instead of 422-ing

`createTimeProjectFixture` from `@open-mercato/core/helpers/integration/timesheetFixtures` posts to `POST /api/staff/timesheets/time-projects`, where a customer became mandatory when consulting projects gained customer-scoped rates. A fixture call that omits one can no longer succeed: the route answers `422`, and the spec fails somewhere downstream of the fixture with no indication that the fixture was the problem. Six in-repo specs regressed exactly that way.

The helper's third parameter therefore carries a `customerId` — but it stays **optional in the type**, and the whole parameter remains optional, so every existing call still compiles:

```typescript
createTimeProjectFixture(request, token)                                  // still compiles, throws
createTimeProjectFixture(request, token, { name: 'Consulting' })          // still compiles, throws
createTimeProjectFixture(request, token, { customerId, name: 'Consulting' })  // correct
```

A call with no `customerId` (or a blank one) now throws before any request is made, naming the helper and the missing field. There is no safe value to default to — a fixture cannot invent a customer for the tenant under test without silently changing what the spec exercises — so failing loudly at the call is the closest thing to the compile error that a published helper cannot afford to introduce.

**Action for module authors:** create a customer first and pass its id — `createCompanyFixture` from `@open-mercato/core/helpers/integration/crmFixtures` returns one, and any id from `customers.customer_entities` works. Specs that already pass `customerId` need no change. The parameter is not scheduled to become required; the runtime check is the enforcement, so it will keep compiling.
### Phone call PII is encrypted at rest — existing tenants get backfilled encryption maps

The new `phone_calls` module encrypts two entities at rest through the standard tenant-data-encryption seam: `phone_number`, `display_name` and `email` on `phone_calls:phone_call_participant`, and `raw_snapshot`, `provider_facts` and `recording_url` on `phone_calls:phone_call` (the untouched provider payload repeats the caller and destination numbers, and the recording URL carries its own access token). Encryption is driven by an `encryption_maps` row that declares which fields to encrypt, and those rows are seeded **once at tenant creation** (`entities seed-encryption`). A tenant that predates this module therefore has **no map for either entity**, and `encryptEntityPayload` no-ops when no map resolves — so calls ingested after the upgrade would have their PII written as **plaintext**, silently, both in the base tables and in the copy the query index keeps in `entity_indexes.doc`.

**This heals automatically on `yarn db:migrate`.** A forward-only, idempotent data migration (`entities` module, `Migration20260822120000`) inserts both maps for every `(tenant, organization)` scope that already has active encryption maps, mirroring what `seed-encryption` does and correctly skipping tenants that run with encryption disabled (they have no maps at all). New tenants continue to get both maps from `seed-encryption` at creation. **No operator action is required** for the standard migrate-then-deploy flow, and there is no plaintext window because the maps exist before the new code serves traffic. This mirrors the `devices:user_device` backfill shipped in `Migration20260722120000`.

Two additional heal paths are available if you need them:

- **Upgrade Action** (`phone_calls.seed-call-encryption-maps`, version `0.8.0`) — the managed, UI/API-triggered heal for the same backfill, gated on `UPGRADE_ACTIONS_ENABLED=true` and the `configs.manage` feature, run per tenant (idempotent). The migration only reaches scopes that had active maps when it ran, so this is the path for a tenant that upgraded with encryption **disabled** and enabled it afterwards — that tenant has no map and nothing else would tell you.
- **Manual CLI** — re-run `yarn mercato entities seed-encryption --tenant <tenantId> --org <organizationId>` per tenant. It idempotently upserts **all** modules' default encryption maps, including both phone_calls ones.

Note: only calls ingested **after** the maps exist are encrypted. Rows written by a build that ran without them stay plaintext until they are re-ingested (a pull is idempotent, so re-pulling the affected range rewrites them) or handled with the `entities rotate-encryption` / `decrypt-database` tooling.

### The schedule dialog's pickers and `CrudForm` date/time fields now follow the app locale (#5942)

`TimePicker`'s default clock is now derived from the active locale instead of being hardcoded to `12h`, and every consumer of `<DatePicker>` (`@open-mercato/ui/primitives/date-picker`, including `CrudForm`'s `date`/`datepicker`/`datetime`/`datetime-local` fields) that does not pin its own `locale` now falls back to the active app locale instead of always rendering English.

**Who is affected.** `pl`/`de`/`es` tenants see a 24-hour clock on every `TimePicker`, and a Monday-first, localized calendar on every `DatePicker` that previously fell back to English regardless of the tenant's language. `en` and `ko` output is unchanged — both are 12-hour locales, and English was already the picker default. No API, schema, or component prop was removed.

**Action for module authors:** none required. A field or call site that already pins an explicit `locale` (date-fns `Locale` object) or `format` (`'12h' | '24h'`) keeps that value unchanged — the new default only applies where neither was set. To pin the previous English/12-hour behavior regardless of tenant locale, pass `format="12h"` to `TimePicker`, or `locale={enUS}` (from `date-fns/locale/en-US`) to `DatePicker`.

### `communication_channels` now requires `progress` to be enabled (#6094)

`communication_channels`'s import-history worker and its queue command (`workers/channel-import-history.ts`, `commands/queue-import-history.ts`) resolve `progressService` from the DI container, which is registered only by the `progress` module. An app that enabled `communication_channels` without `progress` previously got no build-time warning: the queue command still returned a job id and a `200`, and the worker then failed on every retry with `AwilixResolutionError: Could not resolve 'progressService'`, with no error surfaced to the user and no `progress_jobs` row to inspect.

`communication_channels`'s `ModuleInfo` now declares `requires: ['progress']`, so the existing generator-enforced dependency check (already used by `sales`, `wms`, `push_notifications`, and `api_keys`) now covers it too. If your `src/modules.ts` enables `communication_channels` without `progress`, `yarn generate` now fails fast instead of shipping the silent worker failure:

```
Module dependency check failed:
- Module "communication_channels" requires: progress
```

**Action for module authors:** add `{ id: 'progress', from: '@open-mercato/core' }` to `src/modules.ts` before `communication_channels`, then re-run `yarn generate`. `apps/mercato/src/modules.ts`, the `create-app` template's `modules.ts` (used unchanged by the `classic` preset), and the `crm` starter preset (the only other preset that enables `communication_channels`) all enable `progress` too, so this repo's own apps and freshly scaffolded apps are unaffected.

### `sales_order_lines.discount_amount` can be negative on `external` rows (sales external amounts mode)

Sales orders gained an opt-in, persisted `external` amounts mode: `sales_orders.totals_mode` and
`sales_order_lines.amounts_mode`, both defaulting to `'computed'`. On a row a caller explicitly opted in,
core stores the supplied net, gross and tax verbatim and derives `discount_amount` as
`unit_price_net × quantity − total_net_amount` — which is **signed**, so a line whose net is above its
undiscounted subtotal (upward source rounding, a surcharge priced into the line) stores a negative
discount. See [`.ai/specs/2026-09-07-sales-external-amounts-mode.md`](.ai/specs/2026-09-07-sales-external-amounts-mode.md).

**Action for module and report authors:** if you read `sales_order_lines.discount_amount` and assumed it
was non-negative — clamping, `SUM()`-ing it as a positive discount total, or rendering it without a sign —
decide explicitly what an external row should do. Only rows a caller opted in can be negative, so a
deployment that never sets the mode is unaffected. A report that sums the column across mixed rows
understates the discount total rather than failing.

### `GET /api/sales/orders` and `/api/sales/order-lines` gained one field each

Order responses now carry `totalsMode` and order-line responses carry `amounts_mode`, both
`'computed' | 'external'`. Additive; no field was removed or renamed.

**Action for API consumers:** only relevant if you validate these responses against a strict (no
additional properties) schema. Add the field or relax the schema.

## 0.6.7 → 0.7.0 (2026-08-26)

### `PUT /api/auth/users/acl` merges omitted fields instead of clearing them (#5493)

The route used to treat every omitted field as a cleared one: an omitted `features`
became `[]` and an omitted `organizations` became `null`. A request carrying only
`organizations` was therefore classified as an empty override, so the route **deleted the
user's ACL row** and answered `200 {"ok":true}`. Because a per-user ACL is how a role gets
*narrowed*, deleting it dropped the user back to their full role — the failure direction
was fail-open, triggered by an ordinary administrative scope edit.

Omitted `features`, `organizations`, and `isSuperAdmin` now keep their stored values, so a
single-dimension edit no longer clears the dimensions it did not touch. Two consequences
for callers that relied on the old shape:

- **Removing an override now needs every dimension cleared explicitly.** Send
  `{ userId, features: [], organizations: null }`. A bare `{ userId, features: [] }` against
  a row that carries an organization restriction is now rejected (see below) rather than
  deleting the row.
- **An organization-scoped override with no feature grant returns `400`.** A `UserAcl` is an
  absolute override, so persisting that state would revoke every role-granted feature
  instead of narrowing the role. Restate the grant alongside the scope —
  `{ userId, organizations: [orgId], features: ['module.*'] }`. Test fixtures and scripts
  that set a scope with an organizations-only call need the same restatement; previously
  such a call reported success while storing nothing.

`PUT /api/auth/roles/acl` already behaved this way and is unchanged.

### Passkey MFA verification requires a real WebAuthn assertion (#3852)

`PasskeyProvider.verify()` used to accept a second payload shape — `{ credentialId, challenge }` — beside the genuine `{ response }` assertion, and approved it by string comparison. Both compared values are public: `prepareChallenge()` returns the credential id and the challenge to the caller, and `GET /api/security/mfa/methods` discloses `providerMetadata.credentialId`. A third shape needed even less: with no prepared challenge at all, only the disclosed credential id was compared. Anyone who could reach the verify step for a session therefore passed the passkey second factor with no authenticator private key and no signature, in both login-time MFA and passkey-as-sudo step-up.

**`POST /api/security/mfa/verify` and `POST /api/security/sudo/verify` now answer `401` for a passkey payload that is not a WebAuthn assertion.** This is a deliberate break of the request-shape contract with no deprecation window, because the shape being removed *is* the vulnerability — see the matching entry in [`BACKWARD_COMPATIBILITY.md`](BACKWARD_COMPATIBILITY.md).

**Action for client authors:** send the object returned by `@simplewebauthn/browser`'s `startAuthentication()` as `payload.response`. The first-party UI already does this, so no change is needed for apps that use the shipped `PasskeyChallengeVerify` component. A client that submitted the credential id and challenge was, by construction, not performing cryptographic verification.

**Action for operators — read this before upgrading.** The passkey *enrollment* path still accepts a client-supplied `publicKey` with no attestation (tracked as #5296; **this release does not close it**). A credential stored through that shortcut can be one of two things, and the row does not say which:

- **An unusable key** — the caller supplied a value no authenticator holds the private half of. It can never produce a verifiable assertion, so it now fails every login. A user whose only MFA method is such a credential is locked out until an admin resets it.
- **An attacker-controlled but perfectly valid keypair** — the caller generated a real P-256 keypair in software and enrolled its COSE public key. That credential signs assertions this release accepts, exactly as a genuine authenticator would. Requiring a real assertion does not help here; the key is real, it is simply not the user's.

The second case is an account-takeover path, not a lockout inconvenience, so **treat every shortcut-enrolled passkey as potentially hostile rather than merely broken.** It matters most for a user who already holds a password-only (`mfa_pending`) session: `authorizeMfaEnrollmentMutation` in `api/mfa/_shared.ts` authorizes enrollment on `auth.sub` and does not reject a pending token, so an attacker with a stolen password may be able to enroll a key they control and then satisfy the second factor with it.

**Provenance cannot be reconstructed from the stored row.** Both enrollment paths write the same `provider_metadata` keys (`credentialId`, `credentialPublicKey`, `counter`, `transports`, `label`), and the shortcut lets the caller choose all of them, so there is no field that reliably distinguishes a browser-ceremony credential from an API-provisioned one. Do not assume a query can single out the affected rows.

Effective mitigations, strongest first:

1. **Sequence #5296 ahead of this upgrade** if you can, so no new shortcut credential can be enrolled after the audit.
2. **Reset and re-enroll every passkey method** on any deployment that ever provisioned passkeys through the API, rather than trying to identify individual rows. Enumerate them with:

   ```sql
   SELECT id, user_id, tenant_id, label, created_at, last_used_at
     FROM user_mfa_methods
    WHERE type = 'passkey'
      AND deleted_at IS NULL
      AND is_active = true
    ORDER BY created_at;
   ```

   Then reset each affected user with `POST /api/security/users/{id}/mfa/reset` and have them re-enroll through the browser ceremony. Communicate the reset in advance: for users whose only method is a passkey it is a lockout until they re-enroll.
3. If a full re-enrollment is not feasible, at minimum reset the passkey methods of users who hold `security.mfa.manage` or an admin role, since those are the accounts a forged credential is worth targeting.

### Standalone apps gain deterministic design-system and i18n checks

New scaffolds ship `scripts/ds-check.mjs` as the hard-failing `yarn ds:check` gate and
`scripts/i18n-check-hardcoded.mjs` as the advisory `yarn i18n:check-hardcoded` report. Their
`typecheck` script also uses the same `NODE_OPTIONS=--max-old-space-size=8192` headroom as
`build`. Existing apps keep their user-owned package scripts and `.ai/agentic.config.json`, so
adoption is manual:

1. Copy `packages/create-app/template/scripts/ds-check.mjs`,
   `packages/create-app/template/scripts/i18n-check-hardcoded.mjs`, and the reasoned
   `.ds-check-ignore` baseline into the matching app paths, then remove baseline entries as
   their files move to semantic tokens.
2. Add `"ds:check": "node scripts/ds-check.mjs"` and
   `"i18n:check-hardcoded": "node scripts/i18n-check-hardcoded.mjs"` to `package.json`, and
   change `typecheck` to
   `cross-env NODE_OPTIONS=--max-old-space-size=8192 tsc --noEmit`.
3. Add `"yarn ds:check"` immediately after `"yarn lint"` in
   `.ai/agentic.config.json` `validation.commands`. Keep the i18n command advisory until a
   project-specific allowlist has been reviewed.

The design-system checker supports `--json` and fails on findings, malformed ignore data, or
stale ignore entries. The i18n checker also supports `--json`, reports JSX and message-call
findings, honors module `i18n/.hardcoded-allowlist.json` files and `[internal]` messages, and
returns success for findings while it remains advisory.

### Generated module fact-sheets moved to per-module directories

`agentic:init` now writes each installed module's generated Markdown facts under `.ai/guides/modules/<id>/`, with `index.md` as the entry point and one file per non-empty section. Local reference projections use the matching `.ai/guides/reference-modules/<id>/index.md` layout. The JSON sidecars remain at `.ai/guides/module-facts.json`, `.ai/guides/module-facts.v2.json`, and `.ai/guides/reference-module-facts.json` with unchanged schemas.

**Action for harness and automation authors:** replace literal `.ai/guides/modules/<id>.md` reads with `.ai/guides/modules/<id>/index.md`, then follow the section links needed for the task. The update harness removes prior-manifest-owned flat sheets, including locally modified generated copies, because retaining them would leave stale facts beside the authoritative directory. Unknown files that were never owned by the generated harness remain untouched.

### `JWT_SECRET` is required, and the legacy token grace period is now time-bounded (#5174)

Three related changes close an authentication-bypass path on deployments that kept the documented Docker defaults. **Operator action is required before upgrading a Docker deployment.**

**The full-app compose stacks no longer default `JWT_SECRET`.** `docker-compose.fullapp.yml` and its create-app template twin used to resolve `${JWT_SECRET:-JWT}`, so a deployment that never set the variable signed its tokens with the literal `JWT` — a value published in this repository. Both files now declare `${JWT_SECRET:?…}`, so `docker compose up` fails fast with an explanatory message instead of starting an impersonatable stack. The same files also stopped pinning `NODE_ENV: development` over an image whose `runner` stage already sets `NODE_ENV=production`; they now default to `${NODE_ENV:-production}`. The Next.js server child was already insulated (the CLI forces production for it), but the pin leaked into every other process in those containers — `mercato init`, migrations, the auto-spawned worker supervisor and scheduler, and the entire MCP sidecar — which is where a `NODE_ENV`-keyed safety check like the one below would otherwise have downgraded itself to a warning.

Set the variable in the `.env` file **next to the compose file** (the repository root) — not in `apps/mercato/.env`, which cannot override a variable the compose file passes into the container:

```bash
echo "JWT_SECRET=$(openssl rand -hex 32)" >> .env
```

**The app refuses to run in production with an unsafe signing secret.** At startup (and on every secret read, which covers worker, scheduler, and CLI processes) Open Mercato now rejects a `JWT_SECRET` — or a per-audience `JWT_<AUDIENCE>_SECRET` override — that is missing, shorter than 32 characters, or one of the placeholder values shipped in this repository's examples, including the old 32-character guide value `your-secure-jwt-secret-change-me`. Outside production the same conditions only log a warning, so local development is unaffected. If your production deployment currently uses a short-but-real secret, rotate it to `openssl rand -hex 32` **before** upgrading; rotating logs every user out.

**Legacy fallback now requires a fixed cutover.** `JWT_LEGACY_GRACE_MINUTES` was read as an on/off switch: any value other than `0`, `false`, or `off` enabled raw-secret verification of pre-migration tokens *forever*, and those tokens are accepted without a session id — so they survive logout and password reset. The value is now honored as minutes measured against the token's own `iat`, but that relative age is not sufficient by itself because anyone holding the former secret can choose a fresh `iat`. Raw-secret fallback therefore stays disabled unless `JWT_LEGACY_CUTOVER_AT` contains a valid future ISO-8601 instant. Tokens issued more than 60 seconds in the future are also rejected.

For a rolling deployment that must preserve pre-migration sessions, set both `JWT_LEGACY_GRACE_MINUTES=480` and a near-term `JWT_LEGACY_CUTOVER_AT` before rollout. The 480-minute age cap remains the default once a cutover is configured. Deployments that have already migrated should set `JWT_LEGACY_GRACE_MINUTES=0`; fresh installs have no pre-migration tokens and should start there. Without a valid cutover, pre-migration tokens are rejected and those users must sign in again.

### Login rejects users with `isConfirmed: false` (#4541)

`POST /api/auth/login` and `resolveCanonicalStaffAuthContext` now treat `isConfirmed === false` as "deactivated" and refuse the session, returning the same generic `401` as a wrong password. Deactivating a user through `PUT /api/auth/users` with `{ isConfirmed: false }` additionally deletes that user's `sessions` rows, so existing tokens stop resolving immediately.

`User.isConfirmed` defaults to `true` and no seeding or invitation path sets it to `false`, so no existing account loses access on upgrade. The only in-tree producer of `false` is `deactivateDemoUsersIfSelfOnboardingEnabled`, which also nulls the password hash — those accounts could not authenticate before this change either.

**Action for module authors:** if your module sets `isConfirmed` directly on `User` rows, be aware it is now an authentication gate rather than an informational flag. Code that used `isConfirmed: false` to mean "invited, not yet onboarded" while still expecting the user to be able to log in must move to its own field.

### Command interceptors contribute audit context via `metadata.logContext` (#4542)

`CommandInterceptorBeforeResult.metadata` gains a reserved key: when a `beforeExecute` hook returns `{ metadata: { logContext: { … } } }`, those keys are shallow-merged into the persisted `ActionLog.context_json`. This is how a downstream app stamps caller metadata (IP, user agent, request id) onto audit entries written by core CRUD commands, without wrapping core routes.

```typescript
beforeExecute: async (input, context) => ({
  ok: true,
  metadata: {
    logContext: { ip: context.requestIp, userAgent: context.userAgent },
  },
})
```

The key is `logContext`, not `context`, specifically so that the generic `metadata` payload an interceptor already passes to its own `afterExecute` hook is never silently promoted into audit storage.

**Also changed:** `ActionLog.context_json` is now a shallow merge of `options.metadata.context`, interceptor `logContext`, and `buildLog().context` (in ascending precedence). Previously `buildLog().context` replaced `options.metadata.context` wholesale, so entries where both were set now carry the union of their keys rather than only the former's. **Action:** if you read `context_json` and relied on absent base keys, key off the specific fields you own rather than the object's shape.

### List totals are capped at 10 000 by default — treat `total` as a floor when `totalIsCapped` is true

Every CRUD list count is now bounded: the database stops counting after
`OM_LIST_COUNT_CAP` (default `10000`) matching rows. Below the cap, `total` stays
exact and responses are byte-identical to before. At the cap, the response
reports `total: <cap>` together with a new optional `totalIsCapped: true` field
(and `meta.listCountCapWarning` from the query engine). **When `totalIsCapped`
is true, both `total` and `totalPages` are floors, not values** — rows past the
cap exist and remain servable (data queries are offset-based and independent of
the count), but any pager that derives its page count from `total` will stop
offering them. The platform's `Pagination`/`DataTable` handle this: a capped
pager never clamps the current page down to the floor, suppresses the last-page
jump, and keeps Next available through short-page detection while pages come
back full. A custom pager built on `total` must do the same or its users cannot
reach rows past the cap. This is a **value-level behavior change on a STABLE
response surface**, shipped enabled, because an exact `COUNT` over arbitrary
filters is `O(matching rows)` and dominates list latency on large tables.

**Action for API clients:** wherever you consume `total` as ground truth about
the full result set (loop bounds, "N results" labels, reconciliation), treat it
as a floor whenever `totalIsCapped` is `true`. To enumerate a full result set,
page until a page comes back with fewer rows than requested — never until you
have collected `total` rows.

**Action for UI authors:** thread `totalIsCapped` from your list response into
`DataTable`'s `pagination` prop. Every in-tree list does this already, and a
CI guard (`yarn check:pagination-capped`) keeps the set closed, so this applies
to tables you maintain outside the repo. It is not only a labelling concern: an
unadopted table renders the floor as if it were exact **and stops offering rows
past it**, because its page count is derived from a capped `total`. With the
flag threaded, `DataTable` renders "10 000+", keeps Next available while pages
come back full, and never clamps a deep-linked page down to the floor.

**Escape hatch:** `OM_LIST_COUNT_CAP=0` disables capping and restores exact
count *values* globally. It is read per request from the environment, is
permanently supported, and needs no redeploy. Note it restores the values, not
the previous query shape: counts keep running through the rebuilt
scope-and-filters query (with filters as `EXISTS` semi-joins), which is
strictly lighter on unfiltered lists and plans set-oriented on filtered ones.

**Doc-storage counts count rows, not distinct record ids.** Custom-entity
(doc-storage) list counts changed from `count(distinct entity_id)` to
`count(*)`. Within one organization the two are identical. Across a scope
spanning several organizations that hold a row for the same record id, the
count now matches the item list — which returns one row per storage row — where
it previously under-reported relative to the items.

### Global search is gated on `search.global` and filters results per entity (#5163)

Two changes ship together on `GET /api/search/search/global`, the endpoint the Cmd+K palette calls.

**The feature gate moved from `search.view` to `search.global`.** The topbar has always rendered the palette on `search.global` while the endpoint enforced `search.view`, so the two gates could disagree in either direction: a role holding only `search.global` got a focusable search box that 403'd on every keystroke, and a role holding only `search.view` could query the endpoint with no UI to reach it. `admin` holds `search.*`, which is why nobody noticed. Neither feature id was renamed or removed — ACL feature ids are FROZEN under [`BACKWARD_COMPATIBILITY.md`](BACKWARD_COMPATIBILITY.md) §10 — and `search.view` keeps gating the search administration endpoints under `api/search/settings/**`, plus `GET /api/search/search`, whose gate is unchanged (see the per-entity filter note below).

**Action for API consumers:** this is a **narrowing** for any integration that calls the global endpoint with a token holding `search.view` alone. Grant those callers `search.global`. Because the new employee default (below) only reaches existing roles through a sync, run `yarn mercato auth sync-role-acls` after upgrading.

**Results are now filtered by the caller's per-entity view features.** The single feature gate authorizes *using* search, not *reading every indexed record*: a caller who passed it previously received presenter titles, subtitles and deep links for every indexed entity type, including ones the caller could not open. Each searchable entity now declares the owning module's view feature in `aclFeatures` in its module's `search.ts`, and the route drops results the caller has no grant for before they leave the server. This is the same rule the `search_get` / `search_aggregate` AI tools have applied since #2715; the `search_query` AI tool now applies it too. Superadmins are exempt.

**Action for module authors:** the filter **fails closed**. An entity type whose config declares no `aclFeatures` — or that no `search.ts` declares at all, which includes user-defined custom entities projected into `search_tokens` by `query_index` — no longer appears in global-search results for any non-superadmin caller. Every enabled entity shipped by `@open-mercato/core` and `@open-mercato/checkout` has been backfilled. `messages:message`, `sales:sales_note`, and `sales:sales_document_address` are disabled because their APIs enforce participant-, record-, or document-kind-specific access that a static entity feature cannot represent safely; they can return only after search supports the same row-aware checks. If results disappeared for your own module, add `aclFeatures: ['<module>.<entity>.view']` to that entity's config; run with `OM_SEARCH_DEBUG=true` and look for `search.api.global entity-filtered` to see which entity types were dropped and why.

### The hybrid search endpoint filters results per entity too (#5168)

`GET /api/search/search` — the endpoint behind the Vector Search playground in search administration — applied tenant and organization scoping but no per-entity ACL, so a caller past its single `search.view` gate received presenter titles, subtitles and deep links for every indexed entity type. It now applies exactly the same per-entity `aclFeatures` filter as the global endpoint above: the query is narrowed to the entity types the caller may read, and the results are filtered again on the way out as defense in depth. Superadmins are exempt.

**Its `requireFeatures` gate is deliberately unchanged** — `search.view` is the correct gate for an administration surface, and it is pinned by `TC-SEARCH-003`.

**Action for API consumers:** this is a **narrowing** for an integration whose token holds `search.view` but not the view feature of the entity types it searches. Grant those callers the per-entity view features they need, or call the endpoint as a superadmin. Like the global endpoint, the filter fails closed for an entity type that declares no `aclFeatures`; run with `OM_SEARCH_DEBUG=true` and look for `search.api.search entity-filtered` to see which types were dropped and why. The endpoint also answers `503` when `rbacService` or `searchIndexer` is not registered, since neither the narrowing nor the filter can be evaluated without them.

**The example module's `search.ts` is what keeps example todos visible.** `example:todo` is indexed through its CRUD route's `indexer: { entityType }`, so before that config existed the fail-closed filter hid it from every non-superadmin — the concrete symptom being `TC-EXAMPLE-001`, which searches todos as `admin`. The config (shipped separately, in the app and in the create-app template) declares `aclFeatures: ['example.todos.view']`, the same feature `GET /api/example/todos` enforces, and the drift guard now pins that mapping so the hybrid filter cannot regress it again. `example:example_customer_priority` stays unconfigured: it holds a customer id and a priority enum with no human-readable text.

### The `empty` and `crm` starter presets now enable the `search` module (#5164)

`create-mercato-app --preset crm` and `--preset empty` produced apps with no Cmd+K palette at all, not even for a superadmin: the app shell renders the palette on `search.global`, and `filterGrantsByEnabledModules` strips every feature whose owning module is absent from the enabled-modules registry, so the grant never survived. Only the `classic` preset — which keeps the template's own `src/modules.ts` — had it.

**Action:** none for existing apps. This changes only what *new* scaffolds generate. An app already scaffolded from `crm` or `empty` can add `{ id: 'search', from: '@open-mercato/search' }` to its `src/modules.ts`; the package is already pinned in the generated `package.json`, and the token strategy runs on the `search_tokens` table `query_index` maintains, so no Meilisearch and no embedding provider are needed.

### Data sync batches now emit their own traces instead of nesting under the trigger

Only relevant if you run telemetry (`TELEMETRY_BACKEND` set to an enabled backend). Trace context propagates from the request that starts a sync, through the queue, into the worker — and `ParentBasedSampler` only decides sampling at a trace's **root**. A run lasting hours therefore inherited one decision taken on a request from long before it: below `TELEMETRY_SAMPLING_RATIO=1.0` an entire run could emit nothing at all, and at `1.0` a single backfill produced one unrenderable million-span trace.

The `data_sync` engine now wraps each batch in a **root** span (`data_sync.import.batch` / `data_sync.export.batch`) linked back to the run's trace, so every batch samples independently and each trace stays renderable.

Sampling stays probabilistic — at ratio `p` a run of `n` batches still emits nothing with probability `(1 - p)^n` (75% for one batch at `p = 0.25`, 0.3% for twenty) — but a long run is no longer one coin flip, and at `1.0` each trace is now bounded instead of unrenderable.

**Action for operators:** none required, but expect the new shape in your tracing backend. Sync work no longer appears inside the triggering request's trace; look for `data_sync.*.batch` root traces instead, and follow the span **link** to get back to the trigger. Saved views or dashboards that assumed the old nesting need repointing. Batch spans carry `data_sync.run_id`, `data_sync.integration_id`, `data_sync.entity_type`, `data_sync.batch_index`, `om.tenant_id` and `om.organization_id` for filtering. The read that finds the stream drained is traced separately as `data_sync.import.drain` / `data_sync.export.drain`, so a panel counting or averaging `*.batch` sees batches only.

**Action for adapter authors:** none — `streamImport`/`streamExport` are unchanged, and generator `finally` blocks still run on cancellation and failure. If your adapter hand-rolls its own per-batch span, you can delete it: the engine's span now covers the same work, and an adapter-created span could never actually root itself. Any inner spans you create nest under the engine's batch span as before.

One contract detail is now enforced where it previously was not: the engine drives your iterator directly instead of using `for await`, so the returned value must be a genuine `AsyncIterable` (an `async function*`, or an object with `[Symbol.asyncIterator]`) — which is what `streamImport`/`streamExport` have always been typed as. `for await` also happened to accept a *synchronous* iterable of promises; that was never part of the declared contract, and an untyped adapter relying on it now fails immediately with a `TypeError` on the first batch rather than silently. TypeScript adapters are unaffected.

**For module authors:** the underlying mechanism is two new optional `SpanOptions` fields in `@open-mercato/telemetry` — `root?: boolean` (start a new trace, taking a fresh sampling decision) and `links?: TraceCarrier[]` (causal links as W3C carriers). Both are additive; a call that sets neither behaves exactly as before. Packages that cannot depend on `@open-mercato/telemetry` reach the same primitives through `withTelemetrySpan` / `captureTelemetryTrace` in `@open-mercato/shared/lib/telemetry/runtime`.

### TanStack Table upgraded to v9 — `ColumnDef` imports must move to the legacy entry point

The platform now depends on `@tanstack/react-table@^9.0.0`. v9 is an API rewrite: `useReactTable` and the `get*RowModel` factories moved out of the package root, and `ColumnDef` gained a leading `TFeatures` generic (`ColumnDef<TFeatures, TData, TValue>` instead of `ColumnDef<TData, TValue>`). Because module code imports these types **directly from `@tanstack/react-table`** rather than through `@open-mercato/ui`, no bridge inside the platform can shield you from it — a module that declares `ColumnDef<MyRow>[]` stops compiling after the upgrade.

v9 ships an official v8 compatibility entry point, and that is what the platform's own `DataTable` uses.

**Action for module authors:** repoint type-only imports.

```diff
-import type { ColumnDef } from '@tanstack/react-table'
+import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
```

State types that live in `table-core` are unaffected and keep their root import — `SortingState`, `RowSelectionState`, `SortFn`. Two renames to be aware of if you used them: `VisibilityState` is now `ColumnVisibilityState`, and `SortingFn<TData>` is now `SortFn<TFeatures, TData>` (pair it with `LegacyFeatures` from the legacy entry point to keep v8 semantics).

If you call the table hook yourself rather than using `DataTable`:

```diff
-import { useReactTable, getCoreRowModel, getSortedRowModel } from '@tanstack/react-table'
+import { useLegacyTable, getCoreRowModel, getSortedRowModel } from '@tanstack/react-table/legacy'
```

`useLegacyTable` registers the full stock feature set, so column visibility/ordering/sizing/pinning/resizing, row selection, sorting and pagination behave exactly as they did on v8. `flexRender` stays on the package root.

Two further consequences may reach your code:

- **`RowData` narrowed** from `unknown` to `Record<string, any> | Array<any>`. A helper generic over its row type now needs a constraint — `function myHelper<T extends RowData>(...)`. The platform's own `DataTableProps<T>`, `useAutoDiscoveredFields` and `applyCustomFieldVisibility` gained that constraint for the same reason; the latter two default their new type parameter, so bare references keep compiling.
- **v9 ships ESM-only** where v8 shipped CJS. If you run Jest, add the table packages to your `transformIgnorePatterns` allowlist, mirroring the scaffolded template:

  ```
  '/node_modules/(?!(@open-mercato|@mikro-orm|@tanstack/react-table|@tanstack/table-core|@tanstack/react-store|@tanstack/store)/)'
  ```

Migrating to the v9-native feature-slot API (`tableFeatures`, `createColumnHelper`, `table.Subscribe`) is optional and can happen per module at your own pace; the legacy entry point is supported by upstream for exactly this transition.

### ioredis upgraded to v6 — the platform pins RESP2

The platform now depends on `ioredis@^6.0.0`. v6's one breaking change is that it negotiates **RESP3 by default**, which reshapes map-style replies and moves pub/sub onto push frames. BullMQ and `rate-limiter-flexible` do not declare RESP3 support, so every Redis client the platform constructs now passes `protocol: 2` explicitly.

**Action for module authors:** none, if you obtain connection options from `parseRedisUrl`/`resolveRedisConnection` in `@open-mercato/shared/lib/redis/connection` — they now carry `protocol: 2` for you. If you construct an `ioredis` client directly, pass the shared constant so your client does not silently diverge onto RESP3:

```ts
import { REDIS_WIRE_PROTOCOL } from '@open-mercato/shared/lib/redis/connection'

const redis = new Redis(url, { protocol: REDIS_WIRE_PROTOCOL })
```

`ParsedRedisConnection` gained an optional `protocol?: RedisProtocolVersion` field — additive, so existing consumers are unaffected.

### Sales line list endpoints now default to `line_number` order

`GET /api/sales/order-lines` and `GET /api/sales/quote-lines` previously inherited the CRUD factory's `sortField = 'id'` fallback. Line ids are `gen_random_uuid()` v4 UUIDs, so a document's lines came back in an arbitrary order — and any integration that rewrites lines by delete-and-reinsert got a different order after every sync. Both endpoints now default to `line_number ASC, id ASC`.

**Action for API consumers:** none, unless you relied on the previous order. Nothing about the route, method, or response shape changed, and result ordering is not a contract surface under [`BACKWARD_COMPATIBILITY.md`](BACKWARD_COMPATIBILITY.md) — but the bytes on the wire do come back in a different sequence. A caller that needs the old behavior can pass `?sortField=id` explicitly.

**Note for deployments:** the CRUD list cache keys on the incoming request, and the admin items table sends no sort param, so a payload cached before the upgrade keeps its key afterwards and keeps serving the old ordering until a write invalidates its tag or the TTL expires. Documents that get touched resolve immediately; a static archived order may hold the old order for the remainder of its TTL. Nothing to configure — just don't read a stale cached document as the fix having failed.

**Note on legacy documents:** `line_number` is `integer NOT NULL DEFAULT 0`, so rows written before line numbers were assigned all tie at `0`. For those documents the `id` tiebreak makes the order *stable and repeatable* rather than *meaningful* — which is the intended behavior, but it means a legacy document can look unchanged after the upgrade.

**For module authors:** the mechanism is two new optional `list` options on `makeCrudRoute`, `defaultSort` and `tiebreakSortField`. Both are opt-in; a route that sets neither is unaffected. See [the CRUD factory docs](https://docs.openmercato.com/docs/framework/api/crud-factory) → "Default and tiebreak sorting".

### Workflow activities now fail on unresolved `{{...}}` templates (#4334)

`interpolateVariables()` returns the **original string** when a context path is missing, so a workflow definition referencing a key its start path never seeds passed the literal `"{{context.orderId}}"` downstream. With `continueOnActivityFailure: true` the resulting command rejection was swallowed: the workflow advanced, the user saw the decision accepted, and nothing happened. `UPDATE_ENTITY` inputs and `EMIT_EVENT` payloads are now scanned at every depth, and an activity carrying an unresolved template fails loudly instead — naming the offending key path.

**Action for authors of stored workflow definitions:** an activity that previously "succeeded" while silently shipping an unresolved template now fails. That is almost always the bug becoming visible rather than a new one, but there is a genuine regression case: a definition that deliberately passes brace-delimited text through to a field the target command accepts verbatim — a message body, a note, or a template meant to be rendered later downstream. The guard cannot tell that apart from a missing context key, so such a definition now fails the activity.

If you hit this, the fix is to stop routing literal `{{...}}` text through `UPDATE_ENTITY` input or `EMIT_EVENT` payload fields — escape it, or move the templating to the consumer that is supposed to render it. Search stored definitions for `{{` in activity `config.input` and `config.payload` before upgrading if you want to find these ahead of time.

### Credential-free integrations now resolve as configured (#4897)

An integration whose effective credentials schema declares `fields: []` now resolves through the
payment-gateway descriptor as credential-free: `requiresConfiguration: false`, `isConfigured: true`,
and `configurationStatus: 'unmanaged'`. Previously the descriptor attempted a credential lookup and
reported `requiresConfiguration: true`, `isConfigured: false`, and
`configurationStatus: 'missing_credentials'`, which could disable an otherwise usable provider.

**Action for integration authors:** none. Providers that declare one or more credential fields keep
the existing credential and state checks. If an integration inherits credentials from its bundle,
the bundle's effective schema is still used, so declaring `fields: []` on the integration does not
bypass required bundle credentials.

### `NEXT_PUBLIC_OM_EXAMPLE_INJECTION_WIDGETS_ENABLED` is removed

The `example` module's `widgets/injection-table.ts` used to export a value chosen by a
ternary — `(NEXT_PUBLIC_OM_EXAMPLE_INJECTION_WIDGETS_ENABLED || NEXT_PUBLIC_OM_CRUDFORM_EXTENDED_EVENTS_ENABLED)
? { …always, …crossModule } : always` — and `widgets/components.ts` exported a
conditionally spread array keyed on `NEXT_PUBLIC_OM_EXAMPLE_CHECKOUT_TEST_INJECTIONS_ENABLED`.
Both exports are now single, unconditional literals.

The reason is not cosmetic. The module fact extractor
(`packages/cli/src/lib/generators/module-extension-facts.ts` → `readRootObject` /
`extractObjectConvention` → `staticValue`) folds only statically known values, and it folds a
ternary solely when both branches are deeply equal. Neither export qualified, so the
framework's own reader published **zero** contributions for both files: every scaffolded app
and every agent fact-sheet saw the canonical reference module as contributing no widget
injection and no component override at all. Running the real extractor over the module now
reads 26 injection-table contributions and 3 component-override contributions where it
previously read 0 and 0.

**What replaces the flag.** Nothing, by design. The cross-module entries (customers, catalog,
sales) ship unconditionally, and they are inert without their host module: each of them is
keyed on a spot id that only `customers`, `catalog`, or `sales` renders, and a module that is
not installed renders no spot. The change also adds nothing to the widget registry — the
loader reads widget entries (`loadWidgetEntries`) and injection tables (`loadInjectionTable`)
from two independent sources, so every `example` widget was already enumerated regardless of
what the table said. On top of that, `injection-loader.ts` skips any widget whose
`metadata.requiredModules` names a module that is not in the enabled set; the `example`
widgets do not declare `requiredModules` today, which is the mechanism to reach for if you
copy one of these entries into a widget that calls another module's API directly. The two
checkout demo overrides also register unconditionally, but their `wrapper`
returns the original component **by identity** while
`NEXT_PUBLIC_OM_EXAMPLE_CHECKOUT_TEST_INJECTIONS_ENABLED` is off. Because
`resolveRegisteredComponent` does `resolved = override.wrapper(resolved)`, an identity return
is indistinguishable from no override, so the rendered DOM is unchanged and that flag keeps
its existing meaning and default.

**Which behavior this settles on.** The documented default was misleading. `apps/mercato/.env.example`
ships `NEXT_PUBLIC_OM_CRUDFORM_EXTENDED_EVENTS_ENABLED=true`, and that flag was OR-ed into the
same condition, so any app started from the monorepo `.env.example` already had every
cross-module example injection **enabled** — directly contradicting the
`NEXT_PUBLIC_OM_EXAMPLE_INJECTION_WIDGETS_ENABLED=false` line and its `(default: false)` comment
sitting a few lines below it. This change settles on the behavior those apps were actually
getting: cross-module example injections are always on. It also decouples them from
`NEXT_PUBLIC_OM_CRUDFORM_EXTENDED_EVENTS_ENABLED`, which is a `CrudForm` event-emission switch
and never should have gated an injection table.

**This is a real default change for scaffolded standalone apps.** An app created by
`create-mercato-app` sets neither flag, so before this change it registered only the
example-owned demo surfaces; now it also registers the cross-module entries targeting
`customers`, `catalog` and `sales`. They stay inert unless the host module is enabled — a
cross-module entry is keyed on a spot id only its host renders — but the registrations are
present, and the UMES DevTool will list them. If you want a scaffolded app to carry the
example's source without its cross-module injections, remove the entries from
`src/modules/example/widgets/injection-table.ts` in your app, or disable the `example`
module entirely (it ships unregistered in every built-in preset).

**Action for downstream apps:** delete `NEXT_PUBLIC_OM_EXAMPLE_INJECTION_WIDGETS_ENABLED` from
your `.env` files and from any CI/deployment environment that exports it; it is now dead
configuration and setting it has no effect. It has been removed from
`apps/mercato/.env.example` (`packages/create-app/template/.env.example` never documented it).
If you copied `example/widgets/injection-table.ts` into your own module and kept the
`false` branch to hide the cross-module entries, delete the entries you do not want instead of
gating them — an env-gated export is unreadable to the fact extractor and will make your
module look empty to the agent harness.

**Action for module authors generally:** export `injectionTable` and `componentOverrides` as
plain literals. Gate behavior *inside* a widget or wrapper, or declare
`metadata.requiredModules` on the widget; do not branch the exported registry value itself.


### Generated facts gain a v2 sidecar, and extension joins now derive irregular plurals (#4897)

`BACKWARD_COMPATIBILITY.md` §14 freezes the `hosts`, `contributions`, and `unresolved` arrays of
generated `.ai/guides/module-facts.json`, together with their correlation-resolution values and
exact public IDs, as STABLE once published. Four changes land against that surface and the
adjacent generator/query types. Three correct values that named something nonexistent, and the
fourth fixes a join that resolved to a table that does not exist, but correctness does not erase
the published contract: each is a visible value change for anyone who reads the generated facts
or extends an entity.

The generated-facts boundary is now explicitly versioned. `.ai/guides/module-facts.json` remains
the v1 compatibility artifact: its stable extension-surface arrays, exact contribution IDs,
classification modes, and correlation behavior are generated with the legacy reader contract.
`.ai/guides/module-facts.v2.json` is an additive sibling containing the corrected reader facts.
Newly generated harness consumers prefer v2 and fall back to v1, while downstream tools that have
not migrated keep reading the original path without observing stable-value changes. Both files
retain the frozen top-level `Record<moduleId, ModuleFactsJsonEntry>` shape; the version is carried
by the filename rather than an invented non-module key.

**Action for direct extractor callers:** omission of `factsContractVersion` selects v2. Pass
`factsContractVersion: 1` only while reproducing the legacy sidecar during the compatibility
window; migrate comparisons and pinned IDs to v2, then remove the explicit v1 selection.

**1. Contribution IDs from `ComponentReplacementHandles` gain their component segment.**
`packages/cli/src/lib/generators/module-extension-facts.ts` now folds
`ComponentReplacementHandles.section('ui.detail', 'NotesSection')` into the handle the runtime
actually registers, so the contribution publishes `section:ui.detail.NotesSection` where it
previously published `ui.detail`. The old value named no component — `ui.detail` is the section
namespace, not a component id — so nothing could have correlated against it successfully. Still,
it is an exact public ID changing: a scaffolded app or downstream tool that pinned the old string
should move to `module-facts.v2.json` and repin. The same applies to the sibling `page`,
`dataTable`, and `crudForm` formulas. The legacy sidecar keeps the old strings during the bridge.

**2. One published `mode` value changes: `section:auth.login.form` moves `replace` → `wrapper`.**
The component-override reader used to discriminate `mode` on an `entry.props` property that the
`ComponentOverride` union has no member for; together with the other reader fixes in this change it
now discriminates on the union's real members (`wrapper` / `propsTransform` / `replacement`).
Measured across a 55-module corpus, `section:auth.login.form` (enterprise `security`) is the only
leaf whose value changes in v2; every other contribution keeps the mode it published. `wrapper` is
what that entry has always done at runtime — the v1 fact sheet was wrong, not the module. The v1
sidecar continues to publish `replace` during the bridge.

**3. Recovered injection-table contributions (additive).** The extractor silently dropped every
string-form and single-object-form slot declaration, hiding twelve real contributions across six
modules — `integrations` published none at all. Those contributions appear in v2. This is additive:
no previously published ID disappears or changes. The v1 sidecar preserves its published arrays;
the generated-facts JSON budget was raised 3.50MB → 3.56MB to hold the corrected projection.

**4. `EntityExtension` joins derive irregular plurals through `pluralizeBaseName`.**
`packages/shared/src/lib/query/engine.ts` derived an extension's physical table by appending an
`s` to the entity segment, while the same file already used `pluralizeBaseName` for every other
table-name fallback. Any third-party extension whose entity segment ends in `y` therefore joined
a table that does not exist: `foo:company` derived `companys`. It now derives `companies`.

**Action for module authors:** this is a runtime behavior change in the shared query engine. If
you worked around the old derivation by adding a `y`-ending entity's real table under
`EntityExtension.table`, that declaration is now redundant but still honored — an explicit
`table` always wins, so nothing breaks either way. Keep `table` for plurals no guesser can win
(`person` → `people`) and for any entity whose `@Entity({ tableName })` simply does not match the
derived name. Behavior is unchanged for every entity segment that does not end in `y`.

**Type-surface note (#4897).** `ExtractAllModuleFactsResult`
(`packages/cli/src/lib/generators/module-facts.ts`) gains optional
`unresolvedFirstPartyTargets?: string[]` and `factCoverage?: ModuleFactCoverageFamily[]` fields.
The implementation always populates both, while optionality preserves source compatibility for
existing constructors, mocks, and wrappers. `ListConfig.csv` (`packages/shared/src/lib/crud/factory.ts`) widens
in the other direction and needs no action: `headers` accepts a function in addition to
`string[]`, and `row` gains a second `ctx` parameter, so every existing `(item) => …`
implementation stays assignable.


### Settings sections are identified by their untranslated group id (#4843)

`buildSettingsSections` used to identify each settings section by slugging the **rendered** group label, so `SettingsSection.id` was locale-dependent — `module-configs` in one deployment, `konfiguracja-modu` in another. Sections now carry the untranslated group id instead: the `pageGroupKey` a settings page declares (for example `settings.sections.moduleConfigs`), falling back to its raw `pageGroup` label when it declares no key. This matches how the main sidebar already identifies its nav groups, and it is what makes the ordering in `settingsSectionOrder` locale-independent.

The shape of `SettingsSection` and of `BackendChromePayload.settingsSections` is unchanged; only the **value** of the `id` field changes.

**Action for module authors injecting settings menu items:** an injected `menuItems[].groupId` must equal the target section's group id, not a slug of its label. The documented convention already used this form (`groupId: 'example.nav.group'`), so widgets that followed it keep working — and in fact begin resolving reliably in non-English deployments for the first time. A widget that hard-coded a label slug such as `groupId: 'module-configs'` no longer matches its section and instead creates a section of its own; change it to `groupId: 'settings.sections.moduleConfigs'`.

**Action for callers of `buildSettingsSections`:** the `sectionOrder` parameter should now be keyed by group id. Maps keyed by the old label slugs still resolve through a deprecated compatibility lookup and will keep working for at least one minor release, but they only ever matched English deployments, so rekeying is the actual fix.

### Bounded public webhook request bodies

Public webhook receivers now stop reading once the applicable byte ceiling is exceeded and return `413` before signature verification or downstream work. `OM_WEBHOOK_MAX_BODY_BYTES` configures the globally bounded generic, shipping, and communication-channel receivers and defaults to 1 MiB. InboxOps inherits that setting when present, supports `INBOX_OPS_WEBHOOK_MAX_BODY_BYTES` as a source-specific override, and otherwise keeps its historical 2 MiB limit. Payment gateway handlers preserve their existing body reads unless their `registerWebhookHandler(...)` options opt into `maxBodyBytes`; the value must be a positive safe integer no greater than 1 MiB.

**Action for existing deployments:** set the environment values to ceilings accepted by every affected provider, and align any reverse-proxy body limit with the application limit on the same webhook paths. Existing payment gateway providers require no change; add `maxBodyBytes` only after verifying the provider's documented maximum and boundary behavior.

### Standalone response security headers (#4042)

Fresh applications generated by `create-mercato-app` now include the same response security headers as the monorepo app: CSP, strict referrer handling, MIME-sniffing protection, same-origin framing, and a restrictive sandbox CSP for attachment downloads. The default CSP retains the Stripe script and frame origins required by the bundled payment integration.

**Action for existing standalone apps:** template files are not overwritten during package upgrades. Copy the `contentSecurityPolicy` constant and `headers()` configuration from the latest [`packages/create-app/template/next.config.ts`](packages/create-app/template/next.config.ts) into the app's `next.config.ts`, merging them with any app-owned rules. If a custom provider needs another script, frame, image, or connection origin, add only that exact origin to the matching CSP directive. Do not remove or weaken the `/api/attachments/file/:path*` sandbox rule. Validate each browser-based integration after adopting the baseline.

This is an opt-in security hardening step for existing apps and the default for newly scaffolded apps. It does not change Open Mercato API, event, DI, ACL, or database contracts.

### Staff timesheet backend pages moved to `/backend/staff/time-tracking/*`

The staff timesheets screens move out of the `Employees` sidebar group into a new `Time tracking` group (`pageGroupKey: 'staff.time_tracking.nav.group'`), and their page routes move with them. The `Employees` group keeps every HR page it had (team members, teams, team roles, leave requests, availability, job history) at its existing paths.

Every old path answers **308 Permanent Redirect** to its new equivalent:

| Old path | New path |
|---|---|
| `/backend/staff/timesheets` | `/backend/staff/time-tracking/timesheet` |
| `/backend/staff/timesheets/projects` | `/backend/staff/time-tracking/projects` |
| `/backend/staff/timesheets/projects/create` | `/backend/staff/time-tracking/projects/create` |
| `/backend/staff/timesheets/projects/{id}` | `/backend/staff/time-tracking/projects/{id}` |
| `/backend/staff/timesheets/projects/{id}/edit` | `/backend/staff/time-tracking/projects/{id}/edit` |

The redirects are retained for **at least one minor release** per [`BACKWARD_COMPATIBILITY.md`](BACKWARD_COMPATIBILITY.md), so bookmarks, saved deep links and injected menu items keep resolving in the meantime.

**Nothing else about the module moved.** API routes stay under `/api/staff/timesheets/**`, ACL feature ids stay in the `staff.timesheets.*` namespace (they are FROZEN), and the `staff_time_*` tables are untouched. Only page routes and the sidebar group changed.

**Action for module authors:** update any hard-coded `/backend/staff/timesheets*` href, `resolveUrl`, injected menu item, or Playwright `page.goto(...)` to the new path rather than relying on the redirect. If your module injects widgets into the timesheet pages, note that the admin-page spot ids are derived from the pathname — `admin.page:/backend/staff/timesheets:before` becomes `admin.page:/backend/staff/time-tracking/timesheet:before`, and the projects spots follow the same rename.

### `staff_time_entries.notes` is also exposed as `description`

The free-text note on a time entry gains a second, additive name. `POST`/`PUT /api/staff/timesheets/time-entries` accept the value under **either** `notes` (the historical key, unchanged) or `description` (the name the time tracking UI, task drawer and customer reports use), and list/detail responses return **both** keys carrying the same value. When a request supplies both, `description` wins.

The database column is still `notes` — this is a request/response alias, not a schema change, and no migration is involved.

Both keys are accepted and returned for **at least one minor release**. `notes` is not scheduled for removal in this window, but new code should read and write `description`.

**Action for API consumers:** none required. Consumers that build request bodies dynamically should send exactly one of the two keys rather than relying on the precedence rule.

### The unique constraint on `onboarding_requests.email` is dropped (#4514)

`onboarding_requests.email` has held system-scoped AES-256-GCM ciphertext since #4160, and every write uses a fresh random IV, so two rows for the same address never store the same value. The `onboarding_requests_email_unique` constraint left over from the plaintext era could therefore never fire. It is now dropped, leaving `onboarding_requests_email_hash_unique` as the single deduplication contract — the one the platform has actually enforced since #4160, through `hashForLookup`/`lookupHashCandidates`. The same migration adds a non-unique `onboarding_requests_email_idx` in its place, because the resubmission lookup still has a legacy `(email = input AND email_hash IS NULL)` arm and Postgres can only combine an `OR` through a bitmap when every arm is indexable — without a replacement index the whole disjunction, hash arm included, would fall back to a sequential scan.

**Action for module authors:** none, unless you write to `onboarding_requests` directly. Deduplicating a signup request means matching `email_hash`, never `email`; code that already does that is unaffected. The one pattern that changes behavior is an upsert declaring `ON CONFLICT (email)` — Postgres requires a unique index for that inference, so such a statement now raises an error instead of silently never conflicting. Rewrite it against `email_hash`. Nothing else changes: no column, table, type, or API is renamed or removed, and every insert or update accepted before is still accepted.

### `GET /api/attachments` serves an empty page past the end instead of clamping (#5299)

The record-scoped attachments list was the only paged endpoint that clamped a requested page down to the last existing page — both for the database offset it used and for the `page` value it echoed back. Asking for page 7 of a 3-page result returned page 3's items labelled `page: 3`. It now behaves like every other query-engine-backed list: the offset is `(page - 1) * pageSize` unclamped, so a page past the end returns an empty `items` array, and `page` echoes exactly what was requested.

**Action for API consumers:** none, unless you relied on the clamp. The route, method, and response shape are unchanged — `items`, `total`, `page`, `pageSize`, and `totalPages` are all still returned, and `page` is still an integer of at least `1`. Two patterns are worth checking. A loop that pages while the returned page is full previously never terminated on this endpoint and now does, which is the point of the change. A caller that used a deliberately large page number as a shorthand for "give me the last page" now receives an empty page instead, and must compute the last page from `totalPages` itself.

**For module authors:** a client-side workaround that treated an echoed page lower than the requested one as the end of the list — the pattern `AttachmentsSection` adopted in #5274 — remains correct; it simply never triggers now. You can drop it when convenient, but nothing forces you to.
### `loadSidebarPreference` is deprecated in favour of `findSidebarPreference`

`loadSidebarPreference(em, scope)` from `@open-mercato/core/modules/auth/services/sidebarPreferencesService` returns a normalized *default* settings object (`hiddenItems: []`, `groupOrder: []`, …) for a user with no `UserSidebarPreference` row, which makes "no saved preference" indistinguishable from "a preference that happens to be empty". Its own callers were written for the former: the backend chrome layers role defaults beneath the user layout and guards the user pass with `userPreference ? … : baseForUser`, an else-branch that could never run. Since applying a preference **overwrites** each item's `hidden` flag rather than OR-ing it, the empty user pass silently erased every role-level hide and the role group order on each render.

The fix is a new function rather than a changed return type, so nothing breaks for existing callers:

- **`findSidebarPreference(em, scope)`** — new. Returns `Promise<SidebarPreferencesSettings | null>`, with `null` meaning "no saved preference". Both internal call sites now use it.
- **`loadSidebarPreference(em, scope)`** — unchanged behaviour and unchanged `Promise<SidebarPreferencesSettings>` return type, now marked `@deprecated`. Slated for removal in **0.9.0**.

**Action for module authors:** migrate to `findSidebarPreference` and handle `null`. The empty settings object the deprecated function returns for an absent row is fabricated, never persisted — code that reads `settings.hiddenItems` straight off it is reading a value no user has chosen, and feeding that result back into `applySidebarPreference` erases any role layer underneath. If you genuinely want the old defaults, `(await findSidebarPreference(em, scope)) ?? normalizeSidebarSettings(null)` reproduces them exactly. A saved row returns normalized settings from both functions, so a user who has customised their sidebar is unaffected either way.

## 0.6.6 → 0.6.7 (2026-08-05)

### CLI bundling: local `*.client` dynamic imports are replaced by an inert stub (#4623)

The CLI loads its module registry by bundling app-module sources with esbuild. Because esbuild inlines dynamic imports into the single output file and hoists the imported file's static imports to the top, a dashboard widget doing `lazyDashboardWidget(() => import('./widget.client'))` pulled its browser-only dependencies into every CLI start — and a wrapper such as `@open-mercato/ui/backend/charts` then failed on `next/dynamic`, a bare specifier Node's ESM resolver cannot resolve outside a bundler. The symptom was that every CLI entry point, `yarn dev` included, died with `Cannot find module '.../node_modules/next/dynamic'`.

The CLI bundler now resolves **dynamic** imports of local (`./`, `../`, `@/`) `*.client` modules to an inert stub whose default export throws if it is ever called. The owning `widget.ts` stays importable in Node, so `loadAllWidgets()` can keep reading widget metadata when seeding dashboards, while the browser-only subgraph never enters the bundle.

Scope limits worth knowing:

- **Only dynamic imports are rewritten.** A static `import X from './widget.client'` is left to the bundler exactly as before. This is deliberate: a static import may request named bindings the stub cannot provide, and esbuild rejects those with `No matching export`, which would fail the whole CLI bundle — the same breakage class this change removes.
- **Only local specifiers are rewritten.** Package-provided client modules (`@open-mercato/...`) are already marked external by the CLI bundler and are untouched.
- Server-side helpers that merely follow a `*.client.ts` naming convention are unaffected as long as they are imported statically.

**Action for downstream:** none for modules that already follow the documented dashboard-widget convention. If one of your dashboard widgets reaches its browser component through a *static* import in `widget.ts`, switch it to `lazyDashboardWidget(() => import('./widget.client'))` — that is what makes the CLI bundle safe. If you dynamically `import()` a server-side module whose name ends in `.client`, rename it or import it statically; a dynamic import of such a path now resolves to the stub and throws `[internal] Client-only module … is not available in the CLI runtime` when called.

---

### Events worker dispatches through the DI event bus instead of the CLI-only module registry

The events worker used to build its own subscriber map from `getCliModules()` - a registry populated **only** by `registerCliModules()` inside the `mercato` bin. Any worker started another way (a custom entrypoint, an in-process runner, a container whose command bypasses the CLI) resolved zero subscribers, returned early, and marked the job **completed**: no error, no log. Because default-on single-delivery had already skipped those subscribers inline, the side effect vanished - taking every wildcard `event: '*'` persistent subscriber with it (outbound webhooks, workflow event triggers, business-rule CRUD triggers).

The worker now resolves `eventBus` from its per-job DI container and calls the new `EventBus.dispatchQueued(event, payload, options, resolve)`, passing its own `ctx.resolve` as the last argument so subscribers bind to the container that job runs in. The bus owns subscriber selection for both halves of single-delivery, so they cannot disagree. `packages/cli`-launched workers are unaffected: `mercato queue worker` already bootstraps the app module registry (`registerModules`) before the CLI one, from the same array.

Two related changes:

- **The worker fails loudly instead of silently.** If `eventBus` cannot be resolved (or predates `dispatchQueued`), `handle()` throws. The job retries and dead-letters with an actionable message rather than disappearing.
- **Turning single-delivery off no longer dual-dispatches.** The producer stamps the queued job `persistentDeliveredInline: true` when it delivered inline, and the worker skips such jobs, so `OM_EVENTS_SINGLE_DELIVERY=false` now means inline-only rather than inline *and* worker. Retry is preserved: the stamp is only written when every persistent subscriber succeeded inline, so a handler that threw leaves the job unstamped and the worker runs it with the queue's retry and dead-lettering. Note that a retried job re-runs the persistent subscribers that already succeeded inline, which is why persistent subscribers must be idempotent (`packages/events/AGENTS.md`).
- **The worker dispatches persistent subscribers only.** It used to select by exact event name and run *every* subscriber registered under it. That difference is invisible on the normal path - with single-delivery on, ephemeral subscribers have already run inline - but one combination changes: an enqueue-only emit (`{ persistent: true, deliverInline: false }`) with `OM_EVENTS_SINGLE_DELIVERY=false` skips inline delivery entirely, so an *ephemeral* subscriber registered on that exact event name no longer runs at all. `packages/events/AGENTS.md` already restricts enqueue-only to events whose subscribers are all `persistent: true`, so a conforming caller is unaffected; if you carry that combination, mark the subscriber `persistent: true` or drop `deliverInline: false`.

**Action for downstream:** none for delivery semantics - `OM_EVENTS_SINGLE_DELIVERY` is read exactly as before. Custom `EventBus` implementations must add `dispatchQueued`; the worker's exported `clearListenerCache()` is now a deprecated no-op and will be removed in a later release. If you carry a local patch swapping the worker's `getCliModules()` for `getModules()`, remove it - `patch-package` will fail to apply against this release.

### Normalized inbound message timestamps may be null

`NormalizedInboundMessage.timestamp` keeps its existing name but now has type `Date | null`. Channel adapters should return the best meaningful message timestamp available from the provider and return `null` when no such value exists. They must not substitute local normalization time.

Existing adapters that always return `Date` remain valid. Consumers of normalized inbound messages must handle `null` explicitly. Gmail and IMAP preserve the current provider receipt-time precedence (#6095), then use a valid MIME `Date` no more than one day ahead, then a legacy fallback, and finally `null`. Internal inbound compose preserves an explicit null `sentAt`; ordinary composed messages that omit it still receive the current send time. Public requests cannot set this server-owned field.

Adapters may additionally return the optional `NormalizedInboundMessage.providerTimestamp` when the provider exposes a distinct native transport or storage time. The communication hub persists that value in `ExternalMessage.providerTimestamp`; it never reclassifies the canonical `timestamp` as provider-native time. Gmail and IMAP populate this field from `internalDate` and `INTERNALDATE`, respectively. See `.ai/specs/2026-08-21-normalized-inbound-message-timestamp-contract.md` for the provenance and compatibility contract.

`ThreadMatchInput.receivedAt` is deprecated and ignored by the matcher, but remains available as an optional field for backward compatibility. Callers may remove it immediately; the field will remain for at least one minor release before removal under the standard deprecation protocol.

### Query index reindex now fails when a batch loses records

`upsertIndexBatch` used to swallow every write error: the bulk `INSERT … ON CONFLICT` had a bare `catch`, and the per-row fallback ran inside a transaction whose per-row `catch` could not actually recover — in Postgres a failed statement aborts the transaction, and `COMMIT` on an aborted transaction returns a `ROLLBACK` tag without raising. A single bad record therefore discarded its entire batch (up to 500 rows) while the reindex job still credited the coverage counters and finished green, and the subsequent orphan purge then deleted the pre-existing index rows for those records.

Three behavior changes follow:

- `upsertIndexBatch` returns `UpsertIndexBatchResult` (`{ attempted, written, failedRecordIds, searchTokenFailures }`) instead of `void`, and the per-row fallback no longer runs in a transaction, so one bad row can no longer discard its siblings. It still never throws on a partial write — callers reconcile via the result (`assertIndexBatchWritesLanded`).
- A reindex that loses records now **throws** `QueryIndexBatchWriteError` after finishing its batches and refreshing the coverage snapshot. The queue job fails, `indexer_error_logs` gets a row per failed record (capped at 50 per batch), and the CLI exits non-zero.
- A failed document encryption is treated as a failed row rather than being indexed in plaintext, and the orphan purge excludes records the run failed to write so their existing index rows survive.

`isUniqueViolation` now lives at `@open-mercato/shared/lib/db/pg-errors`. The previous `@open-mercato/core/modules/communication_channels/lib/pg-errors` import remains available as a deprecated re-export for this release; downstream modules should move to the shared path.

**Action for downstream:** none required for callers that ignore the return value — `Promise<void>` → `Promise<UpsertIndexBatchResult>` is assignment-compatible. Expect previously-green reindex jobs to start failing where they were silently dropping records; the failures are pre-existing data loss becoming visible, not new breakage. Custom `encryptDoc`/`decryptDoc` callbacks passed to `upsertIndexBatch` should no longer swallow their own errors, or the new accounting cannot see them.

### MFA self-service management now requires `security.mfa.manage` (#3855)

Regenerating recovery codes and removing an MFA method now require `security.mfa.manage`. Starting or confirming an MFA provider requires the same feature during ordinary self-service use, but remains available to a tenant user who is actively compelled to enroll by an MFA enforcement policy. If enforcement verification is unavailable and backend navigation fails closed to enrollment, provider setup and confirmation stay available as the recovery path instead of turning the redirect into a lockout.

New tenants grant `security.mfa.manage` to the default `employee` role so ordinary users retain voluntary MFA management outside an enforcement flow.

**Action for existing tenants:** synchronize role ACLs after deployment, then restart application instances so their in-process ACL caches load the new grant:

```bash
yarn mercato auth sync-role-acls
```

Tenant-created roles are not modified by this command. A role deliberately denied `security.mfa.manage` cannot manage recovery codes, remove methods, or start voluntary enrollment, but an actively enforced non-compliant user can still complete provider enrollment and escape the enforcement redirect.

### Workflows: `UPDATE_ENTITY` commands now need a tenant to switch them on

**Who is affected:** any module that calls `registerWorkflowSafeCommands`.

`UPDATE_ENTITY` used to run any command present in the code-declared catalogue.
It now also requires the command to be **enabled for the tenant** — a tick-box
list at *Settings → Module Configs → Workflow Commands*, stored as one
tenant-scoped `module_configs` row (`workflows` /
`update_entity_enabled_commands`). The command's declared `requiredFeatures` are
still checked against the acting user, unchanged.

A tenant that has never saved the setting resolves to the declarations carrying
the new **`defaultEnabled: true`** grandfather clause. In the platform's own
modules that is `sales.orders.update` alone, so nothing changes for a stock
install.

**Action required for third-party modules:** a command you registered before
this release is a *candidate* from now on and is **off until an administrator
ticks it**. If yours was already reachable and you need it to keep running
without a settings change, add the flag:

```diff
 registerWorkflowSafeCommands([
-  { commandId: 'wms.stock.update', requiredFeatures: ['wms.stock.manage'] },
+  { commandId: 'wms.stock.update', requiredFeatures: ['wms.stock.manage'], defaultEnabled: true },
 ])
```

Otherwise do nothing: the command appears in the settings page and in the
authoring picker (marked unavailable, with the remedy) and starts working the
moment it is ticked. **Do not** set `defaultEnabled` on a command you are
declaring for the first time — it hands your module the tenant's decision.

`WorkflowSafeCommandDefinition` also gains an optional `labelKey` (an i18n key
resolved from your own module's locale files) used to name the command in the
settings page and the picker. Both new fields are optional and additive.

`GET /api/workflows/commands` gains `enabled`, `defaultEnabled` and `labelKey`
on each item; `commandId` and `requiredFeatures` are unchanged.

Details: [`apps/docs/docs/framework/workflows/entity-updates.mdx`](apps/docs/docs/framework/workflows/entity-updates.mdx).


### Workflows: existing tolerated-failure runs will start reporting `partial_failure`

**Who is affected:** anyone running workflow definitions that set
`continueOnActivityFailure: true` on a transition, or an `errorDirective` of
`continueWithFallback` on a step — and anyone reading the per-definition KPI
rollup or the failure queue.

`WorkflowInstance` gains an additive, nullable `outcome` column: the run's
**verdict** (`success`, `success_with_warnings`, `partial_failure`, `failure`,
`cancelled`, `compensated`) alongside its unchanged lifecycle `status`. A run
that reached END while tolerating at least one activity or step failure is now
written `status: 'COMPLETED', outcome: 'partial_failure'`.

**This is a reporting change, not a behaviour change.** Nothing runs
differently: the same steps execute, the same routes are taken, the same
`status` is written. Runs that used to look healthy will start looking degraded,
because they always were. Expect the KPI success rate of any workflow relying on
tolerated failures to drop the day this ships — that drop is the previously
hidden truth, not a regression.

What to do:

- `status` is untouched, so no filter, subscriber or integration needs changing.
- `outcome` is `null` on every pre-upgrade row, meaning *"ran before outcomes
  existed"*. Nothing is backfilled; do not read `null` as `success`.
- The KPI rollup reports `runsPartialFailure` as its own number and excludes it
  from `successRate`. The key is `.optional()` in
  `workflowDefinitionMetricsSchema`, so pre-upgrade rollup rows still parse —
  treat a missing key as "this rollup has nothing to say", never as zero.
- `partial_failure` is **not** retryable as a whole run (it reached END; a
  retry would re-run the parts that succeeded). Recover with rerun-from-step on
  the specific failed step.

Full mechanism: [`apps/docs/docs/framework/workflows/run-outcomes.mdx`](apps/docs/docs/framework/workflows/run-outcomes.mdx).

### Workflows: compensated runs finally get a terminal timestamp — and enter the KPIs

**Who is affected:** anyone reading the per-definition KPI rollup for a workflow
that uses compensation.

`compensation-handler` flipped the instance status to `COMPENSATED` (or back to
`FAILED` on a partial compensation) and `completeWorkflow` returned before its
own `completedAt` assignment, so a compensated run had **no terminal timestamp
at all**: it could be attributed to no KPI time window and its duration was
unmeasurable. `COMPENSATED` was excluded from `WORKFLOW_TERMINAL_STATUSES` for
exactly that reason.

The run-outcome write now stamps `completedAt` on those paths, `COMPENSATED`
joins the terminal statuses, and the rollup reports `runsCompensated` (also
`.optional()` in the schema). Expect compensated runs to start appearing in
`runsTerminal` and in the duration percentiles, which will move both. Runs
compensated **before** this ships keep their null timestamp and stay out of
every window — nothing is backfilled.

### Workflows: a tolerated step failure is now recorded as FAILED

**Who is affected:** anyone reading `StepInstance` rows or `STEP_FAILED` events
directly.

`handleAutomatedStep` reports a failed sync activity as `{ status: 'FAILED' }`
instead of throwing, so `executeStep`'s catch never ran: the step row stayed
`ACTIVE` for ever and no `STEP_FAILED` event was logged. Both are now written on
that path too. A run that previously showed a permanently `ACTIVE` step will
show a terminal `FAILED` one, and one additional `STEP_FAILED` event per
tolerated failure appears in the audit log.

This also means `POST /api/workflows/instances/[id]/rerun-step` now **accepts**
such a step; it previously refused it with 409 `WORKFLOW_STEP_STILL_PARKED`.

### Workflows: `MobileMetadataSheet` is deprecated

**Who is affected:** anyone importing `MobileMetadataSheet` from
`@open-mercato/core/modules/workflows/components/mobile/MobileMetadataSheet`.

The Studio's definition metadata moved from an inline band above the canvas into a wide
right-side drawer, `components/DefinitionMetadataDrawer.tsx`, and the mobile editor now
renders the same component. `MobileMetadataSheet` was a second, divergent copy of the same
form that never gained the fields the desktop one did — `contextSchema`, the interpolation
mode and the definition-level error handler were simply not editable on mobile.

It is still exported and still works; it has no call site left in the module and will be
removed one minor after this note. Migrate to `DefinitionMetadataDrawer`, which takes
`{ open, onOpenChange, definitionId, readOnly, metadata, handlers, errorHandlerStepOptions,
onSave, isSaving }`.

`WorkflowMetadataState` / `WorkflowMetadataHandlers` gained **optional** `contextSchema`,
`interpolation` and `errorHandler` members. Existing objects keep type-checking; a caller
that omits them gets a drawer without those sections.

### Workflows: task visibility is now assignment + entity access (security-semantics change)

**Who is affected:** every tenant with workflow user tasks. **This change is ON by default.**

Until this release, any user holding `workflows.tasks.view` could list and read **every** user task in their organization — including other people's work and agent-disposition rows carrying proposal payloads — and any user holding `workflows.tasks.complete` could complete **anyone's** task. As of this release (spec `.ai/specs/2026-07-26-workflows-ux-redesign.md` §6.4), a task is visible and actionable only to a principal who

1. is the assignee, holds the task's claim, or holds one of its assigned roles — **and**
2. passes an access check on every entity the task is bound to (entity-**type** view feature plus tenant/organization scope; there is no record-level ACL in the platform and this change does not add one).

**This is a security-semantics change to an already-shipped, STABLE API surface, and `BACKWARD_COMPATIBILITY.md` has no rule covering that case.** It is not claimed to be covered by one. It ships as an intentional, documented behavior change with the full package: a spec section, this entry, an opt-out bridge that satisfies the deprecation protocol's "keep the old behavior alongside the new one for at least one minor version", and a dedicated security review (`.ai/runs/2026-07-28-workflows-task-visibility/SECURITY-REVIEW.md`) that was a release precondition. Proposing a 14th contract-surface category for route authorization semantics is itself a contract change and is raised separately, not merged here.

**What a deploying tenant will observe change**

| Population | Before | After |
|---|---|---|
| `admin` (`workflows.*`) and superadmins | see all tasks | **unchanged** — the wildcard matches the three new features |
| An employee who is an assignee or role-queue member | saw every task in the organization | **sees only their own work and their role queues.** This is the headline change and the one your support inbox will hear about. |
| An employee assigned nothing | saw every task in the organization | **sees an empty inbox** |
| Anyone completing someone else's task | possible | **refused** (`409 TASK_ASSIGNED_TO_ANOTHER_USER`) |
| Anyone claiming a role queue they do not belong to | possible | **refused** |
| A task with no assignee, no claim and no role queue | anyone with `workflows.tasks.complete` could finish it | **nobody can finish it** — `403 TASK_NOT_ACTIONABLE`; reassign it first |
| A cross-tenant task id on claim | mutated the foreign row, then failed | **404, with no write** |
| Agent-disposition tasks | visible to `workflows.tasks.view` holders | visible to `agent_orchestrator.proposals.view` holders (seeded on `admin`/`employee`/`operator`/`engineer`) |
| A notification deep link to your own task | worked | **works** — single-task read is relationship-based |
| Rows written before entity bindings existed (zero bindings) | — | the entity gate is a **no-op** for them; only the assignment gate applies |

**What you need to do**

- **Nothing, if you use the seeded roles.** `admin` holds `workflows.*`, which matches the three new administration features automatically; `employee` keeps its own work.
- **Grant `workflows.tasks.view_all`** to any role whose members must see other people's tasks (supervisors, support).
- **Grant `workflows.tasks.reassign`** to roles that move work between people. This is now the only supported way to act on someone else's task: an administrator with `view_all` can *see* a task but not complete it — they reassign it to themselves first, with a reason, and the move is audited (`reassigned_by` / `reassigned_at` / `reassign_reason` plus a `USER_TASK_REASSIGNED` workflow event).
- **Grant `workflows.tasks.manage`** for force-unclaim, cancel, bulk operations and the tenant setting below.
- **Then run `yarn mercato auth sync-role-acls`.** New tenants get the grants from `setup.ts`; **existing tenants receive nothing until this command runs.** Treat it as a required deploy step for this release.
- **Check any custom role that receives task assignments** still holds `workflows.view_tasks` (the pages) and `workflows.tasks.view` (the API). Both are in the seeded `employee` grant; a hand-built role may be missing them.

**New ACL features (additive):** `workflows.tasks.view_all`, `workflows.tasks.reassign`, `workflows.tasks.manage`. **No feature id was renamed or removed.** `workflows.tasks.view` is now the dependency root of all three — it admits you to the task API, and the visibility rule decides which rows you get. `workflows.tasks.claim` / `.complete` stay on their routes (a deliberate deviation from the spec's ACL-appendix sentence, which proposed dropping them: removing them would strand two FROZEN ids that no route consults, and the sentence's purpose — portal parity — is served by the new `portal.tasks.*` features instead). Holding `.complete` no longer completes anyone else's task, which is the narrowing §6.4 actually asks for.

**Escape hatch (temporary).** Set the tenant setting `task_permissions_business_context` to `false` (module `workflows`; `PUT /api/workflows/task-settings`, requires `workflows.tasks.manage`) to restore the **read** filter you had before. It restores reads only: completing someone else's task, claiming a queue you do not belong to, and cross-tenant access remain refused, and the portal task routes ignore the setting entirely. A settings read that fails defaults to the **new** model, never the permissive one. **The flag is a migration aid and is removed one minor release from now.**

**New API routes, none removed, no response field dropped.** `POST /api/workflows/tasks/[id]/reassign`, `GET`/`PUT /api/workflows/task-settings`, and the portal trio `GET /api/workflows/portal/tasks`, `GET …/[id]`, `POST …/[id]/complete`. `serializeUserTask` gains `assigneeKind` and `entityTypes` and remains a strict superset.

**New portal surface.** Portal principals can now be task assignees and act on their own bound tasks, through the new customer features `portal.tasks.view` / `portal.tasks.complete`. Two caveats:

- **Existing tenants need one command.** `setup.ts` `defaultCustomerRoleFeatures` is merged into seeded customer roles during *tenant setup* only, so run `yarn mercato customer_accounts sync-customer-role-acls [--tenant <id>]` — the customer-role counterpart of `auth sync-role-acls`. It is idempotent, additive (never revokes a hand-added feature), wildcard-aware (a role holding `portal.*` gains nothing redundant), and never creates roles.
- `CustomerRbacService` caches ACLs for **five minutes**, so a fresh grant is not immediately visible to a signed-in portal user.

The backoffice task routes were **not** loosened for portal principals — a portal session still gets 401/403 there — and a portal task with **no** entity binding is visible to nobody by design (on the portal the binding to your own record *is* the authorization; on the backoffice an absent binding passes vacuously, which is what keeps the pre-existing task corpus readable). Authoring a portal task currently means setting `userTaskConfig.assigneeKind: "customer"` in the Studio's **Code view** — there is no inspector picker yet.

**New event id (additive):** `workflows.task.portal_assigned`, `portalBroadcast: true`, carrying `{ taskId, recipientUserId, tenantId, organizationId }` and nothing else. It is deliberately a separate event rather than `portalBroadcast` on `workflows.task.assigned`: the portal SSE bridge narrows to one recipient only when the payload carries `recipientUserId`, which `workflows.task.assigned` does not — broadcasting it would have leaked task names and entity bindings across customers.

**Schema (additive) — migration `Migration20260728163001_workflows`.** `user_tasks.assignee_kind varchar(20) NOT NULL DEFAULT 'user'` discriminates a backoffice user id from a portal principal id in `assigned_to` (existing rows backfill to `'user'`), and `user_tasks.entity_types text[]` (nullable, **GIN**-indexed) denormalizes the bound entity types so the visibility rule is a `WHERE` rather than a post-filter that would make `pagination.total` lie. No column was renamed or removed. *(The generator emitted a btree for `entity_types`; the migration writes the GIN index by hand, as `workflow_definitions_definition_gin_idx` already does.)*

**Bugs fixed in the same release, previously exploitable:** claiming a task belonging to another tenant wrote to that tenant's row before failing; completing did not check the assignee; claiming did not check that the caller held one of the task's assigned roles.

**Known limits, stated rather than implied.** Role queues still match on role **names**, not ids — names are server-derived so they are not client-spoofable, but they are tenant-mutable, and renaming a role silently orphans assignments authored against the old name. Entity access is entity-**type** access plus scope: there is no per-record check. The backoffice task page still renders the Complete button for a `view_all` administrator (the detail response carries no `canComplete`) and has no reassign control — the refusal is enforced server-side, but the UI currently offers an action it cannot perform. All four are recorded in the security review with follow-ups.

Full model, including the fail-closed rules and the 404-vs-403 policy: [`apps/docs/docs/framework/workflows/task-visibility.mdx`](apps/docs/docs/framework/workflows/task-visibility.mdx).

### Workflows UX Phase 4a: task inspector, Work Inbox, deadlines and task notifications

Phase 4a makes workflow user tasks workable end to end (`.ai/specs/2026-07-26-workflows-ux-redesign.md` §6.1–§6.3, §2.3): a real task inspector, a Work Inbox assembled from registered sources rather than a single-table list, entity context where the work is, deadlines that actually fire, and notifications that are actually sent. The inbox is a **projection** over the existing `user_tasks` rows — no new table, no data migration.

**Four behavior changes to read before upgrading.** Each is a bug fix, and each changes what a definition you already authored does:

1. **Role assignment now persists.** `userTaskConfigSchema` did not declare `assignedToRoles`, `formKey` or `allowedActions`. The editor wrote them and the engine read them, but zod strips undeclared keys and the definitions POST/PUT persist the *parsed* value — so role assignment authored in the Studio was **silently discarded on every save**, and the task came out queued to nobody. It is now declared and survives the round trip. *Action:* definitions saved before this release may have lost their role queue. Re-open any USER_TASK step that should be role-queued, re-pick the roles, and save.
2. **`PT30M` now means thirty minutes.** The task deadline used a naive duration parser that turned any `PT…`-style value into roughly a day. Durations now go through the module's shared ISO 8601 duration utility. *Action:* review `slaDuration` / `deadline` values on existing definitions — tasks that appeared to have a day now have the deadline that was actually written.
3. **Task assignment notifications now fire at all.** `workflows.task.assigned` was declared and subscribed but never emitted, its deep link pointed at a route that did not exist, and role-assigned tasks notified nobody. Assignees — including everyone in a role queue — now receive an in-app notification per created task. *Action:* expect notification volume where there was none. Two more notification types ship alongside it (below).
4. **A variable pill in a task title or instructions now interpolates.** A step name containing a resolvable `{{context.*}}` value is filled in at task creation where it previously persisted verbatim. Pill-free configs are byte-identical.

What else changed, and what you need to do:

- **`/backend/tasks` is now a bridge route, not a deletion.** It forwards to `/backend/work-inbox`, keeps its `page.meta.ts` RBAC guard (`workflows.view_tasks`), and only gains `navHidden` so the sidebar lists the inbox once. It stays in place for **at least one minor release**. **Task detail urls are untouched** — `/backend/tasks/<id>` still resolves and is still where a task is completed.
- **The DataTable id is unchanged: `workflows.tasks.list`.** Every `data-table:workflows.tasks.list:*` widget you inject — columns, row actions, bulk actions, filters — keeps firing on the new page, and a work-inbox row is a strict superset of the row the task list emitted, so a row action reading `proposalId`, `taskName`, `dueDate` or any other task field keeps working with no change.
- **New API routes, none removed.** `GET /api/workflows/work-inbox` (merged, filtered by kind/module/entityType/role/priority/status/overdue/myWork, ordered by priority → due date → age, `limit` capped at 100), `POST /api/workflows/work-inbox/next` (claim-next) and `POST /api/workflows/tasks/[id]/unclaim` (release a claim). **`GET /api/workflows/tasks` is unchanged** and keeps its full response shape.
- **New extension point: `WorkInboxSourceProvider`.** A module contributes work items to the inbox by calling `registerWorkInboxSources([{ moduleId, sources }])` from its own `di.ts` (`@open-mercato/core/modules/workflows/lib/work-inbox/provider`). Registration merges by module id, so order between modules does not matter, and a module that registers nothing simply contributes nothing — the inbox degrades to workflow tasks with no error. A provider whose `list()` throws is reported in the response's `meta.degradedKinds` instead of failing the whole page.
- **New DI key `workInboxService`** (`listWorkInbox`, `listClaimableWorkInbox`). Additive; nothing resolves it implicitly.
- **`claimUserTask` is now a compare-and-set.** It previously read the row with `status: 'PENDING'` and then flushed the entity, so two concurrent callers could both read `PENDING` and both write. It now takes the row with a conditional `UPDATE … WHERE status = 'PENDING' AND claimed_by IS NULL` and raises the same `TASK_NOT_FOUND` (`'Task not found or already claimed'`) when it affects zero rows. Every error code, message and scoping guarantee is unchanged; the only behavior difference is that a losing racer now reliably loses instead of overwriting the winner.
- **`claimUserTask` now verifies queue membership, and takes the caller's role names.** Holding `workflows.tasks.claim` admitted a caller to the endpoint and, until now, to *any* role queue — a user could claim a task queued to a role they do not hold. The handler now compares the task's `assignedToRoles` against the caller's server-derived `auth.roles` and refuses a non-member with the existing `TASK_NOT_FOUND` (`'Task not found or already claimed'`), byte-identical to the refusal a nonexistent id produces, so a queue you do not belong to is indistinguishable from a task that is not there. **Signature change:** `claimUserTask(em, taskId, userId, scope, callerRoleNames)` gains a required fifth parameter (`TaskHandlerService.claimUserTask` likewise). It is required rather than optional on purpose — a caller that cannot supply role names fails to compile instead of silently claiming any queue. *Action:* a third-party module calling `claimUserTask` directly must pass `auth.roles ?? []`. Both sides are role **names**, not ids (the Studio picker writes names and the engine copies them onto the task), so renaming a tenant role orphans existing role assignments; migrating the comparison to immutable role ids is separate, coordinated work.
- **New `user_tasks` columns + migration `Migration20260728104038_workflows`.** All nullable and additive: `entity_bindings` (jsonb — the records a task is about, resolved at creation), `priority` (varchar(20) — authored `low|medium|high|extreme`), and the reassignment audit trio `reassigned_by` / `reassigned_at` / `reassign_reason`. **No `UserTaskStatus` value was added**: reassignment is audit columns plus a workflow event, and a routed deadline breach reuses the existing `ESCALATED` status. Ship the migration as usual; nothing backfills, and rows written before it read exactly as they did.
- **New event ids (additive; §5 of `BACKWARD_COMPATIBILITY.md` allows adding, never renaming).** `workflows.task.reminder_due` and `workflows.task.deadline_breached` join the already-declared `workflows.task.assigned`, which is now actually emitted. All three are `persistent: true` with at-least-once delivery — **subscribers must be idempotent**. `workflows.task.assigned` additionally carries `entityBindings`, which is how a module that owns those records surfaces the task on its own turf: the customers module subscribes to it and writes its own `CustomerTodoLink` with `todoSource: 'workflows'`. Workflows never writes another module's table.
- **New notification type ids** (FROZEN surface, add-only): `workflows.task.reminder_due` and `workflows.task.deadline_breached`, beside the existing `workflows.task.assigned`.
- **New `userTaskConfig` keys, all optional.** `instructions`, `entityBindings`, `priority`, `deadline`, `reminders`, `onBreach`, `decisions`, `editablePrefilled` — plus the three that were being stripped (`assignedToRoles`, `formKey`, `allowedActions`). A config declaring none of them parses to exactly what it parsed to before. `deadline: { duration }` is a superset of `slaDuration`, which keeps working forever; newly authored deadlines write `deadline`, existing configs keep their own key untouched with no migration.
- **`escalationRules` is still dead config.** It is accepted, carried through the editor and round-tripped, but nothing executes it — it never did. Use `deadline` + `reminders` + `onBreach` instead.
- **New extension point: task form renderers.** `registerTaskFormRenderer({ formKey, Renderer, … })` from `@open-mercato/core/modules/workflows/lib/task-form-registry` binds a component to a step's authored `userTaskConfig.formKey`. Duplicate registration throws (like `registerActivityType`); an *unknown* key never throws — the surface falls back to the built-in form and says so.
- **Notification quick actions are constrained on purpose.** A task notification offers a one-click **Complete** button only when the completion is unambiguous: at most one decision button, no form fields and no editable-prefilled fields. The platform's notification-action contract passes only the notification's `sourceEntityId` into the command and drops the `actionId`, so *which* button was pressed cannot reach the completion — with two decisions a quick action would be guessing. Everything else gets the deep link, which is always present regardless.
- **The pending-work record-page panel is enumerated coverage, not universal.** There is no generic record-detail spot id in the platform, so it is wired one line at a time: `detail:customers.person:footer`, `detail:customers.company:footer`, `detail:customers.deal:footer` and `sales.document.detail.order:tabs`. Adding another host page means adding a line to the workflows injection table — the widget itself reads `resourceKind` + `resourceId` from the host's injection context and needs no change. The order page keeps its existing inline `order-approval` widget in the `:details` column; the panel goes on `:tabs` beside it.
- **A task in a parallel branch does not follow its SLA-breach route.** A branch advances on its own token, and overriding that is a parallel-execution change rather than a task-surface one. The breach is still recorded and the skip is logged as `route_skipped_branch`.
- **No ACL change.** The new routes reuse `workflows.tasks.view` and `workflows.tasks.claim`; the page keeps `workflows.view_tasks`.

### Workflows UX Phase 3b: the form editor is retired behind redirects to the Studio

The workflow definition **form editor is retired** (`.ai/specs/2026-07-26-workflows-ux-redesign.md` §10). The visual editor ("Studio") at `/backend/definitions/visual-editor` is now the only workflow authoring surface — it reached the retirement precondition when the Code view (read-only definition JSON + subgraph copy/paste + schema-validation display) shipped in the same release.

What changed, and what you need to do:

- **The two form routes are now bridge routes, not deletions.** `/backend/definitions/create` forwards to `/backend/definitions/visual-editor`, and `/backend/definitions/<id>` forwards to `/backend/definitions/visual-editor?id=<id>`. Both route files and both `page.meta.ts` guards stay in place for **at least one minor release**, so bookmarks, deep links and any third-party navigation keep working with the same RBAC as before. Update your links at your convenience; nothing breaks today.
- **The definitions list has one create entry and one edit row action.** "Create Workflow" opens the template gallery (whose *Blank* card lands on the empty Studio) and the row action `edit` now points at the Studio. The separate `edit-visual` row action was removed because it became a duplicate destination — if you keyed automation or tests off that row-action id, switch to `edit`.
- **The form components are `@deprecated`, not removed.** `components/formConfig.tsx` (every export), `components/StepsEditor.tsx`, `components/TransitionsEditor.tsx` and `components/mobile/MobileDefinitionDetail.tsx` still compile and still behave identically, so a downstream page that embeds the definition form keeps working. They are scheduled for removal **one minor release after this note**; migrate such pages to the Studio (or to the definitions API directly) before then.
- **No API, schema, event or ACL change.** The definitions REST contract, the definition JSONB shape and `workflows.*` features are untouched — this is a UI-surface retirement only.

### Workflows UX Phase 2a: context schema, ledger, pinned samples, mock-first test step

Phase 2a of the workflows UX redesign (`.ai/specs/2026-07-26-workflows-ux-redesign.md`) is additive, but four items deserve downstream attention:

- **New ACL feature `workflows.definitions.test_run`** gates the new mock-first `POST /api/workflows/definitions/[id]/test-step` endpoint (`dependsOn: workflows.definitions.edit`). The default `admin` grant (`workflows.*`) already covers it via wildcard matching; if you grant workflow editing to other roles and want them to test steps, add the feature to those roles and run `yarn mercato auth sync-role-acls` so existing tenants receive it.
- **`metadata.editor.samples` stores pinned per-step sample context UNREDACTED.** Pins live inside the definition's metadata, capped at 64 KB total (`WORKFLOW_EDITOR_SAMPLES_MAX_CHARS`), with no redaction or encryption — anything a user pins (including real customer data) is stored verbatim and visible to anyone who can read the definition. The editor warns at pin time; establish a team policy (fake/representative values only) before using pins on definitions that process sensitive data.
- **Definition 400 bodies now carry enriched `details` entries.** Schema failures on the definitions POST/PUT keep `{ error: 'Validation failed', details: [...] }` with `path` + `message` intact, and each entry additionally carries `code` and, where derivable, `expected`/`got`. Additive — existing parsers keep working.
- **New optional `contextSchema` field on the definition payload** declares typed workflow inputs (same field vocabulary as user-task form schemas) and feeds the editor's context ledger and variable picker. Additive — definitions without it behave exactly as before.

### Workflows UX Phase 1: activity registry, per-type config warnings, SET_VARIABLE, drafts table

Phase 1 of the workflows UX redesign (`.ai/specs/2026-07-26-workflows-ux-redesign.md`) lands several changes downstream authors should know about:

- **Per-type activity-config validation now runs on save and surfaces as editor/API WARNINGS.** Each activity's `config` is checked against its registered zod schema; failures are returned as non-blocking warnings, never schema errors, so legacy definitions that predate per-type validation keep saving unchanged. Strict (blocking) mode arrives later as an opt-in.
- **New `SET_VARIABLE` activity type.** Writes `{ path, value }` assignments at dot paths into top-level workflow context (not namespaced under the activity name). Additive — no action required.
- **`CALL_API` marked `async: true` is now refused at enqueue time** with a clear error (`Activity type CALL_API cannot run asynchronously`). Previously the job enqueued and failed opaquely in the background worker because the activity mints a per-request auth key that cannot cross the queue boundary. Definitions that relied on this never worked — remove the `async` flag from `CALL_API` activities.
- **New `workflow_definition_drafts` table** backs per-user editor autosave (unique per definition+user+tenant). Run the migrations (`yarn db:migrate`) when upgrading — the workflows module ships `Migration20260727074335_workflows.ts`.

Activity types themselves are now registry-driven (`registerActivityType` in `packages/core/src/modules/workflows/lib/activity-registry.ts`); see `apps/docs/docs/framework/workflows/extending.mdx` for the new extension recipe. Existing STABLE executor exports are unchanged.

### Scheduler queue targets now deliver one flat payload contract in both execution modes (#4221)

The local scheduler used to wrap a scheduled queue target's configured `targetPayload` in an undocumented envelope (`{ scheduleId, scheduleName, scopeType, tenantId, organizationId, payload: { …targetPayload }, triggeredAt }`), while the asynchronous execute-schedule worker already spread `targetPayload` onto the worker payload root. Both paths now build their payload through one scheduler-owned helper (`packages/scheduler/src/modules/scheduler/lib/queueTargetPayload.ts`) and deliver the documented flat contract:

```ts
{ ...targetPayload, tenantId, organizationId, _idempotencyKey }
```

Scheduler-owned `tenantId`/`organizationId`/`_idempotencyKey` are applied after the spread, so they always win over conflicting `targetPayload` fields. Scheduler execution metadata (`scheduleId`, `scheduleName`, `scopeType`, `triggeredAt`) is no longer injected into the application payload. The async worker's idempotency key is now derived from the retry-stable execute-schedule job id instead of `Date.now()`, so BullMQ retries of one logical firing reuse the same `_idempotencyKey`.

**Action for downstream:** workers written to the documented flat contract need no change and now also work under the local scheduler. A worker that relied on the undocumented local envelope (reading `job.payload.payload.*` or `scheduleId`/`scheduleName`/`triggeredAt` from the payload) must switch to the flat fields; include any identifiers it needs in `targetPayload` when registering the schedule.

### Order payment-total inputs are deprecated with an explicit compatibility warning (#4695)

`orderCreateSchema` declared `paidTotalAmount`, `refundedTotalAmount` and `outstandingAmount`, so `sales.orders.create` (and `POST /api/sales/orders`) validated them — and then built the order with the ledger hardcoded to `"0"` and recomputed the totals from those zeros. A caller creating a 100.00 order with `paidTotalAmount: 100` got `paid_total_amount 0` and `outstanding_amount 100` back, with no error, warning or log.

These three columns are a projection of the order's payments: `recomputeOrderPaymentTotals` rebuilds them from the `SalesPayment` / `SalesPaymentAllocation` rows on every payment create, update, delete and refund. A value seeded on the document has no payment rows behind it, so honouring the input would create a second, unreconciled source of truth that silently loses to the first payment.

For the 0.6.7 compatibility window, `sales.orders.create` and `POST /api/sales/orders` still accept these released input fields and ignore their values, preserving the existing order result. When any key is supplied, the command and HTTP response add `warnings: [{ code: "sales.order.payment_ledger_input_deprecated", fields: [...] }]`; the process also emits one bounded operator warning without logging values or customer data. OpenAPI keeps the fields visible, marks the behavior in the create operation description, and documents the optional warning response. The fields remain deprecated for at least one minor release before removal. See [`.ai/specs/2026-08-01-sales-order-payment-ledger-input-deprecation.md`](.ai/specs/2026-08-01-sales-order-payment-ledger-input-deprecation.md).

**Action for downstream:** stop sending `paidTotalAmount`, `refundedTotalAmount`, and `outstandingAmount` when creating orders. Callers that never sent them are unaffected and continue receiving the historical `{ id }` create response. To create an already-settled order, create the order and then record its payment with `sales.payments.create` / `POST /api/sales/payments`, which recomputes the ledger from payment rows.

## 0.6.5 → 0.6.6 (2026-07-17)

### ACL feature policy and concrete capability payloads

Server authorization now uses one shared feature policy across staff and customer realms. A final `entry.overrides.acl.features['feature.id'] = null` is an exact runtime denial: stale explicit grants, matching wildcards, staff super-admin, and portal-admin no longer authorize that feature. Disabled-module requirements are evaluated by the same policy. Stored role/user ACL rows are not migrated or deleted; removing the null override makes preserved grants effective again.

The existing browser/JWT fields keep their names and `string[]` shapes, but their values now contain concrete effective feature IDs:

- `BackendChromePayload.grantedFeatures`
- customer login, invitation, magic-link, refresh, profile, request context, and portal navigation `resolvedFeatures` / `grantedFeatures`

These arrays no longer contain `*` or namespace wildcard strings. Downstream clients that inspect wildcards must switch to checking concrete feature IDs. Portal code must use the explicit `isPortalAdmin` boolean rather than infer admin status from `portal.*`. Raw `loadAcl` and `getGrantedFeatures` remain available for ACL management and inspection; server authorization should call the realm `userHasAllFeatures` method or shared `authorizeFeatures`.

No database migration is required.

### Payment-session amounts are reconciled against the order total (#4488)

Follow-up to the #4486 capture hardening, which left session creation on the caller-supplied amount. `POST /api/payment_gateways/sessions` (and `paymentGatewayService.createPaymentSession`) now reconcile the request against the authoritative order total **whenever `orderId` is supplied**: `amount` and `currencyCode` must match the amount still due on that order, resolved inside the caller's own tenant and organization. Mismatches, unknown orders, and out-of-scope orders all fail with `409` before any provider call — the unknown and out-of-scope cases share one response body so a caller cannot probe for other tenants' orders.

The lookup goes through the new optional `PaymentOrderTotalResolver` contract (`@open-mercato/shared/modules/payment_gateways/types`), resolved from the DI name `paymentOrderTotalResolver`; the `sales` module registers the default implementation. Requests without `orderId`, and installations where no module registers a resolver, are not reconciled and behave exactly as before.

*Action for downstream:* if you called this endpoint with `orderId` as a free-form external reference rather than a sales order id, drop the field (or map it into `metadata`) — an id that does not resolve to an order in the caller's scope is now rejected. If your own module owns orders instead of `sales`, register your own `paymentOrderTotalResolver` to keep session amounts reconciled. See [`.ai/specs/implemented/SPEC-044-2026-02-24-payment-gateway-integrations.md`](.ai/specs/implemented/SPEC-044-2026-02-24-payment-gateway-integrations.md) §16.5.
### Standalone apps: optimistic-lock guard restored; `src/di.ts` now requires explicit bootstrap wiring (#4201)

Two related DI defects affected standalone (npm) apps:

1. **The default OSS optimistic-lock guard was silently disabled.** The request container is built in Awilix CLASSIC injection mode, and the guard's factory destructured a renamed parameter (`({ em: scopedEm })`), which CLASSIC cannot resolve. The resolution error was swallowed, so every `makeCrudRoute` PUT/DELETE ignored the `x-om-ext-optimistic-lock-expected-updated-at` header and stale writes returned `200` instead of `409`. *Action for downstream:* none — upgrading `@open-mercato/shared` restores the guard. A failed guard resolution now logs a warning (once per process) instead of failing silently.

2. **`src/di.ts` `register()` never ran in standalone apps.** The `@/di` dynamic import inside the published package does not resolve to the app's `src/di.ts`, so the documented app-level DI override hook was dead. Apps now wire it explicitly from `src/bootstrap.ts`. *Action for downstream:* apps scaffolded before 0.6.6 that want `src/di.ts` to work must add the wiring to their `src/bootstrap.ts` (new scaffolds include it):

```ts
import { register as registerAppDi } from '@/di'

export const bootstrap = createBootstrap(
  { /* existing generated data */ },
  { appDiRegistrar: registerAppDi },
)
```

Additionally, two core-module registrations that destructured factory parameters without opting into per-registration PROXY resolution (`catalogPricingService`, `notificationService`) silently received `undefined` dependencies under CLASSIC mode; both now chain `.proxy()`. *Action for downstream:* none, but if your own module's `di.ts` registers `asFunction(({ dep }) => ...)`, chain `.proxy()` (or take plain named parameters) — a guard test (`packages/core/src/__tests__/di-classic-proxy.test.ts`) now enforces this for in-repo modules.

### `ComboboxInput` shows a "no matches" row for a non-empty query

When the user has typed and the filtered suggestion list is empty, the popover now stays open and renders `ui.inputs.comboboxInput.noMatches` instead of closing silently. The loading affordance is unchanged: while a fetch is in flight the popover still shows `ui.inputs.comboboxInput.loading`, including when a stale suggestion list is present. The new key ships in every bundled locale.

### `customers/components/detail/assignableStaff` moved to `customers/lib/assignableStaff`

The implementation moved so non-component callers (API routes, commands) can import it without reaching into a `components/` path. The old path re-exports every public symbol and is marked `@deprecated`; it keeps working through 0.6.x and will be removed in 0.7.0. Update imports:

```diff
- import { fetchAssignableStaffMembers } from '@open-mercato/core/modules/customers/components/detail/assignableStaff'
+ import { fetchAssignableStaffMembers } from '@open-mercato/core/modules/customers/lib/assignableStaff'
```

### Credit memo creation now persists validated order and invoice links

`sales.credit_memos.create` now persists its validated `orderId` and `invoiceId` as the credit memo's `order` and `invoice` relations. `SalesCreditMemo` exposes both only as relations (`@ManyToOne` on `order_id` / `invoice_id`) and has never had scalar `orderId` / `invoiceId` properties, so earlier releases validated each reference and then silently dropped it — reads returned a null `order_id` and `invoice_id`. The delete snapshot and its undo path read and restore both links through the relation as well.

`TC-SALES-031` asserts the persisted order link, and `credit-memo-document-links.test.ts` covers both relations on create and on delete-snapshot. No caller changes are required.

### Opt-in per-entity ACL for custom-entity records (#3857)

Follow-up to the #2612 records-API hardening, which deliberately left custom/EAV entities on the coarse `entities.records.view` / `entities.records.manage` path. Those two features were **entity-agnostic**: any holder could read/modify/delete records of *every* custom entity in their tenant, so sensitive custom entities (salaries, board minutes) could not be compartmentalized from ordinary ones (intra-tenant horizontal privilege; cross-tenant was already blocked).

Custom entities can now be flagged **`access_restricted`**. The change is **additive and default-off**, so existing entities and grants behave exactly as before — no migration, no lockout:

- **Unrestricted (default):** unchanged — the coarse route feature is the whole authorization.
- **Restricted:** `assertEntityAclForRequest` additionally requires a **synthesized per-entity feature** `entities.records.<entityId>.view` / `entities.records.<entityId>.manage` (e.g. `entities.records.hr:salaries.view`). The coarse feature alone no longer grants it; `entities.records.*`, `entities.*`, and super-admin still do (normal wildcard semantics).

Grant the per-entity features in the Role/User ACL editor — `GET /api/auth/features` now appends them for the calling tenant's restricted entities. New DB column `custom_entities.access_restricted` (`boolean not null default false`, migration `Migration20260716120000`). Toggle it per entity on the custom-entity create/edit page, or declare `accessRestricted: true` in a module's `ce.ts` `CustomEntitySpec`. An optional tenant policy `entities.newEntitiesRestrictedByDefault` (module config, default off; read/set via `GET/PUT /api/entities/entity-settings`) makes new entities restricted-by-default for tenants that want deny-by-default.

*Action for downstream:* none to keep current behavior. **If you flag an in-use entity as restricted, existing coarse-feature holders lose access to it** until granted the per-entity feature — this is the intended compartmentalization. If you ship a sensitive custom entity via `ce.ts`, set `accessRestricted: true` and grant the per-entity features to the roles that should see it. See [`.ai/specs/2026-07-16-custom-entity-record-acl-per-entity.md`](.ai/specs/2026-07-16-custom-entity-record-acl-per-entity.md).

### Skills install into the canonical `.agents/skills/` directory (#4155)

`yarn install-skills` (monorepo) and `mercato agentic:init` / `yarn install-skills` (standalone apps) used to write every skill into each agent's own folder — local tier skills were symlinked into both `.claude/skills/` and `.codex/skills/`, and external skills landed in `.agents/skills/` **plus** `.claude/skills/` **plus** a hand-made `.codex/skills/` mirror: three copies of the same skill.

Skills now install **once**, into the canonical cross-agent directory `.agents/skills/`. An agent only gets its own per-skill symlinks when it cannot read that directory: Claude Code does (automatic, unchanged for its users), while Codex and Cursor read `.agents/skills/` natively and no longer get a `.codex/skills/` or `.cursor/skills/` directory at all. Scaffolded apps no longer seed `.codex/skills` / `.cursor/skills` symlinks either.

All existing flags and exit behavior of `yarn install-skills` are unchanged; the new flags are additive. Only gitignored dev-tooling directories are affected — no application code, no committed files.

Contributor action:

- Re-run the installer once so stale `.codex/skills/` (and any `.cursor/skills/`) links from the old layout are swept away:

  ```bash
  yarn install-skills --clean && yarn install-skills
  ```

  A plain `yarn install-skills` also self-heals (it sweeps the legacy per-agent links); the `--clean` form just makes it explicit.
- If a setup still depends on the old layout, `yarn install-skills --legacy-links` restores it.
- To keep an agent's directory from being written at all, pass `--ignore-agents <csv>` or add a persistent `{ "agents": { "ignore": ["cursor"] } }` block to `.ai/skills/tiers.json`.
### Dev-environment starters moved to `starters/`; hybrid mode is the new default

The dev-environment startup surface was consolidated into a top-level [`starters/`](starters/README.md) directory, and the default dev mode changed to **hybrid**: the app and the MCP server run natively on your machine (`yarn dev` now starts both), while OpenCode + postgres/redis/meilisearch run in containers. The fully containerized stack remains as the enterprise path. See `.ai/specs/2026-07-17-hybrid-dev-runtime-and-starters.md`.

Breaking changes (no old-path shims):

- **Compose files moved and were renamed** — `docker-compose.yml` → `starters/docker/compose.infra.yml`, `docker-compose.fullapp.dev.yml` → `starters/docker/compose.fullapp.dev.yml`, `docker-compose.fullapp.yml`, `docker-compose.fullapp.traefik*.yml`, and `docker-compose.preview.yaml` → `starters/docker/compose.{fullapp,fullapp.traefik,fullapp.traefik.dev,preview}.yml`. Bare `docker compose up` at the repo root no longer works. Always invoke via the wrapper scripts (`yarn infra:up`, `yarn docker:dev:up`, …) or the canonical form `docker compose --project-directory . -f starters/docker/compose.<x>.yml …` — the `--project-directory` flag is required to keep `.env` interpolation and relative paths anchored at the repo root.
- **Windows launcher moved** — `scripts\windows\start-windows.bat` (and siblings) → `starters\docker\windows\`. `.bat` copies from old clones self-download `start-dev.ps1` from a raw URL that 404s once the old path leaves `main`; re-clone or use the new path.
- **`scripts/setup-windows-dev.ps1`** → `starters/hybrid/windows-toolchain.ps1`.
- **verdaccio is now opt-in** — add `--profile registry` (it is no longer part of the default infra stack).
- **Containers created from the old layout**: the canonical `--project-directory .` invocation keeps the same compose project name, so existing `mercato-*` containers are adopted in place (verified — services whose config changed, like opencode, are recreated on the next `up`). Only if `up` complains about container names already in use (e.g. you used `-p` or a renamed checkout) run `docker compose down` from the old checkout or `docker rm` the `mercato-*` containers first. Named volumes (`mercato-postgres-data*`, …) are unchanged and reattach — no data loss.
- **`DOCKER_COMPOSE_FILE`** values pointing at old paths fail loudly with a hint; point them at `starters/docker/…`. Legacy root `docker-compose.*dev*.local.yml` personal overrides are still auto-discovered, and the new convention is `starters/docker/compose.*dev*.local.yml`.

Behavior changes in `yarn dev` (monorepo):

- It now **starts the MCP server** (port `MCP_PORT`, default 3001) and provisions its API key into `.mercato/mcp-shared/mcp-api-key` for the OpenCode container. Opt out with `yarn dev --no-mcp` or `OM_DEV_WITH_MCP=0`; `yarn dev:app` never starts it.
- It now **auto-applies pending migrations** at startup (best-effort — a failure warns and dev continues). Opt out with `OM_DEV_AUTO_MIGRATE=0`.

New entry points: `starters/hybrid/install.sh` (Linux/macOS) and `starters\hybrid\install.bat` (Windows) provision prerequisites (git, Node 24, corepack yarn) and install/start the hybrid stack end-to-end; `yarn infra:up` / `yarn infra:down` manage the infra containers.

External coordination: the Dokploy QA deployment config must switch `docker-compose.preview.yaml` → `starters/docker/compose.preview.yml` when this lands (see `.github/QA-DEPLOYMENT.md`).

### Documents module — optional realtime-collaboration sidecar and env vars

The new `documents` module ships an optional realtime-collaboration sidecar: the `documents-collab` service in `docker-compose.fullapp.yml` / `docker-compose.fullapp.dev.yml` (and the create-app template equivalents), started with `yarn documents:collab`. Every related environment variable is **optional** and the stack degrades gracefully when they are unset:

- `NEXT_PUBLIC_DOCUMENTS_COLLAB_URL` — browser-reachable `ws(s)://` endpoint, embedded into the client at **build time**. Unset → the document editor works in single-user mode (no realtime collaboration). A malformed or loopback production value is logged and ignored at runtime, so an optional collaboration misconfiguration cannot abort the platform image build.
- `DOCUMENTS_COLLAB_JWT_SECRET_V2` — shared secret between the app and the sidecar; required only when collaboration is enabled. Must contain at least 32 UTF-8 bytes; the sidecar fails closed (refuses to serve collaboration tokens, `/healthz` reports 503) when it is missing or too short.
- `DOCUMENTS_COLLAB_REDIS_URL` (falls back to `REDIS_URL`) — Redis endpoint used for multi-instance collaboration sync. The bundled compose files wire both to the stack's Redis out of the box.
- `DOCUMENTS_COLLAB_REDIS_PREFIX` — deployment-scoped collaboration namespace. It is required when Redis is configured in production; use one shared value for all replicas of a deployment and a different value for every deployment sharing the Redis database. Bundled compose files derive an isolated default from `DEPLOY_ENV`.
- `TENANT_DATA_ENCRYPTION_KEY` and the other `TENANT_DATA_ENCRYPTION*` vars — the sidecar decrypts the same tenant data as the app, so the compose files now pass the app service's encryption configuration to `documents-collab` too. If you run the sidecar outside the bundled compose files, forward your encryption configuration to it yourself.
- PDF export requires Chromium. Both production Dockerfiles default `INSTALL_CHROMIUM=0`; opt in with `--build-arg INSTALL_CHROMIUM=1` (or `INSTALL_CHROMIUM=1 docker compose build app`). Without it, PDF export returns 503 and everything else keeps working. The measured Alpine runtime-image cost is **236 MB → 1.26 GB** (**+1.02 GB**), so deployments that need PDF export take that cost explicitly.

*Action for downstream:* none for existing deployments — with no documents env vars set, images build and `docker compose config/ps/up` run exactly as before (the compose files use `:-` defaults, never `:?` required interpolation, and `APP_URL` keeps its `http://localhost:3000` default). The sidecar is behind the `documents-collab` Compose profile and no longer starts or binds port 4101 during a normal `up`. In the monorepo Compose files it reuses the exact image built by the `app` service rather than rebuilding the same tag with a different build-argument set; standalone templates retain Compose's project-scoped service images. To enable collaboration, set the collaboration URL and v2 secret, rebuild the app image, and start with `docker compose --profile documents-collab up`. Set `INSTALL_CHROMIUM=1` only when the deployment needs PDF export.

### Shared `om-*` pipeline skills now come from open-mercato/skills

The generalized agent-pipeline skills (`om-code-review`, `om-auto-create-pr`, `om-auto-review-pr`, `om-merge-buddy`, `om-spec-writing`, the `-loop` variants, `om-prepare-issue`, and 15 more — see the `external` block in [`.ai/skills/tiers.json`](.ai/skills/tiers.json)) were removed from `.ai/skills/` and are now installed from the shared [open-mercato/skills](https://github.com/open-mercato/skills) collection. `yarn install-skills` runs `npx -y skills add open-mercato/skills --skill '*'` after the local tier symlinks, placing the skills under `.agents/skills/` (gitignored), then `npx -y skills update --project` so re-running the installer refreshes the external skills to their latest published versions (the lockfile is gitignored, so `add` seeds and `update` keeps them current).

Contributor action:

- Re-run `yarn install-skills` (network required for the npx step; pass `--no-external` or set `OM_SKIP_EXTERNAL_SKILLS=1` when offline — local tier skills still install).
- Repo-specific behavior for the external skills is configured in [`.ai/agentic.config.json`](.ai/agentic.config.json) (validation gate, labels, base branch), the tracker descriptor [`.ai/trackers/github.md`](.ai/trackers/github.md), the review checklist [`.ai/review-checklist.md`](.ai/review-checklist.md), and repo-local override skills under `.ai/skills/<external-name>/SKILL.md`.
- The local `om-auto-fix-github` skill has been removed and replaced by the external `om-auto-fix-issue` (installed under `.agents/skills/` from the shared open-mercato/skills collection). Update any `/om-auto-fix-github` callers to `/om-auto-fix-issue`.

### Rate-limit proxy trust now defaults to safe direct mode (#4041)

`RATE_LIMIT_TRUST_PROXY_DEPTH` now defaults to `0` instead of `1`. Direct deployments therefore ignore client-supplied forwarding headers and use endpoint-scoped `global` fallback buckets, so missing trusted IP data no longer disables auth, metadata-driven, or checkout throttles. Invalid, negative, and fractional depth values emit a warning and also fall back to `0`; forwarded chains shorter than an explicitly configured positive depth use the same bounded fallback.

**Action for proxied deployments:** set `RATE_LIMIT_TRUST_PROXY_DEPTH` to the exact number of trusted reverse proxies between the client and the app (for example, `1` for a single nginx/ALB hop). Without that explicit setting, all traffic shares each endpoint's configured fallback bucket, which is secure against header spoofing but can reduce availability under load. Direct deployments should leave the value unset or set it to `0`.


### Tenant-scoped search settings + verified provider availability (#3092)

Vector/fulltext search settings (Cmd+K strategies, embedding provider/model, auto-index flag) were stored in a single global `module_configs` row, so any tenant admin's save overwrote every tenant's configuration. Settings are now scoped per tenant: a tenant reads/writes only its own row and inherits the instance default (legacy global row) → env-derived default when unset. Four downstream-visible changes:

1. **Search settings are now tenant-scoped.** Settings `GET` responses gain a `source: 'tenant' | 'instance' | 'env'` field indicating where the effective value came from. *Action for downstream:* none for typical callers; clients must not assume one tenant's settings apply to another.

2. **`ModuleConfigService` gained an optional `scope` argument** on `getRecord`/`getValue`/`setValue`/`invalidate`. This is **additive** — every caller that omits `scope` keeps the exact prior behavior (the global row). `ModuleConfigRecord` gained additive `tenantId`/`organizationId`/`source` fields. *Action for downstream:* none; opt into per-tenant config by passing `scope` where you want it.

3. **`module_configs` schema change (additive).** Added nullable `tenant_id`/`organization_id` columns; replaced the single `(module_id, name)` unique constraint with two partial unique indexes (global `WHERE tenant_id IS NULL`, scoped `WHERE tenant_id IS NOT NULL`). Existing rows keep `tenant_id = NULL` and become the instance default; no backfill required. *Action for downstream:* apply the `configs` module migration (`Migration20260617150000`) before relying on tenant-scoped settings.

4. **Provider availability is now verified (behavior fix).** `isProviderConfigured('ollama')` previously returned `true` unconditionally. A new cached, fail-closed `embeddingProviderProbe` (additive DI key) actively checks Ollama via `GET {OLLAMA_BASE_URL}/api/tags` (key-presence for the other providers). The embeddings settings `GET` returns per-provider `available`/`reason`, and the embeddings `POST` rejects selecting an unreachable provider with `409 { error, reason }`. *Action for downstream:* environments that relied on Ollama always reporting "available" must ensure Ollama is actually reachable at `OLLAMA_BASE_URL` (which was already required for embedding to function).

All changes are additive at the contract surface. No event IDs, widget spot IDs, ACL feature IDs, import paths, or CLI commands changed. The vector index (shared pgvector table) remains instance-level; per-tenant scoping covers settings selection, not stored vectors. See [`.ai/specs/2026-06-15-tenant-scoped-search-settings.md`](.ai/specs/2026-06-15-tenant-scoped-search-settings.md) (tracking issue #3092).

### Notification channels unified on the delivery-strategy seam (Phase 7)

All notification channels now flow through one seam and one gate. This is additive and backward-compatible, with one **intentional corrective behavior change** and one **deprecation** relevant to module authors.

**Behavior change (corrective).** Per-channel opt-out and the `nonOptOut`/`silent` type flags are now enforced on **every** channel, not just push. Previously, disabling `in_app` or `email` for a notification type in a user's preferences was silently ignored — those channels always delivered. After upgrading, an `in_app` opt-out hides the notification from the bell/inbox/unread-count (the row is still written as a durable record), and an `email` opt-out suppresses the email. A user who has **never changed their preferences sees no difference** (preferences default to on). No action required unless you relied on opt-outs being ignored.

**`Notification.channels` is now authoritative.** The new nullable `channels` JSONB column stores the resolved delivery-channel set. A create call with no `channels` still fans out to every registered channel (unchanged); pass `channels: ['push']` (etc.) to a `notificationService.create(...)` call to target specific channels. Legacy rows (`channels = NULL`) are treated as "all channels / visible".

**Deprecation — `NotificationDeliveryContext` email fields.** For authors of custom `NotificationDeliveryStrategy` implementations: the context is now split into a channel-agnostic core (`NotificationDeliveryContextCore`) and `EmailDeliveryExtras` (`panelUrl`, `panelLink`, `actionLinks` — and `recipient.email` is email-specific). The flat shape is unchanged (all fields still present) so existing strategies compile and run as-is, but the email-shaped fields are now `@deprecated`: a non-email strategy MUST NOT depend on them and should derive whatever it needs from `notification`. They will move behind an email-scoped accessor in a future major.

**New capability hooks.** `NotificationDeliveryStrategy` gained optional `isConfigured(ctx)` and `supports(notification)`; the dispatcher skips a channel when either returns `false`. Use `isConfigured` for tenant-config/technical deliverability (not per-user opt-out, which the create-time gate already handles).

**Behavior change — built-in notification types no longer deliver push.** Every built-in notification type (auth, sales, messages, catalog, workflows, customers, customer accounts, staff, inbox ops, business rules, communication channels — 28 types) now declares the channel eligibility `channels: ['in_app', 'email']`: push is completely off for these types — it never delivers and users cannot enable it from their preferences (the push cell renders locked). Connecting FCM/APNs/Expo therefore no longer floods devices with **these built-in core types**; `nonOptOut` types (security alerts) are governed by the same eligibility, while the admin custom-send types stay unrestricted. **Caveat — this does not yet hold platform-wide.** Any notification type that *omits* `channels` still resolves to **every** registered channel, push included, the moment a push channel is connected. Types that ship without `channels` today — `enterprise/security`, `enterprise/record_locks`, `checkout`, both `example` modules, `webhooks`, `ai_assistant`, and every module scaffolded from the CLI generator template — are push-eligible by default. Whether the platform-wide default for a `channels`-less type should stay **opt-out-per-type** or become **push-opt-in** (a type must list `push` explicitly) is an open maintainer policy decision — see the spec's § Deferred Follow-ups. Module authors: declare `channels` on your own `NotificationTypeDefinition`s to choose the shipped channel set; **omitting it keeps the every-channel, push-eligible default** — set `channels: ['in_app', 'email']` to keep push off.

**New capability — operators edit a type's channels without a code change, per tenant.** The new `notification_type_overrides` table (apply the notifications module migration; unique per `(tenant_id, notification_type_id)`) stores a tenant-scoped override of the code-declared eligibility: a stored array replaces the code set, an absent row inherits it, and one tenant's edit never changes delivery for another tenant. Edit it from the type-catalogue table on the **Notification Delivery** settings page or via `PATCH /api/notifications/types` with `{ "id": "<type>", "channels": ["in_app","email","push"] }` (pass `channels: null` to clear the override) — e.g. flip push back on for `messages.new` in a tenant that wants it. A channel outside the effective set is rejected by the delivery gate before both user preferences and the `nonOptOut` bypass, `setPreferences` drops writes for it server-side, and both preference UIs render the cell locked off. `GET /api/notifications/types` now returns `channels` (effective set for the caller's tenant, `null` = every channel), `storedChannels`/`storedNonOptOut` (the raw override), and `updatedAt` (the override row's optimistic-lock version — the PATCH honors the standard `x-om-ext-optimistic-lock-expected-updated-at` header and 409s a stale write, since the full `channels` array replaces). The same PATCH also accepts `nonOptOut: true | false | null` on the same row: `true` forces a type on for the tenant's users, `false` makes a code-required type user-editable, `null` inherits the code flag (`notification_types.non_opt_out` remains a pure code mirror). The catalogue re-sync never touches the overrides table, so operator edits survive upgrades; clearing both fields deletes the row.

### Device `push_token` is encrypted at rest — existing tenants get a backfilled encryption map

The devices module registers a new encrypted entity: `push_token` on `devices:user_device` is encrypted at rest via the standard tenant-data-encryption seam. Encryption is driven by an `encryption_maps` row that declares which fields to encrypt, and those rows are normally seeded **once at tenant creation** (`entities seed-encryption`). A pre-existing tenant therefore has **no map for the new device entity**, and `encryptEntityPayload` no-ops when no map resolves — so a device registered after the upgrade would have its `push_token` written as **plaintext**, silently.

**This heals automatically on `yarn db:migrate`.** A forward-only, idempotent data migration (`entities` module, `Migration20260722120000`) inserts the `devices:user_device` map for every `(tenant, organization)` scope that already has active encryption maps — mirroring what `seed-encryption` does, and correctly skipping tenants that run with encryption disabled (they have no maps at all). New tenants continue to get the map from `seed-encryption` at creation. **No operator action is required** for the standard migrate-then-deploy flow, and there is no plaintext window because the map exists before the new code serves traffic.

Two additional heal paths are available if you need them:

- **Upgrade Action** (`devices.seed-push-token-encryption-map`, version `0.6.6`) — the managed, UI/API-triggered heal for the same backfill, gated on `UPGRADE_ACTIONS_ENABLED=true` and the `configs.manage` feature, run per tenant (idempotent). Use it if you skip migrations or want to re-assert the map from the admin banner.
- **Manual CLI** — re-run `yarn mercato entities seed-encryption --tenant <tenantId> --org <organizationId>` per tenant. It idempotently upserts **all** modules' default encryption maps, including the device one.

Note: only push tokens **written after** the map exists are encrypted. If a tenant already ran a build that wrote plaintext tokens before the map was present, those rows stay plaintext until the device re-registers (or you run `entities rotate-encryption` / `decrypt-database` tooling). The map is a declaration only — the tenant DEK drives the actual crypto, so seeding it is safe even when encryption is currently disabled; it simply activates once encryption is enabled.

### Run `yarn mercato auth sync-role-acls` after upgrading — new devices/push ACL features

This release adds new ACL feature IDs across the devices/push stack: `devices.*` (`view`/`manage`/`admin`), `push_notifications.view_deliveries` / `push_notifications.send_custom`, the tenant push-channel grants `communication_channels.connect_tenant_channel` / `communication_channels.channel.push.manage`, `notifications.manage_preferences` / `notifications.manage_user_preferences`, and the per-provider `channel_{fcm,apns,expo}.{view,configure}` features.

New tenants receive these through each module's `setup.ts` `defaultRoleFeatures` at creation. **Existing tenants do not** — their role ACLs were written before these features existed, so until you sync them an admin gets `403`/blank UI on the new **Devices** page, the **Push Delivery Log**, the notification-preferences grid, and the push-channel connect flow. Run the idempotent sync once per upgrade:

```bash
yarn mercato auth sync-role-acls
```

It only *adds* the newly declared default grants to existing roles and never removes an operator's customizations. Target one tenant with `--tenant <tenantId>` if you prefer a staged rollout.

### Advanced-filter conditions whose field names a Where combinator are now ignored

`deserializeAdvancedFilter` (flat, v1) and `deserializeTree` (v2) — the shared parsers behind the `filter[...]` query params on every CRUD list route — now drop a condition whose `field` starts with `$`, i.e. names a Where combinator such as `$and`, `$or` or `$not`. A filter built only from such conditions deserializes to `null` and the route lists as if no filter were supplied.

Condition field names are never validated against a route's field allowlist, so a combinator-named field previously compiled into a Where key sharing the namespace with real column names — reaching the query engine either as a filter on a non-existent column (matching every indexed row) or colliding with a key the route itself emitted. Dropping it matches how an unrecognized operator is already handled.

**Action for module authors:** none expected — there is no legitimate `$`-prefixed column, so no real caller can be relying on this. It is documented because these two functions are shared surface used by every list route: if you are debugging a saved view or a hand-built filter that used to reach the engine and now appears to be ignored, check whether one of its conditions names a combinator. Route-level defence is independent of the parser — a route that consumes the filter itself via `consumeAdvancedFilterState` + `mergeAdvancedFilterTree` (customers/people, companies, deals, devices) already AND-combines it under its own filters, so no client key can overwrite a server-enforced scope. See [`.ai/specs/2026-04-28-push-notifications-and-devices.md`](.ai/specs/2026-04-28-push-notifications-and-devices.md) § Changelog.

### New root `resolutions` entry: `node-forge@1.4.0`

The new `@open-mercato/channel-apns` package depends on `@parse/node-apn@6.5.0`, which declares `node-forge` as an **exact** version (`node-forge: "npm:1.3.1"`) rather than a range — so no install can ever pick up a patched `node-forge`, including a security patch. The root `package.json` now pins `node-forge` to `1.4.0` in `resolutions`, alongside the other security-hygiene pins there.

This applies monorepo-wide, so it also lifts `node-forge` for any other workspace that resolves it transitively. It is safe to leave in place; do not remove it while `channel-apns` is present, or the graph silently reverts to the exact 1.3.1 the SDK hard-codes. See `packages/channel-apns/AGENTS.md`.

### New root `resolutions` entry: `websocket-driver@0.7.5`

GHSA-xv26-6w52-cph6 (critical, published 2026-07-15) affects `websocket-driver < 0.7.5`, which the graph resolves transitively via two chains: `@docusaurus/core → webpack-dev-server → sockjs → faye-websocket` (already present on `develop`) and `@firebase/database → faye-websocket` (new with `channel-fcm`). Both declare ranges that satisfy `0.7.5`, so a plain re-resolve would eventually pick it up — the pin makes the floor explicit and keeps `yarn npm audit` (the CI `audit` job) green deterministically. Safe to remove once every chain's own minimum moves past 0.7.5.


### Versioned browser-storage envelopes for shared UI preference slots (#3457)

Several shared UI surfaces that persist client state to `localStorage` — DataTable perspective snapshots, the AppShell sidebar collapsed-groups set, the AI model picker selection, and the AI chat sessions cache — now write through a shared **versioned-envelope** helper (`packages/shared/src/lib/browser/versionedPreference.ts`) instead of bare JSON. On disk each of these slots now carries a `{ v, data }` shape with an explicit version discriminator, rather than the raw value it stored before.

**No manual action is required for end users.** The `localStorage` **keys are unchanged**, and `readVersionedPreference(...)` migrates a pre-envelope (legacy bare) value forward automatically on the next write when a `legacyIsValid` guard is supplied (as it is for every slot migrated in #3457). Stored data that is version-mismatched or malformed is safely discarded back to the documented fallback instead of crashing or silently corrupting UI state, so a downgrade/upgrade across this boundary simply re-derives defaults at worst.

**Action for module authors who read/write these persisted slots directly.** If your module reads or writes one of these shared `localStorage` keys (or adds its own structured preference slot), go through the helper rather than `safeLocalStorage`/raw `localStorage`:

```ts
import {
  readVersionedPreference,
  writeVersionedPreference,
  // readVersionedIdSet / writeVersionedIdSet for the common "set of ids" shape
} from '@open-mercato/shared/lib/browser/versionedPreference'

// read: validate the envelope, discard stale/mismatched data, migrate a legacy bare value forward
const value = readVersionedPreference(key, version, isValid, fallback, { legacyIsValid })
// write: wraps as { v: version, data: value }
writeVersionedPreference(key, version, value)
```

Follow the **versioning threshold** documented in [`packages/shared/AGENTS.md`](packages/shared/AGENTS.md) when deciding whether a slot needs an envelope: trivial scalar flags (a single boolean/number/string with no schema to evolve, e.g. `om:sidebarCollapsed`) MAY stay raw via `safeLocalStorage`; **structured values** (objects, records, arrays of objects whose shape can change incompatibly) MUST use a versioned envelope so a future shape change can migrate or discard old data. A slot that already carries its own inline `{ v, ... }` discriminator is already migratable and MUST NOT be re-wrapped — re-wrapping changes the on-disk format and discards existing user data.

This is a refactor with no API, event-ID, DI, or DB-schema contract change. Related: #3457 (this change), and the sibling persisted-storage audit tracked in #3174 / #3393.

### Selectable dev-mode watch scope (opt-in, default unchanged)

In the monorepo, `yarn dev` can now watch a **subset** of workspace packages instead of always watching every one. The default remains `all` (watch everything), so **no action is required** — existing `yarn dev` / `yarn dev:greenfield` runs behave exactly as before.

To opt in, pick a scope with the new `OM_WATCH_SCOPE` env var or the `--watch=<mode>` flag (CLI flag wins over the env var):

- `all` (default) — watch every package.
- `auto-optimized` — watch only packages your git working tree / current-branch diff touched, re-checking every 2 minutes and expanding to newly-touched packages.
- `popular` — watch only the most frequently changed packages from recent `git log` history (`OM_WATCH_POPULAR_LIMIT`, default 6; falls back to `core`, `ui`, `shared`).
- `env` — watch exactly the packages in `OM_WATCH_PACKAGES`, or the selection saved by the interactive picker (`yarn dev:watch-select`, persisted to the gitignored `.mercato/watch-packages.local.json`).

```bash
yarn dev --watch=auto-optimized
OM_WATCH_SCOPE=env OM_WATCH_PACKAGES=core,ui yarn dev
yarn dev:greenfield --watch=popular
```

Additional knobs: `OM_WATCH_GIT_STATUS`, `OM_WATCH_GIT_BRANCH`, `OM_WATCH_BASE_REF`, `OM_WATCH_POPULAR_LIMIT`. This is purely a local dev-DX feature: no API, event-ID, DI, ACL, or DB-schema contract changed, and the app source is still fully watched by Next.js/Turbopack regardless of scope. Standalone create-app projects do not run the workspace-package watcher in normal use. See [the troubleshooting guide](apps/docs/docs/appendix/troubleshooting.mdx) for the full reference.

### Attachment organization fix ships with an opt-in reconciliation you must enable to heal existing data (#3765)

`POST/GET/DELETE /api/attachments` and the file/image serve routes now scope by the **currently selected** organization instead of the uploader's pinned home organization. This is a forward-only bug fix — new uploads land under the right org. **Attachments that were already written under the wrong organization while the bug was live are not healed automatically**, and because reads are now scoped to the selected org they become *invisible* to org-scoped surfaces (product/variant media aggregation, list, file/image serve) until reconciled.

The heal is delivered as a version-gated **Upgrade Action** (`attachments.reconcile-organization`, version `0.6.6`) that resets each attachment's `organization_id` to its parent record's org. **Upgrade Actions are disabled by default**, so no data changes on deploy — you must opt in:

1. **Enable Upgrade Actions.** Set the server flag so the action can run, and the public flag so the admin banner renders:

   ```bash
   UPGRADE_ACTIONS_ENABLED=true            # server: required to list + execute actions
   NEXT_PUBLIC_UPGRADE_ACTIONS_ENABLED=true # client: required for the admin CTA banner to appear (build-time inlined)
   ```

   The action is also gated on the running app version being ≥ `0.6.6`.

2. **Run it, one of two ways** (both require the `configs.manage` feature and act **per tenant**; the pass is idempotent, tenant-scoped, and only ever changes `organization_id` — never `tenant_id`, so nothing moves across tenants):
   - **UI:** a `configs.manage` admin clicks the **"Reconcile attachment organizations"** CTA in the upgrade banner.
   - **Manually via the API** (only `UPGRADE_ACTIONS_ENABLED=true` is needed for this path — the public flag is only for the banner):

     ```bash
     curl -X POST https://<host>/api/configs/upgrade-actions \
       -H 'content-type: application/json' \
       --cookie '<authenticated configs.manage session>' \
       -d '{"actionId":"attachments.reconcile-organization"}'
     ```

   Attachments whose parent record's org cannot be resolved (custom/legacy `entityId`s, hard-deleted parents, the virtual `attachments:library` entity) are counted and **left untouched** — nothing is deleted or blanked. Re-running after already-correct data is a no-op (`already_completed`).

*Action for downstream:* if you ran a multi-org setup on an affected build, enable Upgrade Actions and run `attachments.reconcile-organization` once per tenant to heal misfiled attachments; a self-hoster with single-org or clean data can leave Upgrade Actions off. No contract surface changed (the reconciliation helper and upgrade-action entry are additive). See [`.ai/specs`](.ai/specs/) and issue #3765.

### Role ACL organization semantics widened — review `role_acls` rows before upgrading

`RbacService` changed how a role's organization grant is interpreted. Both changes widen access, so review your `role_acls` data before deploying.

**1. An empty `organizations_json` array widens access for API-key principals only — human principals are unchanged.**

For a **human user**, an empty array remains a deny-all organization scope: it projects to an empty accessible set, so `resolveOrganizationScope` still falls back to the user's **account organization and its descendants** and scoped reads and deletes fail closed. This is deliberate — collapsing it to `null` (unrestricted) would reopen the scoped-deletion hole closed by #4033, where a deny-all actor could delete an organization-bound API key. The role's *features* still apply; only its organization reach stays empty.

For an **API-key principal**, an empty role allowlist now means "inherit the key's own organization binding" rather than contributing nothing. A key with a concrete `organization_id` therefore stays bound to that organization; only a key without one widens to the tenant.

Find rows whose meaning depends on this distinction:

```sql
SELECT role_id, tenant_id FROM role_acls WHERE organizations_json = '[]'::jsonb AND deleted_at IS NULL;
```

No action is required for human-facing roles. Review these rows only where the role is assigned to API keys, and set an explicit allowlist (`'["<org-uuid>", …]'::jsonb`) if a key should stay narrower than its own binding. Use the explicit `["__all__"]` sentinel when tenant-wide access is what you actually want — it has always meant that and is unambiguous.

**2. A role's organization grants now match the selected organization's ancestor chain.**

`roleAclAllowsOrganization` used to require the selected organization to appear literally in `organizations_json`. It now also matches when any **ancestor** of the selected organization is listed, so a role scoped to a parent organization applies in that parent's descendants. This mirrors what `resolveOrganizationScope` already did when expanding parent grants to descendants, so most deployments see no change — but a role deliberately pinned to a parent org *without* wanting it to reach children now reaches them. Ancestor expansion requires the Directory hierarchy service; when Directory is disabled, matching stays exact and fails closed.

**3. An organization-restricted role-level super-admin grant is no longer global.**

A `RoleAcl` with `is_super_admin = true` *and* a non-empty, non-`__all__` `organizations_json` no longer short-circuits to global super-admin. It is now evaluated through the scoped ACL projection and stays bounded by its organization list. This is a **narrowing** — an operator relying on such a row for tenant-wide administration will lose that reach. Clear the row's `organizations_json` (or set `["__all__"]`) to restore global super-admin.

Find affected rows:

```sql
SELECT role_id, tenant_id, organizations_json FROM role_acls
WHERE is_super_admin = true AND jsonb_array_length(COALESCE(organizations_json, '[]'::jsonb)) > 0
  AND NOT organizations_json ? '__all__' AND deleted_at IS NULL;
```

*Action for downstream:* run both queries against each tenant, decide per row, and adjust before deploying. No API, DI, or type surface changed — `RbacService` gained an optional third constructor argument (the Directory hierarchy seam) and keeps working without it.

### Removed — `MODULE_FACTS_ALLOWLIST` export (module fact-sheet auto-discovery) (#3752, #3798, #3754)

The module fact-sheet generator no longer gates on a hard-coded 9-module allowlist. It now **auto-discovers** every source-available package module: the `create-app` build (and `mercato agentic:init`) bundle a fact-sheet for every package-provided module (`discoverPackageModuleSources`), shipped to scaffolded apps as `.ai/guides/module-facts.json` + per-module sheets. The monorepo no longer emits a committed `apps/mercato/src/module-facts.generated.json` — that artifact had no runtime or test consumer and has been removed along with its generator (`generateModuleFacts`) and the unused registry-driven `discoverEnabledModuleSources` path.

- **Removed (#3754):** `MODULE_FACTS_ALLOWLIST` and `ModuleFactsModuleId` (previously exported from `@open-mercato/cli/lib/generators/module-facts`) are **gone**. Their only remaining runtime consumer was the legacy `core.<module>.md` redirect-stub loop, retired in the same change. Because the whole fact-sheet auto-discovery layer is still `Unreleased` (it never shipped in a tagged release), the exports are removed outright with no deprecation window.
- **Additive, non-breaking API:** `extractModuleFacts` gained an optional `moduleRoot`, and `extractAllModuleFacts` gained an optional `sources`. The legacy `{ coreSrcRoot, moduleIds? }` call shape still works, but with `MODULE_FACTS_ALLOWLIST` gone it no longer falls back to the historical 9-module list — pass an explicit `moduleIds` (or the preferred `sources`) instead.

*Action for downstream:* callers that imported `MODULE_FACTS_ALLOWLIST` to enumerate documented modules must instead read the keys of the bundled `.ai/guides/module-facts.json` (or call `discoverPackageModuleSources` from `@open-mercato/cli/lib/generators/module-facts-discovery`). No tagged release ever exported these names, so no in-the-wild code depends on them. See [`.ai/specs/2026-07-06-module-facts-auto-discovery.md`](.ai/specs/2026-07-06-module-facts-auto-discovery.md).

### Removed — per-module standalone AI guides → generated fact-sheets (#3715, #3754)

The hand-written per-module standalone guides that shipped into scaffolded apps as `.ai/guides/core.<module>.md` (for the user-facing core modules `auth`, `catalog`, `currencies`, `customer_accounts`, `customers`, `data_sync`, `integrations`, `sales`, `workflows`) are replaced by two layers:

- **Generated per-module fact-sheets** — `.ai/guides/modules/<module>.md` plus a combined `.ai/guides/module-facts.json` sidecar, extracted from module source (entities, events, ACL features, API routes with per-method auth, DI service tokens, searchable entities, host extension tokens, notifications, CLI) at build time.
- **One hand-written conceptual guide** — `.ai/guides/module-system.md`, covering the timeless module-system concepts (anatomy, auto-discovery, naming, mandatory mechanisms, data integrity, migrations).

*Action for downstream:* reference `.ai/guides/modules/<module>.md` for a module's concrete facts and `.ai/guides/module-system.md` for conceptual guidance. The legacy `.ai/guides/core.<module>.md` redirect stubs that briefly bridged the old names were **retired outright in #3754**: because they never shipped in a tagged release (the whole layer is still `Unreleased`), they were removed with no deprecation window rather than kept for a minor. Freshly scaffolded apps already link only the new paths. See [`.ai/specs/2026-06-27-ts-morph-module-fact-sheets.md`](.ai/specs/2026-06-27-ts-morph-module-fact-sheets.md).

---

## 0.6.3 → 0.6.4 (2026-06-08)

### Tenant-ownership & per-module ACL authorization hardening (#2612)

Closes a class of Broken Access Control (OWASP A01 / BOLA+BFLA) defects where the platform checked *capability* (route `requireFeatures`) but not *object/target-module ownership* before reading or mutating. Three downstream-visible changes:

1. **Generic entity-records API now enforces the target module's ACL.** `GET/POST/PUT/DELETE /api/entities/records` (and CSV/export) previously authorized with only `entities.records.view` / `entities.records.manage`. They now also require the **owning module's** feature for the requested `entityId` (e.g. `directory.tenants.view` for `directory:tenant`, `customers.people.view` for `customers:customer_person_profile`), resolved from an explicit registry in `packages/core/src/modules/entities/lib/entityAcl.ts`. **Custom/EAV entities are unaffected** — they keep the existing `entities.records.*` + tenant-scope path. **Unmapped ORM-backed entities are fail-closed (super-admin only).** *Action for downstream:* if you exposed a custom **ORM-backed** entity through this generic API, add an entry to the `entityAcl` map (module + view/manage features) or callers without the owning feature will receive `403`.

2. **Public org-slug lookup no longer returns `tenantId`.** `GET /api/directory/organizations/lookup?slug=…` now returns `{ ok, organization: { id, name, slug } }` — the internal `tenantId` field was removed (it was an unauthenticated information leak). The platform-domain customer-portal login/signup flow now resolves the tenant **server-side from `organizationId`** via `resolveTenantContext`. *Action for downstream:* portal clients that read `tenantId` from this response must instead send the org's `id` as `organizationId` to `POST /api/customer_accounts/{login,signup}`. The legacy body `tenantId` is still accepted (with a fail-closed cross-check) for one release, so existing clients keep working during migration. `GET /api/directory/tenants/lookup` is unchanged.

3. **Auth user & role mutations enforce target-tenant ownership.** `PUT`/`DELETE /api/auth/users`, the user ACL/consents/resend-invite routes, and role create/update/delete now verify the **target** user/role belongs to the actor's tenant (and org scope where applicable). A non-super-admin acting on a foreign-tenant or platform (`tenantId = null`) id now receives `404` (cross-tenant/unknown) or `403` (in-tenant, out-of-allowed-org) instead of silently mutating it. Super-admin (incl. selected-tenant) behavior is unchanged. *Action for downstream:* none unless you relied on the cross-tenant bypass; integrators that assumed a tenant admin could edit arbitrary `userId`s will now be denied (this was unintended).

No DB schema change. No ACL feature IDs were renamed or removed (only enforced). See [`.ai/specs/implemented/2026-06-05-tenant-ownership-and-module-acl-authorization.md`](.ai/specs/implemented/2026-06-05-tenant-ownership-and-module-acl-authorization.md). Enterprise `security` (MFA admin/enforcement) variants are tracked separately in [`.ai/specs/enterprise/implemented/2026-06-05-security-mfa-cross-tenant-authorization.md`](.ai/specs/enterprise/implemented/2026-06-05-security-mfa-cross-tenant-authorization.md).

### Enterprise `security` — MFA admin & enforcement views are now tenant-scoped (#2612)

Same root cause as above, in the enterprise `security` module. Because `security/setup.ts` grants default admins `security.*`, every tenant admin held `security.admin.manage` — which previously let them read/act across **all** tenants. Now enforced (super-admin/platform required for cross-tenant or platform-wide views):

1. **Per-user MFA admin (IDOR closed).** `GET /api/security/users/[id]/mfa/status` and `POST /api/security/users/[id]/mfa/reset` now verify the target user belongs to the actor's tenant — a foreign-tenant target returns `404` even with a valid sudo token (sudo validates the actor, not the target).
2. **MFA compliance.** `GET /api/security/users/mfa/compliance?tenantId=…` no longer prefers a caller-supplied `tenantId`; a non-super-admin requesting a foreign tenant gets `403`.
3. **Enforcement compliance & policies.** `GET /api/security/enforcement/compliance` now requires platform-admin for `scope=platform` (previously it counted users across all tenants) and validates `scope=tenant|organisation` ownership; enforcement policy list/create/update/delete reject foreign-tenant/org scopes for non-super-admins (`403`). The unfiltered `em.find(User, { deletedAt: null })` is unreachable for non-super-admins.

*Action for downstream:* none unless internal tooling relied on a tenant admin viewing other tenants' MFA posture or using `scope=platform` — those calls now require a platform/super-admin. No DB schema change; no ACL feature IDs renamed. Service methods (`MfaAdminService`, `MfaEnforcementService`) gained an **optional** actor-context backstop param — additive, existing callers unaffected. Reuses the core `enforceTenantSelection`/`resolveIsSuperAdmin` helpers, so the enterprise build must be paired with a core that has them (true since ≤ 0.6.4). See [`.ai/specs/enterprise/implemented/2026-06-05-security-mfa-cross-tenant-authorization.md`](.ai/specs/enterprise/implemented/2026-06-05-security-mfa-cross-tenant-authorization.md).

### Scheduler queue targets restricted to authorized safe workers (security)

The scheduler job API previously let any user holding `scheduler.jobs.manage` point a
schedule at **any** registered queue worker with an arbitrary JSON payload, and both
dispatch paths delivered that payload to the worker nearly verbatim — turning the
scheduler into a confused deputy for privileged internal operations (e.g. a scheduled
payload could synthesize Stripe webhook events with attacker-chosen scope).

Queue targeting is now an explicit opt-in:

- A worker declares itself schedulable by adding `schedulerSafe: true` to its
  `WorkerMeta` (`packages/queue`); the module registry propagates the flag and the
  scheduler honors it everywhere:
  - `GET /api/scheduler/targets` advertises only safe queues (response shape unchanged).
  - Create/update via `/api/scheduler/jobs` rejects any other queue with a validation
    error on `targetQueue`.
  - Dispatch re-authorizes before enqueue: module-authored schedules
    (`sourceType: 'module'`) keep working against their own internal queues;
    API-authored schedules may only target safe queues.
- The dispatcher rebuilds tenant/organization authority context server-side. Keys named
  `scope`, `tenantId`, or `organizationId` — plus every `_`-prefixed envelope key — are
  stripped from author-supplied payloads at the root and inside the local-strategy
  `payload` wrapper, then replaced with trusted values derived from the schedule row.
  Module-authored payloads that already stored their own scope equal to the schedule's
  scope (communication channels, integrations, data-sync) behave identically.
- Provenance is now server-owned. `sourceType`/`sourceModule` are no longer accepted
  from API request bodies (unknown keys are dropped silently): schedules created
  through `/api/scheduler/jobs` are always user-authored and stamped with the acting
  user. Module-authored schedules keep targeting internal queues **only while their
  recorded `sourceModule` still owns the queue in the live module registry AND the row
  carries no acting-user stamp** (`created_by_user_id IS NULL`) — `schedulerService.register()`
  never sets one, while every session-authenticated API write does. **Known residual:**
  a row created before the upgrade by a **non-user-bound API key** also lacks that
  stamp and is indistinguishable from a genuine registration at rest; such rows still
  pass the dispatch guard. Audit them after upgrading with
  `yarn mercato scheduler audit-queue-targets`, which lists every module-authored
  queue-target row with its current dispatch verdict so unrecognized ALLOWED entries
  can be disabled. Module-authored schedules also reject API changes to their
  target/payload; unchanged targets are treated as no-ops so operational edits (name,
  schedule, enabled) keep working from the backend UI, and legacy user rows pointing at
  now-unapproved queues can still be disabled from the UI (retargeting or leaving such
  a row active requires an approved queue).
- Error-status changes on `PUT /api/scheduler/jobs`: retargeting onto an unapproved
  queue now returns `422` from the update command instead of a zod `400`, rewriting a
  module-authored schedule's target returns `403`, and saving a user-authored row in a
  way that leaves it active on an unapproved queue returns `422`. Clients asserting on
  `400` for these cases should match the new codes.
- Opted-in targets can declare per-target creator features via
  `schedulerRequiredFeatures` in worker metadata and a payload schema through
  `registerSchedulerQueuePayloadSchema(queue, schema)`; both are enforced when
  creating/updating schedules and re-checked immediately before dispatch. The shipped
  `scheduler-test` QA queue demonstrates the full descriptor (`{ message?: string }`
  plus arbitrary keys).
- Payment webhook processors now fail closed on untrusted dispatch origins: only jobs
  enqueued by the inbound webhook route (signature verified) carry the trusted origin
  marker; scheduler-originated or unmarked jobs are dropped with an error log. Jobs that
  were already sitting in Redis during an upgrade window will be dropped once. The
  route now enqueues the marked payload flat (`queue.enqueue(jobPayload)`), matching
  `Queue.enqueue(data)` semantics across strategies.

**Action required:** if your module relied on users scheduling work onto one of your
queues, add `schedulerSafe: true` to that worker's metadata and validate the schedule
payload shape in the worker; if you enqueued payment webhook jobs from custom code,
migrate that code to the standard webhook route or mark the payload with
`markQueueJobOrigin(payload, 'inbound-webhook')` from
`@open-mercato/shared/lib/queue/dispatchOrigin`.

No database, ACL-feature, API-route-URL, or response-shape changes ship with this fix.

### New `om-prepare-issue` skill (deferred-work capture)

A new bundled skill, [`om-prepare-issue`](.ai/skills/om-prepare-issue/SKILL.md), codifies the "park this idea for later" workflow. Given a free-form feature brief it (1) researches and writes a spec under `.ai/specs/` to `om-spec-writing` standards, (2) opens a **docs-only spec PR** against `develop` (labels `documentation` + `skip-qa`, reusing `om-auto-create-pr` worktree/branch/label mechanics), and (3) opens a **tracking GitHub issue** that links the spec path and the spec PR and names the implementer skill (`om-implement-spec` / `om-auto-fix-issue`) for later pickup. It never implements the feature — the only file it adds is the spec.

The skill is registered in the `automation` tier of [`.ai/skills/tiers.json`](.ai/skills/tiers.json) (alongside `om-auto-create-pr` and `om-auto-fix-issue`) and is also shipped into standalone apps scaffolded by `create-mercato-app` (`packages/create-app/agentic/shared/ai/skills/om-prepare-issue/`).

This is purely additive — no existing skill, slash command, API, DB, or module-contract surface changed.

### `om-auto-review-pr` now posts manual-QA instructions on the `needs-qa → qa` transition

[`om-auto-review-pr`](.ai/skills/om-auto-review-pr/SKILL.md) (and `om-review-prs`, which delegates to it) now posts an **additional PR comment with concrete step-by-step manual QA instructions** whenever it routes an approved PR to the `qa` pipeline state (i.e. `needs-qa` present, `skip-qa` absent). The comment uses the house QA route format from `om-auto-qa-scenarios` — P0/P1/P2 priority tags with **Where to click** / **What to verify** / **What can go wrong** blocks derived from the actual diff.

This is additive: the existing claim, pipeline-label, author-handoff, and completion comments are unchanged; the QA-instructions comment is posted only on the `needs-qa → qa` transition (never on `merge-queue`, `changes-requested`, or other states). No action is required from downstream users beyond re-installing skills (below) to pick up the updated `SKILL.md`.

### How to apply these skill changes downstream

Skill content lives in `.ai/skills/<name>/SKILL.md` and is consumed via per-skill symlinks under `.claude/skills/` and `.codex/skills/`. To pick up the new skill and the updated review behavior:

```bash
# List the tier catalog and what is currently installed
yarn install-skills --list

# Re-run the installer to refresh symlinks for your selected tiers.
# om-prepare-issue and om-auto-review-pr both live in the opt-in `automation` tier:
yarn install-skills --with automation      # default tiers + automation
# or install every tier:
yarn install-skills --all
```

The installer is idempotent and tier-driven (`.ai/skills/tiers.json`) — it adds the new symlink and sweeps stale ones; it never edits skill content. Standalone apps generated by `create-mercato-app` receive `om-prepare-issue` automatically the next time agentic setup runs (`yarn mercato agentic:init`).

This is tooling/docs only; no application runtime, API, DB, or module-contract surface changes.

### OSS optimistic locking default-ON (2026-05-27)

The `updated_at`-based optimistic-locking guard introduced in
[`#1981`](https://github.com/open-mercato/open-mercato/pull/2055) is now
**default ON** for every CRUD entity exposed via `makeCrudRoute`. The
runtime behavior is strictly additive — clients that do not send the
`x-om-ext-optimistic-lock-expected-updated-at` header continue to pass
through unchanged — but downstream operators and module authors should
review the following before deploying:

#### What changed

- `parseOptimisticLockEnv(undefined | '' | '   ')` now returns
  `{ mode: 'all' }` (previously `{ mode: 'off' }`). The platform DI
  bootstrap registers a default `crudMutationGuardService` that consults
  the global reader store, which the CRUD factory's
  `registerOptimisticLockReaderIfAbsent` populates at module-load time.
- `OM_OPTIMISTIC_LOCK=off` (case-insensitive; also `false` / `0` /
  `no` / `disabled` / `none`) now disables the guard explicitly.
  Allow-list values (`OM_OPTIMISTIC_LOCK=customers.company,sales.order`)
  continue to work; they narrow coverage to the listed `resourceKind`s.
- `packages/core/src/modules/customers/di.ts` and
  `packages/core/src/modules/sales/di.ts` no longer register their own
  `crudMutationGuardService` — the platform default suffices. They keep
  the hand-wired `registerOptimisticLockReaders(...)` call (companies/
  people use a `kind` discriminator on the polymorphic
  `customer_entities` table, so the generic reader cannot match).

#### When you might see a change in behavior

Only when *all four* of these are true:

1. Your deployment has not set `OM_OPTIMISTIC_LOCK` explicitly.
2. A page issues `PUT` / `PATCH` / `DELETE` with the optimistic-lock
   header set (via `CrudForm` with `optimisticLockUpdatedAt`, or by
   calling `buildOptimisticLockHeader(...)` directly).
3. The header's timestamp does not match the row's current `updated_at`.
4. The route is registered through `makeCrudRoute` (i.e. it picks up
   the auto-registered generic reader).

In that case the mutation now responds with `409` and the structured
body `{ error: 'record_modified', code: 'optimistic_lock_conflict',
currentUpdatedAt, expectedUpdatedAt }` instead of silently winning the
race. Pages built on `CrudForm` already render the localized
`ui.forms.flash.recordModified` flash; custom callers should pin against
`code: 'optimistic_lock_conflict'` (via `extractOptimisticLockConflict`).

#### How to opt out

Set the env var explicitly:

```bash
OM_OPTIMISTIC_LOCK=off
```

Restart the app/dev server — the env is read once at module-load time.

#### Custom modules that registered their own `crudMutationGuardService`

If you wrote a custom module that registers `crudMutationGuardService`
in its `di.ts`, your registration still wins (Awilix replaces same-key
registrations, and module DI runs after the platform default in
`createRequestContainer`). No changes required.

#### Custom modules that built on the old `parseOptimisticLockEnv` default

If your code branches on `parseOptimisticLockEnv(undefined).mode === 'off'`
to short-circuit, that branch now returns `'all'`. Audit any
`if (config.mode === 'off')` paths that fed off the parser default; the
guard's own runtime check (`config.mode === 'off' → PASS`) is unchanged
and still does the right thing.

### Deprecations

#### `GET /api/customers/assignable-staff` → `GET /api/staff/team-members/assignable`

The customer-flow assignable-staff endpoint now lives in the staff module under its canonical URL `/api/staff/team-members/assignable`. The legacy URL `/api/customers/assignable-staff` still works but returns `308 Permanent Redirect` to the new URL with the original query string preserved. RBAC is unchanged (`customers.roles.view` page guard + `customers.roles.manage`/`customers.activities.manage` handler check) so existing role assignments keep working.

```ts
// before
const data = await readApiResultOrThrow('/api/customers/assignable-staff?pageSize=20')

// after
const data = await readApiResultOrThrow('/api/staff/team-members/assignable?pageSize=20')
```

The legacy URL will stay around for at least one minor version and be removed no earlier than the next major release. Update in-tree consumers now; external HTTP clients that follow `308` redirects do not need changes.

See [`.ai/specs/implemented/2026-05-08-staff-decouple-from-core.md`](.ai/specs/implemented/2026-05-08-staff-decouple-from-core.md) for the full migration plan.

### AI coding skills renamed with the `om-` prefix

Every bundled AI coding skill is now namespaced with an `om-` prefix, both under the repo's `.ai/skills/` directory and in the standalone-app scaffolding generated by `create-mercato-app` (`packages/create-app/agentic/shared/ai/skills/`). This avoids collisions with skills a downstream team adds to their own project and matches the `@open-mercato/*` package naming convention.

The rename is purely mechanical — **prepend `om-` to the skill folder name and its `name:` frontmatter**. Skill content and triggers are unchanged. Affected skills:

```
auto-continue-pr            → om-auto-continue-pr
auto-continue-pr-loop       → om-auto-continue-pr-loop
auto-create-pr              → om-auto-create-pr
auto-create-pr-loop         → om-auto-create-pr-loop
auto-fix-github             → om-auto-fix-github
auto-qa-scenarios           → om-auto-qa-scenarios
auto-review-pr              → om-auto-review-pr
auto-sec-report             → om-auto-sec-report
auto-sec-report-pr          → om-auto-sec-report-pr
auto-update-changelog       → om-auto-update-changelog
auto-upgrade-0.4.10-to-0.5.0 → om-auto-upgrade-0.4.10-to-0.5.0
backend-ui-design           → om-backend-ui-design
check-and-commit            → om-check-and-commit
code-review                 → om-code-review
create-agents-md            → om-create-agents-md
create-ai-agent             → om-create-ai-agent
dev-container-maintenance   → om-dev-container-maintenance
ds-guardian                 → om-ds-guardian
fix                         → om-fix
fix-specs                   → om-fix-specs
implement-spec              → om-implement-spec
integration-builder         → om-integration-builder
integration-tests           → om-integration-tests
merge-buddy                 → om-merge-buddy
migrate-mikro-orm           → om-migrate-mikro-orm
open-pr                     → om-open-pr
pre-implement-spec          → om-pre-implement-spec
review-prs                  → om-review-prs
root-cause                  → om-root-cause
skill-creator               → om-skill-creator
smart-test                  → om-smart-test
spec-writing                → om-spec-writing
sync-merged-pr-issues       → om-sync-merged-pr-issues
verify-in-repo              → om-verify-in-repo
```

The create-app scaffolding also ships these standalone-only skills under the same prefix: `om-data-model-design`, `om-eject-and-customize`, `om-module-scaffold`, `om-system-extension`, `om-trim-unused-modules`, `om-troubleshooter`.

What you need to do:

- **Slash-command invocations** change accordingly, e.g. `/auto-create-pr` → `/om-auto-create-pr`, `claude "/module-scaffold"` → `claude "/om-module-scaffold"`.
- **Scripts, docs, or AGENTS.md files** that reference a skill by name or by `.ai/skills/<name>/SKILL.md` path must adopt the `om-` prefix. A one-shot rewrite over your own tree:

  ```bash
  # Update .ai/skills/<name> path references to the om- prefix (review the diff before committing)
  grep -rlE '\.ai/skills/(auto-|backend-ui-design|check-and-commit|code-review|create-|dev-container|ds-guardian|fix|implement-spec|integration-|merge-buddy|migrate-mikro-orm|open-pr|pre-implement-spec|review-prs|root-cause|skill-creator|smart-test|spec-writing|sync-merged-pr-issues|verify-in-repo)' . \
    | xargs sed -i -E 's#(\.ai/skills/)(auto-|backend-ui-design|check-and-commit|code-review|create-|dev-container|ds-guardian|fix|implement-spec|integration-|merge-buddy|migrate-mikro-orm|open-pr|pre-implement-spec|review-prs|root-cause|skill-creator|smart-test|spec-writing|sync-merged-pr-issues|verify-in-repo)#\1om-\2#g'
  ```

- **Custom skills you authored** are unaffected — only the bundled Open Mercato skills moved.

This is tooling/docs only; no application runtime, API, DB, or module-contract surface changes.

---

## 0.6.1 → 0.6.2 (2026-05-19)

No actionable dependency upgrades for downstream user code. See
[`CHANGELOG.md`](CHANGELOG.md) for release highlights.

---

## 0.6.0 → 0.6.1 (2026-05-13)

No actionable dependency upgrades for downstream user code. See
[`CHANGELOG.md`](CHANGELOG.md) for release highlights.

---

## 0.5.0 → 0.6.0 (2026-05-06)

This window carries the MikroORM v6 → v7 migration
([#1513](https://github.com/open-mercato/open-mercato/pull/1513)), the last of the three
majors that were deferred out of the 0.5.0 consolidation. No other dependency majors
shipped in this window.

### Breaking dependency changes that may affect user code

#### `@mikro-orm/*` `^6.6.10` → `^7.0.10`

v7 is ESM-only, dropped Knex for [Kysely](https://github.com/kysely-org/kysely), moved
decorators out of `@mikro-orm/core`, and removed the default `ReflectMetadataProvider`.
Every downstream module with entities, raw SQL, or a standalone ORM bootstrap needs
changes. The full mechanical recipe (incl. tests/Jest setup) lives in the companion skill
[`.ai/skills/om-migrate-mikro-orm/SKILL.md`](.ai/skills/om-migrate-mikro-orm/SKILL.md); the
highlights are:

Decorators moved — import decorators from `@mikro-orm/decorators/legacy`; keep
`OptionalProps`, `Collection`, `EntityManager`, `FilterQuery`, `RequiredEntityData`, etc.
on `@mikro-orm/core`:

```ts
// before
import { Entity, PrimaryKey, Property, ManyToOne, OptionalProps } from '@mikro-orm/core'

// after
import { OptionalProps } from '@mikro-orm/core'
import { Entity, ManyToOne, PrimaryKey, Property } from '@mikro-orm/decorators/legacy'
```

`persistAndFlush` / `removeAndFlush` removed — chain instead:

```ts
// before
await em.persistAndFlush(entity)
await em.removeAndFlush(entity)

// after
await em.persist(entity).flush()
await em.remove(entity).flush()
```

Jest mocks must be updated accordingly (`persist: jest.fn().mockReturnThis(), flush: jest.fn()`).

Knex → Kysely — `em.getConnection().getKnex()` is gone; use `em.getKysely<any>()` and the
Kysely query builder. Operators are mandatory (`.where('col', '=', val)`), JSONB needs
`` sql`${JSON.stringify(doc)}::jsonb` ``, `knex.fn.now()` becomes `` sql`now()` ``, and
aggregate results come back as strings (wrap `count()` rows in `Number(...)`). Upserts use
`.onConflict(oc => oc.columns([...]).doUpdateSet({...}))`.

Migrator API renamed — `orm.getMigrator()` → `orm.migrator`,
`migrator.createMigration()` → `migrator.create()`,
`migrator.getPendingMigrations()` → `migrator.getPending()`.

ORM bootstrap (if you call `MikroORM.init` yourself) — register the metadata provider
explicitly, pass `EntityManager` as a generic, and reshape the pool config:

```ts
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { PostgreSqlDriver, EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'

await MikroORM.init<PostgreSqlDriver, PostgreSqlEntityManager<PostgreSqlDriver>>({
  driver: PostgreSqlDriver,
  metadataProvider: ReflectMetadataProvider, // v7 no longer installs this by default
  pool: { min, max, idleTimeoutMillis },     // acquireTimeoutMillis / destroyTimeoutMillis removed
  driverOptions: { connectionTimeoutMillis, ssl },
  entities,
})
```

Without `ReflectMetadataProvider` the legacy decorators silently emit wrong column
metadata at runtime.

Stricter typing — v7 tightens `FilterQuery<T>` / `RequiredEntityData<T>`. Expect to add
occasional casts, wrap ambiguous generic filters with `NoInfer<T>`, and watch out for
`em.create(Entity, { ...spread, override })`: v7's inference exposes cases where a
trailing spread silently overwrites computed fields — put the spread first.

Jest / ESM — v7 uses `import.meta.resolve`, which `ts-jest` on CJS can't run. The repo
ships [`scripts/jest-mikroorm-transformer.cjs`](scripts/jest-mikroorm-transformer.cjs);
wire it in every standalone `jest.config.cjs` and bump `tsconfig` `target` to `ES2022`:

```js
transform: { '^.+\\.(t|j)sx?$': '<rootDir>/../../scripts/jest-mikroorm-transformer.cjs' },
transformIgnorePatterns: ['node_modules/(?!(@mikro-orm)/)'],
```

---

## 0.4.10 → 0.5.0 (2026-04-21)

Release context:
- Biggest Open Mercato release so far
- More than 250 fixes and improvements delivered after the Hackathon in Sopot
- Includes several major dependency upgrades, which is why `UPGRADE_NOTES.md` was added
  for this release window

This window bundles the consolidated Dependabot dependency bumps from
[#1620](https://github.com/open-mercato/open-mercato/pull/1620) (minor/patch) and
[#1621](https://github.com/open-mercato/open-mercato/pull/1621) (major), migrated to
`develop` in [#1625](https://github.com/open-mercato/open-mercato/pull/1625).

Three major bumps with deep platform surface impact were **deliberately reverted** and are
**NOT** part of 0.5.0 — they remain on their 0.4.10 versions and are tracked as separate
dedicated upgrades. See [Deferred majors](#deferred-majors) below.

Companion skill: [`om-auto-upgrade-0.4.10-to-0.5.0`](.ai/skills/om-auto-upgrade-0.4.10-to-0.5.0/SKILL.md).

### Breaking dependency changes that may affect user code

#### `meilisearch` `^0.55` → `^1.0`

The exported client class was renamed from `MeiliSearch` to `Meilisearch` (lowercase `s`),
and the package switched to pure ESM (`"type": "module"`).

Code changes:

```ts
// before
import { MeiliSearch } from 'meilisearch'
const client = new MeiliSearch({ host, apiKey })

// after
import { Meilisearch } from 'meilisearch'
const client = new Meilisearch({ host, apiKey })
```

Jest configuration (ESM): Jest's default `transformIgnorePatterns` skips `node_modules`.
Since `meilisearch@1` ships pure ESM, add an allow-list so `ts-jest`/`babel-jest` can
transform it:

```js
// apps/<your-app>/jest.config.cjs
module.exports = {
  // ...
  transformIgnorePatterns: [
    '/node_modules/(?!meilisearch)/',
    '\\.pnp\\.[^\\/]+$',
  ],
}
```

#### `stripe` `^17` → `^22`

The `Stripe.LatestApiVersion` namespace constant was removed and the zero-argument
`stripe.accounts.retrieve()` was replaced by `stripe.accounts.retrieveCurrent()`.

Code changes:

```ts
// before
import Stripe from 'stripe'
const stripe = new Stripe(apiKey, {
  apiVersion: apiVersion as Stripe.LatestApiVersion,
})
const account = await stripe.accounts.retrieve()

// after
import Stripe from 'stripe'
type StripeConfig = NonNullable<ConstructorParameters<typeof Stripe>[1]>
const stripe = new Stripe(apiKey, {
  apiVersion: apiVersion as StripeConfig['apiVersion'],
})
const account = await stripe.accounts.retrieveCurrent()
```

Also bumped in lock-step: `@stripe/react-stripe-js` `^3` → `^6`, `@stripe/stripe-js`
`^7` → `^9`. Consult Stripe's own migration guides for component-level API changes.

#### `lucide-react` `^0.556` → `^1.8`

Brand icons `Linkedin` and `Twitter` were removed for trademark reasons. Replace with
a semantic substitute (the platform uses `Briefcase` for LinkedIn-style links and
`AtSign` for Twitter-style handles):

```tsx
// before
import { Linkedin, Twitter } from 'lucide-react'

// after
import { Briefcase, AtSign } from 'lucide-react'
```

Other lucide icon name stabilizations landed in the v1 cut — check your imports
against https://lucide.dev/icons if you see "module has no exported member" errors.

Server-side navigation metadata:

If you store page, sidebar, or settings-navigation icons in backend metadata that is
serialized on the server, do **not** pass Lucide component references or JSX elements such
as `icon: Users` or `icon: <Users />`. After the v1 upgrade these can cross the
server/client boundary and break routes such as `/api/auth/admin/nav`.

Use one of these patterns instead:

```ts
// preferred for backend/page metadata
icon: 'users'
```

```ts
// also safe when you need a custom shape
const usersIcon = React.createElement(
  'svg',
  { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
  React.createElement('path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' }),
  React.createElement('circle', { cx: 9, cy: 7, r: 4 }),
)

icon: usersIcon
```

If your admin navigation starts failing with an error about calling
`node_modules/lucide-react/dist/esm/Icon.js` from the server, audit every metadata-driven
icon in that nav path and replace component references with icon names or inline SVG.

#### `react-markdown` `^9` → `^10`

The `className` prop was removed from `<ReactMarkdown>`. Wrap the invocation in a
`<div>` that carries the class instead:

```tsx
// before
<ReactMarkdown className="prose" remarkPlugins={plugins}>{body}</ReactMarkdown>

// after
<div className="prose">
  <ReactMarkdown remarkPlugins={plugins}>{body}</ReactMarkdown>
</div>
```

#### `cron-parser` `^4` → `^5`

The default-export factory was removed. `parseExpression` is no longer a function exposed
on the default import — use the named `CronExpressionParser.parse` static method:

```ts
// before
import parser from 'cron-parser'
const expr = parser.parseExpression('*/5 * * * *')

// after
import { CronExpressionParser } from 'cron-parser'
const expr = CronExpressionParser.parse('*/5 * * * *')
```

The returned iterator shape (`next()`, `prev()`, `hasNext()`, `hasPrev()`) is unchanged.

#### `@simplewebauthn/server` `^11` → `^13` (and `@simplewebauthn/types` `^11` → `^12`)

Function signatures were narrowed from `Uint8Array` to `Uint8Array<ArrayBuffer>`. A
`TextEncoder().encode(...)` result or a `new Uint8Array(Buffer.from(...))` result is
typed `Uint8Array<ArrayBufferLike>` and is no longer assignable. Coerce with `.slice()`:

```ts
// before
function toWebAuthnUserId(userId: string): Uint8Array {
  return new TextEncoder().encode(userId)
}
function base64UrlToBytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'base64url'))
}

// after
function toWebAuthnUserId(userId: string) {
  return new TextEncoder().encode(userId).slice()
}
function base64UrlToBytes(value: string) {
  return new Uint8Array(Buffer.from(value, 'base64url')).slice()
}
```

Several exported types also moved from `@simplewebauthn/types@11` to `@simplewebauthn/types@12`.
If you imported passkey types directly, re-run `tsc` — the message is usually the rename is
transparent once the new version is installed.

#### `recharts` `^2` → `^3`

recharts 3 dropped several default props (e.g. `isAnimationActive`) and tightened the
`ResponsiveContainer` width/height typing. If you render charts in a custom module, expect
to audit any non-default props, particularly custom `Tooltip`/`Legend` content renderers,
which now receive slightly different payload shapes. No helper is provided here — review
https://recharts.org upgrade notes.

#### `rate-limiter-flexible` `^9` → `^11`

Two back-to-back major releases. The constructor options object is mostly compatible; the
main breakage is around the deprecated `pointsConsumed` return field and the strictened
Redis client option type (`useRedisPackage`/`storeClient` unioning). Audit any direct
consumers — the platform itself uses this transitively; user modules that wire their own
`RateLimiterRedis` instance are the ones to watch.

#### `framer-motion` `^11` → `^12`

Most `motion.<el>` call sites continue to work. The layout animation engine was rewritten
and some auto-animated layout transitions now behave slightly differently at the pixel
level. Bug-for-bug parity is not guaranteed; verify any long-running, scroll-triggered, or
gesture-driven animations after upgrading.

#### `glob` `^11` → `^13`

Node 20+ now required. The `Glob` class `matchBase` option was renamed to `matchBases`; the
function signature already accepted `signal` and `withFileTypes`. If you used the
`globSync()` one-shot helper, no code change is needed.

#### `esbuild` `^0.25` → `^0.28`

Only affects build tooling in workspace packages that ship a standalone bundle
(`packages/create-app`, `packages/cli`, `packages/checkout`, `packages/scheduler`,
`packages/webhooks`, `packages/sync-akeneo`). The 0.25→0.28 window made `--outdir` with a
non-existent directory error (previously it silently created it); ensure your build scripts
`mkdir -p` explicitly. No runtime behavior change.

#### `eslint` `^9` → `^10`

Flat config is now the only config format (`.eslintrc.*` is removed). If you still ship a
legacy `.eslintrc.js` in a user module, migrate it to `eslint.config.mjs`. ESLint 10 also
drops Node 18 support — make sure your CI runs Node 20+ at minimum.

#### `rimraf` `^5` → `^6`

Pure tooling change. The default-exported function is now async-only and no longer accepts
the legacy callback signature. If you invoke `rimraf` from a build script, `await` it.

#### `@docusaurus/*` `^3.9` → `^3.10`

Minor bump. No user code changes. The consolidation pins `webpack` to `5.104.1` via
root-level `resolutions` because `webpackbar@6.0.1` (a transitive of `@docusaurus/core@3.10`)
is incompatible with webpack `5.106.x`'s stricter `ProgressPlugin` schema. The pin can be
dropped once `webpackbar` ships a fix or Docusaurus bumps it.

#### AI SDK family

`@ai-sdk/amazon-bedrock` `^4.0.8` → `^4.0.96`, `@ai-sdk/anthropic` `^3.0.12` → `^3.0.71`,
`@ai-sdk/cohere` `^3.0.4` → `^3.0.30`, `@ai-sdk/google` `^2` → `^3`, `@ai-sdk/mistral`
`^3.0.5` → `^3.0.30`, `@ai-sdk/openai` `^3.0.5` → `^3.0.53`, `ai` `^6.0.0` → `^6.0.168`,
`ai-sdk-ollama` `3.0.0` → `3.8.3`.

`@ai-sdk/google` is the only major bump here. v3 renamed the default model factory export
and tightened the tool-call result shape; if you import `google` directly and call `.tool()`
or pass a custom fetch, verify against v3 release notes.

#### Miscellaneous smaller bumps (no known user-code impact)

- `next` `16.2.3` → `16.2.4`, `react`/`react-dom` `19.2.1` → `19.2.5`.
- `@tanstack/react-query` `^5.90.12` → `^5.99.2`.
- `@types/node` `^20`/`^24` → `^25`, `@types/react` `^19.2.7` → `^19.2.14`.
- `newrelic` `^13.16` → `^13.19`, `dotenv` `^17.2.3` → `^17.4.2`, `resend` `^6.5.2` → `^6.12.0`.
- `@tailwindcss/postcss` and `tailwindcss` `^4.1.17` → `^4.2.2`, `tailwind-merge` `^3.4.0` → `^3.5.0`.
- `better-sqlite3` `^12.5` → `^12.9`, `bullmq` `^5.34` → `^5.75`, `ioredis` `^5.8` → `^5.10`.
- `zod` `^4.1.13` → `^4.3.6`, `semver` `^7.7.3` → `^7.7.4`, `testcontainers` `^11.12` → `^11.14`.
- `jest` `^30.2` → `^30.3`, `jest-environment-jsdom` `^30.2` → `^30.3`, `ts-jest` `^29.4.6` → `^29.4.9`.
- `eslint-config-next` `16.1.7` → `16.2.4`.
- `@react-email/components` `^1.0.1` → `^1.0.12`, `react-email` `^5.2.10` → `^6.0.0`.
  react-email v6 changed the CLI entry from `email` to `react-email`; if you scripted the
  CLI, update the command name.
- `@uiw/react-markdown-preview` `^5.1.5` → `^5.2.0`, `@uiw/react-md-editor` `^4.0.11` → `^4.1.0`.
- `openid-client` `^6.3.3` → `^6.8.3`, `otpauth` `9.4.1` → `9.5.0`.
- `@modelcontextprotocol/sdk` `^1.26` → `^1.29`.

### Deferred majors

These majors were bumped by Dependabot but **reverted** before merging because their
migration cost crosses the platform's contract surface. They are not part of 0.5.0 and
are tracked as follow-up work:

| Package | Current pin | Dependabot proposed | Why deferred |
|---------|-------------|---------------------|--------------|
| `@mikro-orm/*` | `^6.6.10` | `^7.0.11` | v7 drops decorator re-exports and `persistAndFlush`/`removeAndFlush`, requires invasive migration across every `data/entities.ts` and all write paths — **addressed in the [0.5.0 → 0.6.0](#050--060-2026-05-06) window** |
| `typescript` | `^5.9.3` | `^6.0.3` | v6 deprecates `moduleResolution=node10` (`error TS5107`) across every package `tsconfig.json`; fix requires either `"ignoreDeprecations": "6.0"` everywhere or a real migration to `bundler`/`node16` |
| `awilix` | `^12.0.5` | `^13.0.3` | v13 changed the `Cradle` generic default from `any` to `{}`, which makes every `container.resolve('em')` return `unknown` at 100+ DI call sites with no code change |

When a dedicated spec and migration PR land for one of these, it will be listed in its own
`0.x.y → 0.x.(y+1)` window in this document and the corresponding `auto-upgrade-...` skill
will cover it.

---

## Template for future entries

```md
## X.Y.Z → X.Y.(Z+1) (unreleased)

Companion skill: [`om-auto-upgrade-X.Y.Z-to-X.Y.(Z+1)`](.ai/skills/om-auto-upgrade-X.Y.Z-to-X.Y.(Z+1)/SKILL.md).

### Breaking dependency changes that may affect user code

#### `<package>` `^<from>` → `^<to>`

<one paragraph describing the breakage>

```ts
// before
<...>

// after
<...>
```
```

When opening a PR that bumps a dependency across a major boundary, add an entry here in
the same PR. The `auto-upgrade-...` skill for the window picks up entries from this file;
keep the headings stable (exactly `#### \`<package>\` \`^<from>\` → \`^<to>\``) so the
skill can parse them.

## Credential policy enforcement (#3821)

Supplied plaintext setup passwords, explicit derived-account environment overrides, and customer password creation/reset/change now follow the configured shared password policy. Production `auth setup` no longer honors weak-password skip aliases; provide a compliant password instead. Existing hashes and login inputs are unchanged. Explicit development-only demo/skip flows and trusted prehashed imports remain supported.

The isolated integration runner retains its historical disposable fixture credentials. It uses an explicit fixture password policy only in its database-initialization subprocess; the app and test subprocesses retain the configured runtime policy. This does not relax production credential validation or change existing hashes/login behavior.

Client applications must send compliant passwords for customer signup, invitation acceptance, reset confirmation, password change, administrator creation and administrator reset, and handle validation failures without retrying the rejected value. Operators and direct setup-service callers must supply policy-compliant plaintext passwords and explicit derived-account overrides; production bootstrap scripts must stop relying on all four skip aliases and handle primary validation exit code 2. Review credentials created under the former bypass and rotate them through authorized flows when appropriate; this update does not rotate stored credentials. Piotr Karwatka (@pkarw) approved the scoped direct-setup/customer security exception on 2026-11-13; see [migration and compatibility scope](.ai/specs/2026-11-12-credential-policy-enforcement.md#migration--backward-compatibility).

### Access-log overload admission

The new access-log backlog cap reserves capacity across tenants: one tenant can occupy at most half of `AUDIT_LOGS_MAX_PENDING` (rounded down), shared across its organizations. Values below 2 fall back to 256. Global saturation can still drop best-effort audit writes. Existing retention sweeps no longer hold unrelated writers open; `flushAccessLog()` still drains rotation during shutdown.


## Setup service isolation and remote database acknowledgement

Without a service flag `yarn setup` reuses configured services that answer and
verify, starts Compose on the configured ports when nothing answers, and starts
an isolated stack on free ports when the configured ports are held by something
unusable (another checkout's containers, rejected credentials). Without Docker
and without usable services it stops with a link to the README "Without Docker"
guide. Explicit flags (`--infra`, `--random-ports`, `--ephemeral`, `--no-infra` /
`--reuse-services`) are unchanged. Setup now claims the workspace dev session
before touching `.env` or containers; a second setup in a running checkout stops.

Before migrations or initialization against a non-loopback PostgreSQL target,
provide `--allow-remote-database=host:port/database` matching the target printed
by the guard. A bare flag prompts only in a terminal. Actual driver connection
parameters and the authorized connection snapshot determine the child target.

Isolated services use independent generated credentials and pinned images.
Random-stack v2 credentials are saved in ignored `.env` values and reused on
reruns. The `mercato-local-v2-*` namespace starts separate volumes; old random
stacks/data remain available and are not deleted or migrated. Development
bindings default to loopback. Explicit nonlocal Redis bindings require a Redis
password and matching URLs. Full-Docker deployment bindings are unchanged.

## Staff logout redirect status correction (2026-11-05, #7383)

`POST /api/auth/logout` now returns `303 See Other` with the same login Location, so browsers navigate with GET and reloading the login page does not resubmit a form. This supersedes the 307 status in the earlier logout notes, including refresh-cookie-only and cookieless requests.

**Action for integrators:** accept 303 instead of asserting 307 and follow Location with GET. Operators need no configuration or database migration. Session revocation, cookie expiry and events retain their current behavior, and other users of the shared redirect helper still default to 307. See [spec](.ai/specs/2026-11-05-logout-post-redirect.md).

## Production bootstrap superadmin credentials (#7809)

With `NODE_ENV=production`, `mercato init` now rejects missing, blank, or built-in placeholder superadmin passwords and enforces the configured `OM_PASSWORD_*` policy. `--skip-password-policy` and `--allow-weak-password` no longer bypass it in production. Development and test defaults remain unchanged.

Operators using starter or generated-app full-app Compose deployments must set a unique `OM_INIT_SUPERADMIN_PASSWORD` securely before first initialization or reinstall; the Compose `password` fallback is only usable outside production. Existing initialized databases still support `--skip-if-initialized` without bootstrap credentials. Bootstrap scripts must supply the secret via environment or `--password` and handle initialization failures. Do not store secrets in source control or logs.

This does not rotate existing credentials. If a deployment previously initialized with a predictable password, rotate the superadmin credential and review account access separately. No schema migration is needed. See [the specification](.ai/specs/2026-11-06-production-bootstrap-credentials.md#migration--backward-compatibility). Maintainer @pkarw approved the production-only emergency security exception on 2026-11-06; see the specification for the approval record. QA and validation remain required.

### Explicit acknowledgment for unprotected key rotation

`mercato entities rotate-encryption-key` now stops before mutation when Enterprise resumable encrypted recovery and correctness verification are unavailable. Operators must retain a tested independent backup and all prior keys, then rerun with `--acknowledge-unprotected-key-rotation` if accepting unprotected rotation. Automation must provide that exact flag on every mutating invocation; `--yes`, `--force`, environment toggles and saved preferences do not substitute. `--dry-run` remains read-only and needs no acknowledgment. The warning remains visible after acknowledgment. Licensed deployments can instead configure the protection service, which blocks success if recovery or verification fails and never silently falls back. No keys are automatically retired; existing scopes, old-key handling and CAS protections remain required.

**Authorization (2026-11-12):** The owner approved this immediate CLI safety amendment for specs #8910/#9328 and confirmed Enterprise/commercial implementation rights. It applies specifically to the rotation acknowledgment and protection gate; it grants no blanket Emergency Security Exception waiver. See [specification #9328](https://github.com/open-mercato/open-mercato/pull/9328).

## Private next-interaction subjects (#8888)

Shared customer projections now return a NULL name for explicitly private email
interactions. The owner and temporarily authorized shared-mail readers still see
the subject in authorized interaction views. Historical undo/redo also redacts a
private or unresolved linked name. Clients should retain their unnamed-interaction
fallback; public/legacy/non-email subjects and manual names remain supported.

Apply the accompanying forward-only data migration and complete its declared
customer entity/profile query-index rebuilds before reopening affected reads.
Rebuild any configured fulltext/vector provider that previously indexed these
fields and verify synthetic old subjects are gone before reopening search. The
migration clears opaque encrypted values without decrypting them; rollback does
not restore private subjects. No schema, startup or configuration-format change.
See `.ai/specs/2026-11-07-private-next-interaction-projections.md` for validation limits.

## Setup verifies encryption before database reuse (#8913)

Setup migrations, initialization, reinstall and development recovery migrations now inspect existing database ciphertext with the configured tenant KMS and Forms key adapter before writes. Correct PostgreSQL credentials alone no longer permit reuse. Both monorepo and refreshed standalone setup scripts include this guard, including container initialization, migrations and role-ACL synchronization.

Keep the original `TENANT_DATA_ENCRYPTION` configuration, fallback/application key, historical Vault tenant keys and Forms master key. The starter preserves existing key/KMS configuration. Only a fresh, unconfigured environment with neither env file receives a unique new fallback key, shared by root and app configuration. Restore the original configuration; do not regenerate keys, rotate them, or use reinstall to bypass a rejection. No key or ciphertext migration is performed by the preflight.

Empty/new databases and migration-bookkeeping-only databases proceed normally. Populated plaintext-only databases need read-only resolution of existing tenant keys when encryption is enabled; they are reported as having no ciphertext proof. Unavailable KMS, missing keys, unknown scopes/formats, denied reads, RLS/foreign tables, unsupported binary stores, or proof exceeding 100,000 sampled candidate rows / 64 MiB / 60 seconds or 32 nesting levels block reuse. Custom Forms DI adapters and custom system encryption stores require administrator review; app bootstrap is deliberately not invoked. Use a separate empty database when the existing environment cannot be verified. Stop concurrent application writers during setup; a preflight snapshot cannot prevent external key rotation or subsequent concurrent writes. External encrypted files/object stores are outside the database proof.

Existing standalone applications must refresh `scripts/dev.mjs` and add `scripts/dev-encryption-preflight.mjs` together with the matching installed helper packages. No production dependency or database migration is required.

Container compatibility refusals exit with status `78` and are fatal even before role-ACL synchronization. Custom `SYNC_ROLE_ACLS_COMMAND` implementations should reserve status `78` for fatal configuration failures; other nonzero ACL-sync statuses retain the existing warning behavior.

The compatibility proof authenticates at most five candidate rows per store/key scope using server-side filtering; total plaintext table size is not a transfer limit. Known Documents CRDT binary columns are excluded. This is not a full historical ciphertext audit: unreadable values outside a sample may remain, and normal per-record runtime guards still apply. Optional dev auto-migrations warn and skip writes on a compatibility refusal; explicit setup/container initialization and migrations remain blocking.

## Customer comment update attribution (#8759)

Customer-comment body edits preserve the persisted author when `authorUserId` is omitted. Ordinary staff and API keys can no longer reassign or clear attribution through `customers.comments.update` / `PUT /api/customers/comments`; supplied author input is ignored while authorized body edits continue. API keys cannot override this even with superadmin privileges.

**Client migration:** omit `authorUserId` for body edits. Intentional corrections require a non-API-key superadmin session and an explicit active user in the comment's tenant, or explicit null to clear attribution. Omitted authors and unchanged historical authors remain intact.

**Operator migration:** no database or startup changes are needed. Existing authors and audit history are not rewritten; review earlier attribution changes against independent evidence because prior unrestricted edits may have made stored attribution unreliable. API keys remain usable for ordinary edits but cannot perform attribution corrections.

**Compatibility:** Piotr Karwatka (@pkarw) explicitly approved the Emergency Security Exception on 2026-11-12, waiving deprecation steps 1–3 for this STABLE API/command narrowing; the dated ledger records the approval. No bridge can retain the old unrestricted assignment safely. See [the focused spec](.ai/specs/2026-11-05-customer-comment-author-attribution.md).

### MFA method encryption (#3854)

With tenant encryption enabled, Security now encrypts MFA method secrets and provider metadata, including legacy TOTP seeds. Apply the additive `secret_hash` migration before deploying the new writes; regenerate module registries. In-flight plaintext pending setups remain compatible and new setups use the lookup hash. The MFA methods list returns public provider metadata without the private legacy TOTP seed. Do not roll back to code that cannot decrypt these fields.

The SQL migration registers existing enabled scopes; it cannot encrypt historical seeds. During the established encryption maintenance window, preview `mercato entities rotate-encryption-key --tenant <tenant UUID> --dry-run`, then run without `--dry-run` and without an old key for every affected tenant, following the existing maintenance safety gates. Restart replicas and verify no plaintext remains. Disabled encryption/maps remain unchanged. This does not erase old backups or log snapshots; suspected exposure requires re-enrollment. See [the rollout spec](.ai/specs/enterprise/2026-11-07-mfa-secret-encryption.md).

## Workflow event emission requires module opt-in (#9134)

Review stored `EMIT_EVENT` activities before rollout. For a custom business signal,
declare its exact event ID with `workflowEmittable: true` after checking that its
subscribers accept tenant-authored data. Route privileged state changes through the
owning module's authorized operation. The instance supplies tenant and organization
scope on every workflow emission.

Upgrade application and event worker processes together. Gateway status and index
jobs created before this change may lack trusted scope and will fail closed. Reconcile
incomplete payment statuses from the gateway provider and resubmit necessary index
work through the index API or CLI. Custom server-side event producers for these jobs
must pass trusted scope in emit options. An all-tenant reindex requires
`tenantId: null` and `allowAllTenants: true` in those options.

## MCP Code Mode execution requires explicit direct mode

MCP hides Code Mode `execute` when the mutation mode is unset, including reads through that tool. Code Mode discovery and typed tools retain their existing exposure rules. Clients can switch to typed read or write tools, including the approval workflow when configured. Operators who intentionally permit direct Code Mode execution can set `OM_MCP_MUTATION_MODE=direct` or pass `--mutation-mode direct`. The full-app Compose manifests forward the variable from the project environment to both the app and the MCP sidecar. Hosts supplying an exposure configuration programmatically must set `explicitDirectMode: true` together with `mutationMode: 'direct'`.

## Task fields (#9142)

Staff and portal task completion (`POST /api/workflows/tasks/:id/complete`, `POST /api/workflows/portal/tasks/:id/complete`) now refuse, with HTTP 400, any `formData` key the task's form schema does not declare, and every engine-reserved key (`__`-prefixed keys, `_pendingAsyncActivities`). The response lists the refused keys in `invalidFields`. Previously every submitted key was merged into the run context, so an assignee could overwrite values later steps act on. A task without a form schema now accepts only empty `formData`. The built-in task page, portal task page and order-approval widget already send only declared fields and need no change.

Integrations that call these endpoints must send only fields declared in the task's `formSchema` (either the JSON Schema `properties` shape or the Studio `fields` shape) and submit a decision through `decisionId`, never `formData.__decision`. To pass a value into the run, declare it as a form field on the USER_TASK step. This includes steps rendered by a custom `registerTaskFormRenderer` renderer (`userTaskConfig.formKey`): every key the renderer emits must be declared in the step's `formSchema`, and a renderer step with no `formSchema` now accepts only empty `formData`. A task copies its schema when it is created, so editing a definition does not change tasks that are already pending; review pending tasks before rollout. No database migration, environment variable or configuration change is required. Existing run context is not rewritten; review suspicious past completions separately.

**Compatibility:** this change invokes the emergency security exception (deprecation steps 1–3 waived); named maintainer approval is pending on the PR. See [the spec](.ai/specs/2026-11-26-issue-9142-task-completion-field-allowlist.md).

## Signal payloads (#10609)

The HTTP signal routes (`POST /api/workflows/instances/:id/signal`, `POST /api/workflows/signals`) now refuse, with HTTP 400 and a `code`, a signal that could rewrite engine-owned run state: a payload carrying an engine-reserved key (`__`-prefixed keys such as `__agentOutcome`, `__guardrailBlock`, `__result`, `__park`, `__error`, plus `_pendingAsyncActivities` — `RESERVED_SIGNAL_PAYLOAD_KEY`, with the refused keys in `reservedKeys`); an engine-internal signal name (`agent_orchestrator.proposal.ready`, `workflows.sub_workflow.completed` — `RESERVED_SIGNAL_NAME`); and a signal to a run parked on an INVOKE_AGENT or SUB_WORKFLOW step, whatever signal name the step declares (`RESERVED_SIGNAL_TARGET`; the correlation fan-out reports it per instance in `failures`). Previously a caller holding only signal rights could fake an agent disposition or resume a parent before its child finished. The context PATCH and advance routes now also refuse `__agentOutcome` and `__guardrailBlock` as reserved context keys.

Integrations must send ordinary business keys only. Agent dispositions go through the agent_orchestrator proposal dispose API, and sub-workflow parents resume when the child completes. In-process callers of `sendSignal` are unaffected; the new optional `origin: 'external'` option opts a caller into these checks. No database migration, environment variable or configuration change is required.

**Compatibility:** this narrows STABLE API behaviour and invokes the emergency security exception (deprecation steps 1–3 waived); named maintainer approval is pending on the PR. See [the spec](.ai/specs/2026-12-02-issue-10609-signal-reserved-keys.md).

## Bounded Work Inbox pagination (#8165)

`GET /api/workflows/work-inbox` (and claim-next) now select one globally ordered page of candidate keys inside PostgreSQL and load only that page, so a deep `offset` no longer materializes every skipped row from every source. Order is priority (extreme, high, medium/unset, low), then due date ascending with undated last, then creation ascending, then id, module and kind in byte order — previously undated ties could fall back to registry order. `pagination.total` stays the exact candidate count; `hasMore` now counts the candidates a page consumed (entity-hidden ones included). The response adds optional `meta.sourceIssues` (`{ moduleId, kind, code }`, codes `bounded-pagination-unsupported` / `source-failed`) and `diagnostics.scope: 'page'` plus `diagnostics.candidateCount`: entity-hidden diagnostics now cover the returned page only.

Third-party Work Inbox sources should implement the new optional `bounded` capability on `WorkInboxSourceProvider` (`prepare(query, context)` returning a key relation — entity, scoped `where`, and the `id`/`priority`/`dueAt`/`createdAt` properties — plus `hydrate(ids, context)` loading only those ids). A source that still only implements `list` is reported in `meta.degradedKinds` and `meta.sourceIssues` as `bounded-pagination-unsupported`; for one minor release it is still read through `list` (asked for the `offset + limit` prefix, as before) and merged into the page, after which list-only sources stop being queried. While such a source is admitted, the bounded sources are read as the same prefix, so deep pages lose the bounded cost guarantee until every source implements `bounded`. `list` remains part of the type and is `@deprecated`. No database migration, environment variable or configuration change is required.

**Compatibility:** response changes are additive; excluding list-only providers and page-scoped diagnostics are behaviour changes recorded in [the spec](.ai/specs/2026-11-22-bounded-work-inbox-pagination.md) and pending maintainer confirmation.

## Vector-index entity authorization (#10693)

`GET /api/search/index` requires the view features declared by each returned entity in addition to `search.view`. A request for an unreadable entity returns an empty page. Clients can continue using the existing response shape and paging parameters. Select an authorized organization when entity features are scoped to an organization.

Operators should grant the owning module's view features to diagnostic users and keys that need them. Custom searchable entities declare these features in their `search.ts` configuration. The first-party pgvector driver applies the scope before pagination. Custom vector drivers can honor the additive `entityAccess` list predicate to keep pagination over readable entries. The API filters returned rows regardless of driver support. No database migration or reindex is required.

## Staff and ACL changes respect current target privileges

Staff user changes that affect credentials, activation or membership, user
deletion, and ACL writes now check the target's current privileges. User ACL
checks cover creating, replacing, and clearing overrides. Omit unchanged
email, confirmation, and role fields when submitting a routine staff edit.
Undo of a sensitive staff update or user creation also checks that ceiling.
Clients should handle HTTP 403 by directing the request to an authorized
administrator. Operators should review the target's current role and direct
grants before delegating these administrative changes. No schema migration is
required. These checks also apply to self-edits of user ACL overrides.
See the [grant ceiling specification](.ai/specs/2026-11-26-auth-current-grant-ceilings.md)
and [@kmrosiek’s waiver decision](https://github.com/open-mercato/open-mercato/pull/10828#issuecomment-7258656190).

## Apps can narrow the shipped locale set (#10954)

`@open-mercato/shared/lib/i18n/server` (and `/locale-registry`) exports `restrictLocales(codes)`, the counterpart of `registerLocales`. It sets an app-level allow-list that `getSupportedLocales()` intersects with the shipped and registered locales, always keeping `defaultLocale` and the shipped order:

```ts
import { restrictLocales } from '@open-mercato/shared/lib/i18n/server'

restrictLocales(['en', 'pl'])
```

Every consumer of the supported set follows it: `detectLocale()` and `resolveTranslations()` in pages and API handlers, `OM_FORCE_LOCALE`, the tenant locale resolver, `/api/auth/locale`, the language switcher, onboarding emails and the translations locale settings. An app that wrapped its layouts or proxy with its own locale allow-list to hide `es`/`de`/`ko` can replace that wrapper with one `restrictLocales` call at server bootstrap.

Without a `restrictLocales` call nothing changes. Two related call sites now read the runtime set instead of the raw `locales` constant: onboarding (start route and ready email), which accepts a locale only when it is both shipped and served, and `GET /api/translations/locales`, whose default selection is the shipped locales the app still serves. The promotions benefit labels editor now reads the served set from the i18n context (`useSupportedLocales()`), so a tenant's locale selection narrows its locale picker too.

See [Narrow the Supported Locale Set](.ai/specs/2026-11-30-narrow-supported-locales.md).

## API-key cost 12 and verification throttling (#3811, carry-forward of #8376)

New API-key hashes use bcrypt cost 12; existing keys remain valid without rotation or migration. Application/MCP API-key verification and public agent OAuth verification now run in isolated per-process admission lanes with fixed-size per-key/per-client buckets and bounded per-lane work budgets (with no comparison-result cache), so public OAuth dummy checks or single-key brute-force traffic cannot starve unrelated API-key or MCP clients. Clients can receive 429 with Retry-After when verification capacity is exhausted and should retry accordingly. Internal consumers must propagate ApiKeyVerificationRateLimitError as temporary overload, never treat it as a bad credential or rotate keys because of it. The standard request-authentication cache remains compatible but is not the DoS protection. Deploy every app/MCP process; retain ingress rate limiting for distributed traffic and database/connection pressure. See `.ai/specs/2026-11-06-api-key-bcrypt12-rate-limiting.md` for capacity and residual-risk details.

Internal business-rule/workflow calls now honor explicitly marked API-key authentication-capacity rejections with bounded retries and the same temporary key. Generic handler 429s, authorization errors and network failures receive no additional transport retries. Workflow redirect guards remain; CALL_OPEN_MERCATO now refuses redirect responses to preserve the retry marker's origin. Existing caller timeouts still apply.

## Standalone app Jest config transforms `kysely` and skips `__integration__` (#7621)

New apps scaffolded with `create-mercato-app` get a `jest.config.cjs` that transforms `kysely` and ignores `__integration__/` specs. `kysely` ships as ESM only and is imported by `@mikro-orm/sql` and by framework modules such as notifications, so unit tests that load `@mikro-orm/postgresql` or those modules failed with `Must use import to load ES Module`. The Playwright specs under `__integration__/` were collected by Jest and failed.

Existing apps own their copy of `jest.config.cjs`. To pick up the fix, add `kysely` next to `@mikro-orm` in `transformIgnorePatterns` and add `'/__integration__/'` to `testPathIgnorePatterns`. No database migration or runtime change is involved.

<a id="compatibility-change-records"></a>

## Compatibility change records

Contract-surface records moved from `BACKWARD_COMPATIBILITY.md`, which keeps the rules and an index of these. They remain part of that contract; § numbers refer to its categories.

<a id="per-user-integration-credentials-2026-05-26"></a>

### Per-User Integration Credentials (2026-05-26)

`.ai/specs/2026-05-21-email-integration-foundation.md` adds optional per-user credential rows for separate Gmail/IMAP mailboxes in one tenant. All changes are additive and pass contract checks in `BACKWARD_COMPATIBILITY.md`:

|Surface|Change|Classification|
|---|---|---|
|Type interface (`IntegrationScope`)|New **optional** field `userId?: string \|null`|✓ ADDITIVE (Type interface, optional field)|
|Database schema|New nullable column `integration_credentials.user_id uuid` via additive migration `Migration20260526154136`, plus partial unique index `integration_credentials_user_lookup_idx` on `(integration_id, organization_id, tenant_id, user_id)` `WHERE user_id IS NOT NULL AND deleted_at IS NULL`|✓ ADDITIVE (NULL default; the partial index leaves existing tenant-wide rows untouched)|
|`createCredentialsService` API|`getRaw` / `resolve` / `save` / `saveField` signatures unchanged; when `scope.userId` is falsy the lookup filter pins `user_id = NULL`, reproducing the prior tenant-wide behaviour exactly|✓ Behaviour-preserving for existing callers|

**Migration path for existing tenants**: no action required. Existing integrations keep their single `user_id IS NULL` row and resolve exactly as before; only callers that pass `scope.userId` (the new per-user channels) read or write user-scoped rows.

<a id="spec-c--provider-push-delivery-2026-05-27"></a>

### Spec C — Provider Push Delivery (2026-05-27)

`.ai/specs/implemented/2026-05-27-email-integration-inbound-reliability-and-threading.md` adds provider push delivery to communication channels. All changes are additive and pass contract checks in `BACKWARD_COMPATIBILITY.md`:

> **Update (2026-06-02):** the Microsoft Graph push surfaces (the two `/webhooks/microsoft/*` routes, the `…-microsoft-delta-sync` / `…-microsoft-renew-subscriptions` queues, and `OM_MICROSOFT_WEBHOOK_BASE_URL` / `OM_PUSH_RENEWAL_MICROSOFT_LEAD_HOURS`) were removed together with the `@open-mercato/channel-microsoft` provider — they never shipped in a release, so the removal is not a breaking change. The rows below reflect the Gmail-only surfaces that remain. The `client_state_encrypted` column — proposed solely for Microsoft Graph's anti-tampering nonce — was dropped from scope together with the provider before this branch's migrations were finalized; it appears in no committed migration or snapshot, so there is no schema change to reconcile.

|Surface|Change|Classification|
|---|---|---|
|Adapter type interface (`ChannelAdapter`)|Three new **optional** methods: `registerPush?`, `unregisterPush?`, `applyPushNotification?`|✓ ADDITIVE (Type interface, optional fields)|
|Adapter input/output types|New exported types: `PushRegistration`, `RegisterPushInput`, `UnregisterPushInput`, `ApplyPushNotificationInput`|✓ ADDITIVE (new types, no rename)|
|Event IDs|Four new events: `communication_channels.push.{registered,failed,renewed,deactivated}`|✓ ADDITIVE (new event IDs)|
|ACL feature IDs|One new feature: `communication_channels.channel.push.manage`|✓ ADDITIVE (new feature ID)|
|API routes|Two new routes: `/webhooks/gmail`, `/channels/[id]/push/register`|✓ ADDITIVE (new routes)|
|Database schema|No change. The `client_state_encrypted` column proposed for Microsoft Graph was removed from scope before the migrations were finalized — it is absent from every committed migration and the snapshot.|✓ No net schema change|
|Queue names|Two new queues: `…-gmail-history-sync`, `…-gmail-renew-watch`|✓ ADDITIVE|
|Env vars|New optional: `OM_GMAIL_PUBSUB_TOPIC`, `OM_GMAIL_PUBSUB_AUDIENCE`, `OM_GMAIL_PUBSUB_SERVICE_ACCOUNT_EMAIL`, `OM_PUSH_RENEWAL_GMAIL_LEAD_HOURS`|✓ ADDITIVE|
|Polling cadence|`pollIntervalSeconds` flips 60 → 1800 only when `pushStatus='active'` is persisted. Non-push channels unchanged.|✓ Behavior-preserving for existing channels|

**Migration path for existing tenants**: no action required. Push is opt-in per channel — until an operator explicitly registers (via connect flow or `POST /push/register`), Gmail channels keep polling on the Spec B baseline. The new ACL feature `communication_channels.channel.push.manage` must be granted via `yarn mercato auth sync-role-acls` post-deploy for the "Re-register push" button to appear.

<a id="command-interceptor-http-status-2026-08-06"></a>

### Command Interceptor HTTP Status (2026-08-06)

[Command interceptor HTTP status](.ai/specs/2026-08-06-command-interceptor-http-status.md) lets a deliberate rejection carry its HTTP status and body.

- `CommandInterceptorBeforeResult` gains optional `status?: number` and `body?: Record<string, unknown>`. The error returned by `runCommandInterceptorsBefore` and `runCommandInterceptorsBeforeUndo` gains the same fields.
- `CommandInterceptorError` accepts optional `options?: { status?, body?, cause? }`. The existing constructor call stays valid. `@open-mercato/shared/lib/commands` adds `isCommandInterceptorError`, `getCommandInterceptorHttpRejection`, `CommandInterceptorErrorOptions` and `CommandInterceptorHttpRejection`.
- `makeCrudRoute`, `POST /api/audit_logs/audit-logs/actions/undo` and the first-party direct `commandBus.execute` transports from [#5181](https://github.com/open-mercato/open-mercato/pull/5181) ([#5097](https://github.com/open-mercato/open-mercato/issues/5097)) honor the status. This covers core routes, enterprise profile/password, Discord AI auto-reply and six error mappers (`handleCheckoutRouteError`, `handleDocumentsRouteError`, `mapSudoError`, `mapMfaError`, `mapEnforcementError` and `mapSecurityUsersError`). Rejections without status, `CrudHttpError`, `ZodError` and optimistic-lock conflicts retain their prior responses. Without a status, CRUD keeps its generic `500` and undo its `400 Undo failed`. Tests and `packages/core/src/__tests__/command-interceptor-http-coverage.test.ts` enforce the mapping.
- [#5435](https://github.com/open-mercato/open-mercato/issues/5435) tracks 17 routes without an applicable catch. The two EUDR batch routes (`plots/import` and `product-mappings/suggestions/apply`) retain HTTP 200 with `failed[]`. The coverage guard checks both exemption lists. Schema, event IDs, ACL, DI and CLI stay unchanged.

Existing clients require no migration. Interceptors opt in by adding `status` and optional `body` to the `{ ok: false, message }` verdict. Third-party transports call `getCommandInterceptorHttpRejection(err)` after the `isCrudHttpError` branch, or first in a catch without that branch. The helper accepts integer statuses from 400 to 599.

<a id="canonical-api-interceptor-route-identity-2026-10-04"></a>

### Canonical API Interceptor Route Identity (2026-10-04)

API dispatch and API-interceptor selection now share the same matched-route identity.
This closes a policy bypass where a mixed-case or percent-encoded spelling dispatched
to a handler but did not select its exact `before` interceptor.

|Surface|Change|Classification|
|---|---|---|
|Function signature (`findApiRouteManifestMatch`)|New optional fourth parameter `request?: Request`; existing three-argument callers keep the same return value and matching behavior|✓ ADDITIVE (optional parameter appended)|
|API route URLs and handler context|No route is added, removed, or renamed; handler `params` and request query semantics are unchanged|✓ No contract change|
|Interceptor selection|Static segments use the matched manifest spelling, while matched dynamic/catch-all values stay concrete. Alternate spellings that already reached a route now run the same exact/prefix interceptors as its normal spelling; malformed percent encoding reaches no handler|⚠️ Intentional security narrowing only (previous policy-bypass requests are denied or intercepted)|
|Request cloning/reconstruction|Dispatcher identity survives `Request.clone()` and `new Request(request.url, request)`. Unknown, forged, or evicted internal continuity metadata fails closed; unbound direct handlers retain legacy URL-derived matching|✓ Behavior-preserving for valid dispatches; intentional security narrowing for forged metadata|
|Handler ordering|Authorization and interceptor `before`/`after` positions are unchanged|✓ Behavior-preserving for normally spelled requests|

**Migration**: none. Keep authored `targetRoute` values.
Callers that dispatch through the framework catch-all receive canonical binding
automatically; direct three-argument matcher consumers continue to work unchanged.
Synthetic dispatchers should pass the exact request they invoke as argument four.
Request wrappers should retain headers when reconstructing the request, or pass an
authored route constant directly to the interceptor runner.

<a id="crud-foreign-key-violations-answer-409-2026-09-07"></a>

### CRUD Foreign-Key Violations Answer 409 (2026-09-07)

Deleting a user who had customised their sidebar failed on the `user_sidebar_preferences` / `sidebar_variants` foreign keys and surfaced as a generic `500`. The fix clears those rows in `auth.users.delete`, gives both FKs `ON DELETE CASCADE`, and teaches `makeCrudRoute` to recognise a Postgres foreign-key violation (SQLSTATE 23503). **All changes are additive** and pass the contract-surface checks in `BACKWARD_COMPATIBILITY.md`:

|Surface|Change|Classification|
|---|---|---|
|Import path / exports (`@open-mercato/shared/lib/db/pg-errors`)|New exports `isForeignKeyViolation(err)` and `getForeignKeyViolationConstraint(err)`|✓ ADDITIVE (new exports, nothing removed or renamed)|
|HTTP response shapes (`makeCrudRoute` handlers)|A handler that throws a Postgres foreign-key violation now answers `409 { error, code: 'FOREIGN_KEY_VIOLATION', requestId }` with an `x-request-id` header, where it previously answered the generic `500 { error, message, requestId }`. The constraint name is logged and reported to telemetry but never returned to the client. Every other error class keeps its byte-identical historical answer|⚠️ Behaviour change for one error class only. No retained response loses a field, but a client that treated the old `500` as retryable now receives a non-retryable `409`. Regression-tested in `crud-factory.test.ts`|
|Database schema (`user_sidebar_preferences_user_id_foreign`, `sidebar_variants_user_id_foreign`)|Both constraints are dropped and recreated with `on update cascade on delete cascade` (`Migration20260907120000_auth`). No table or column is added, renamed, removed or retyped, and `down()` restores each constraint to its original definition|✓ ADDITIVE-ONLY compatible (delete behaviour widened, nothing narrowed)|
|Command behaviour (`auth.users.delete`, `auth.users.create` undo)|The dependent-row cascade also clears `user_sidebar_preferences` and `sidebar_variants`. Those rows are not captured by `UserUndoSnapshot`, so undoing a user delete restores the user, roles, ACLs and custom fields but not the sidebar customisation. `user_consents` is deliberately left untouched|✓ Behaviour-preserving for every delete that succeeded before; deletes that previously failed with `500` now succeed|
|Event IDs, ACL features, DI names, CLI commands|No change|✓ n/a|

**Migration**: no action required. A client that branched on `5xx` for foreign-key failures should treat `409` with `code: 'FOREIGN_KEY_VIOLATION'` as the same condition; it was never retryable.

<a id="crud-unique-constraint-violations-answer-409-2026-09-26"></a>

### CRUD Unique-Constraint Violations Answer 409 (2026-09-26)

Relinking an email interaction (`PUT /api/customers/interactions`) onto a CRM record that already had the same `external_message_id` hit the partial unique index `customer_interactions_email_dedupe_uq` and surfaced as a generic `500` ([#6467](https://github.com/open-mercato/open-mercato/issues/6467)). `makeCrudRoute` already mapped foreign-key violations (SQLSTATE 23503) to `409`; this extends the same mapping to unique violations (SQLSTATE 23505). **All changes are additive** and pass the contract-surface checks in `BACKWARD_COMPATIBILITY.md`:

| Surface | Change | Classification |
|---------|--------|----------------|
| Import path / exports (`@open-mercato/shared/lib/db/pg-errors`) | `isUniqueViolation(err)` is hardened to walk the MikroORM `cause`/`previous` chain (previously checked only the top-level error). New export `getUniqueViolationConstraint(err)` | ✓ ADDITIVE (widened detection, new export; nothing removed or renamed) |
| HTTP response shapes (`makeCrudRoute` handlers) | A handler that throws a Postgres unique-constraint violation now answers `409 { error, code: 'UNIQUE_VIOLATION', requestId }` with an `x-request-id` header, where it previously answered the generic `500 { error, message, requestId }`. The constraint name is logged and reported to telemetry but never returned to the client. The `error` message is now routed through `translate('errors.unique_violation', ...)` instead of a hardcoded string. Every other error class keeps its byte-identical historical answer | ⚠️ Behaviour change for one error class only. No retained response loses a field, but a client that treated the old `500` as retryable now receives a non-retryable `409`. Regression-tested in `crud-factory.test.ts` and `pg-errors.test.ts` |
| Database schema, event IDs, ACL features, DI names, CLI commands | No change | ✓ n/a |

**Migration path for existing modules**: no action required. A client that branched on `5xx` for unique-constraint failures should treat `409` with `code: 'UNIQUE_VIOLATION'` as the same condition; it was never retryable. The widened `isUniqueViolation`/`getUniqueViolationConstraint` exports are also consumed by `communication_channels` and `query_index`, which get the same chain-walking detection for free.

<a id="encrypt-path-rejects-wrong-key-ciphertext-2026-09-11"></a>

### Encrypt Path Rejects Wrong-Key Ciphertext (2026-09-11)

`TenantDataEncryptionService.encryptFields` treats "already encrypted" as "decrypts under the current DEK" — a deliberate anti-forgery choice ([#2720](https://github.com/open-mercato/open-mercato/issues/2720)). Real ciphertext sealed under a *different* key failed that check too and was encrypted a second time, producing a nested envelope that no read path can undo, plus a lookup hash computed over ciphertext ([#5951](https://github.com/open-mercato/open-mercato/issues/5951)). That write is now rejected:

|Surface|Change|Classification|
|---|---|---|
|Import path / exports (`@open-mercato/shared/lib/encryption/aes`)|New export `isEncryptedPayloadShape(value)` — a key-free structural check (`<iv>:<ct>:<tag>:v1` with a 12-byte IV, 16-byte tag and non-empty ciphertext). Explicitly NOT an "is this encrypted" oracle; the shape is forgeable|✓ ADDITIVE (new export, nothing removed or renamed)|
|Function behaviour (`encryptEntityPayload` / `encryptFields`)|A field holding a structurally well-formed envelope that does not decrypt under the current DEK now raises `TenantDataEncryptionError` with code `WRONG_KEY`, where it previously returned a payload containing a nested envelope. Signature, return type and every other input keep their byte-identical historical behaviour|⚠️ Behaviour change on one previously-corrupting path. `WRONG_KEY` was already declared in `TenantDataEncryptionErrorCode` and emitted nowhere, so no existing handler changes meaning. Regression-tested in `tenantDataEncryptionService.test.ts`|
|Encryption-at-rest guarantee (#2720)|Unchanged. Nothing is ever stored verbatim: a forgery whose shape is not length-valid (the check is length-based, not content-based) still fails the structural check and is encrypted as ordinary plaintext, and a length-valid one is rejected rather than persisted|✓ Preserved (pinned by the retained `#2720` test cases)|
|CLI behaviour (`mercato entities rotate-encryption-key`, `… backfill-system-encryption`)|A row whose ciphertext opens under neither `--old-key` nor the current tenant key is reported and skipped instead of rewritten; the backfill no longer passes already-encrypted columns to the encrypt path. Rows that rotated or backfilled successfully before are unaffected|✓ Behaviour-preserving for every row that succeeded before; a row that was previously corrupted is now skipped instead — `rotate-encryption-key --old-key` reports it in the run summary, while `backfill-system-encryption` and `rotate-encryption-key` without `--old-key` skip it silently (see UPGRADE_NOTES.md)|
|DB schema, API routes, event IDs, ACL features, DI names|No change|✓ n/a|

**Migration**: no action required. Operationally, a write touching a record whose encrypted field is sealed under a stale key now fails loudly until the rotation is finished (`mercato entities rotate-encryption-key --old-key …`) or the sealing DEK is restored — a deliberate trade of availability for integrity, since the previous outcome was silent, undetectable corruption. This change does not repair envelopes that were already nested before the upgrade.

<a id="module-registry-registration-listeners-2026-08-12"></a>

### Module Registry Registration Listeners (2026-08-12)

[Registry listener spec](.ai/specs/2026-08-12-module-registry-registration-listeners.md) adds a public subscription to the module registry so a cache derived from the module list can drop what it built from an incomplete one ([#5103](https://github.com/open-mercato/open-mercato/issues/5103)). **All changes are additive** and pass the contract-surface checks in `BACKWARD_COMPATIBILITY.md`:

|Surface|Change|Classification|
|---|---|---|
|Function signatures|New export `onModulesRegistered(listener)` on `@open-mercato/shared/lib/modules/registry`|✓ ADDITIVE (new function)|
|Type definitions|New export `ModulesRegisteredListener = (modules: Module[]) => void \|PromiseLike<void>`|✓ ADDITIVE (new type, no rename)|
|`registerModules(modules)`|Signature, return type, and synchronous behavior unchanged; it now also notifies listeners after the reconciliation it already performed|✓ Behaviour-preserving for existing callers|
|Import paths|None — both exports ship from the existing registry path|✓ No change|
|Event IDs, API routes, DB schema, DI names, ACL features, notification IDs, CLI commands, generated files|No change|✓ n/a|

**Contract commitments**: listeners are notified synchronously after `setGlobalModules()` (so `getModules()` is readable inside a listener) and only when the registered set actually changed, as decided by an immutable per-registration snapshot of module ids, top-level contract keys and array-valued contract elements. Accessor-declared contracts are never invoked by that snapshot and always count as changed. The contract is fail-soft on both paths: a synchronous throw and an asynchronous rejection are each observed and logged, and neither can fail `registerModules()`. Change detection MAY become more sensitive without a deprecation cycle (over-invalidation only drops a warm cache); it MUST NOT become less sensitive, since that direction serves a stale registry.

**Migration**: no action required. Nothing subscribes unless a module opts in, and with no subscribers the notification iterates an empty set. Test suites that call `registerModules()` MUST clear `__openMercatoModulesRegistrySnapshot__` alongside the two pre-existing registry globals, because all three survive `jest.resetModules()`.

<a id="data-sync-start-control-applicability-2026-09-02"></a>

### Data Sync Start Control Applicability (2026-09-02)

[Start-control spec](.ai/specs/2026-09-02-data-sync-adapter-start-controls.md) lets a `DataSyncAdapter` declare, per entity type, which of the Data Sync dashboard's manual-start controls apply, so the dashboard stops offering controls that cannot mean anything for the selected entity type. **All changes are additive** and pass the contract-surface checks in `BACKWARD_COMPATIBILITY.md`:

|Surface|Change|Classification|
|---|---|---|
|Type definitions (§2)|New optional method `DataSyncAdapter.supportsStartControl?(control, entityType)`; new exported type `DataSyncStartControl = 'fullSync' \|'batchSize'`|✓ ADDITIVE (optional member, new type — same shape as the `persistsSharedCursor` and `runParameters` additions before it)|
|Import paths (§4)|New module `data_sync/lib/start-controls.ts` exporting `resolveStartControlMap`, `applicableStartControls`, `StartControlMap`, `StartControlApplicability`, `DATA_SYNC_START_CONTROLS`|✓ ADDITIVE (new path; nothing moved or re-exported)|
|API route URLs (§7)|`GET /api/data_sync/options` items gain a `startControls` object; `POST /api/data_sync/run` is unchanged and keeps honouring `fullSync` and `batchSize` whatever an adapter declares|✓ ADDITIVE (new optional response field, no request-shape change)|
|Auto-discovery, function signatures, event IDs, widget spot IDs, DB schema, DI names, ACL features, notification IDs, CLI commands, generated files|No change|✓ n/a|

**Contract commitments**: only an explicit `false` removes a control, so an adapter that declares nothing — or whose predicate returns anything else — renders the same form and sends the same request body as before. A predicate that throws is treated as *applies*, because `api/options.ts` resolves every registered adapter in one response and one broken predicate must not take the dashboard down for the rest. The `startControls` map is sparse and keyed only by the adapter's own `supportedEntities`; a missing entry means every control applies, so a client that ignores the field behaves exactly as today. The declaration governs what the dashboard **offers**, never what the run API **accepts** — that separation MUST hold for any future change here, or an API client posting `fullSync: true` would silently stop getting a full run.

**Migration path for existing adapters**: none. The method is optional and defaults to prior behaviour.

<a id="error-reporting-policy-2026-09-08"></a>

### Error Reporting Policy (2026-09-08)

Spec: [Error-reporting spec](.ai/specs/2026-09-08-error-reporting-policy.md). Every change is additive; no existing path emits less than it did before.

|Surface|Change|Classification|
|---|---|---|
|`TelemetryProvider`|Optional `reportError?()` added, called in addition to the span/log/metric path. MUST stay optional — third parties implement this interface|✓ ADDITIVE|
|`ReportErrorContext` / `TelemetryRuntime['reportError']` context|Optional `code?: string` fingerprint added|✓ ADDITIVE|
|`data_sync.run.completed` payload|Optional `createdCount`, `updatedCount`, `skippedCount`, `failedCount` added; no existing field changed (§5 permits additive payload fields)|✓ ADDITIVE|
|`integration_logs` rows at `level: 'error'`|Also reported to the active telemetry backend (message, `code`, ids — never `payload`). With telemetry off, one global lookup and no behaviour change|✓ ADDITIVE|
|`queue` failure paths, `data_sync` engine|Existing `logger.error` lines keep their text and gain a `reportError` call with a `code`|✓ ADDITIVE|
|`reportError`'s `code`|A value that is not shaped `module.reason` is dropped rather than published, so it cannot become an unbounded, unredacted metric label. No in-repo caller passes one; a caller that did reported exactly as one passing no `code`, which is the pre-PR behaviour|✓ ADDITIVE|
|`integration_logs` message text for the payment status poller and the Stripe webhook processor|The failure cause moves from `payload` **into** the message (`Payment status polling failed: {cause}`), because the payload is deliberately never reported. `payload` keeps the same fields|✓ ADDITIVE (row content, no schema or field change)|
|`integration_logs.code` for the payment status poller|Previously `null`, now `payment_gateways.status_poll_failed`, so it groups apart from the `integrations.log_error` catch-all. The column and its API field already existed|✓ ADDITIVE (a value where there was none)|
|`IntegrationLogError` (`core:integrations`), `SyncRunPartialFailureError` (`core:data_sync`)|New exported error classes|✓ ADDITIVE|
|API route URLs, response schemas, database schema, event IDs, ACL features, DI names, CLI commands, env vars|No change — the policy adds no configuration|✓ n/a|

**Operator note — terminal queue failures.** Not a contract break, but visible in an alert rule: on the **local** strategy a job's final attempt previously emitted both `queue.job_failed` and `queue.job_exhausted`; it now emits only `queue.job_exhausted`, matching the `async` strategy. An alert thresholding on `queue.job_failed` alone stops seeing terminal failures — page on `queue.job_exhausted`.

**Volume note for operators.** Reported error *volume* rises where errors were previously only recorded: an integration that writes 115 error rows now also reports 115 errors, grouped by `error.code` at the backend. This is deliberate — see the spec's §S3 — and the controls are the collector's filtering/sampling and the backend's own quotas, not a framework switch.

<a id="data-sync-retry-resume-and-run-again-2026-09-16"></a>

### Data Sync Retry, Resume and Run Again (2026-09-16)

[Retry/resume spec](.ai/specs/2026-09-16-data-sync-retry-resume-actions.md) splits the Data Sync dashboard's single overloaded "Retry" button into three named operator actions — **Retry** (labelled **Resume** on a cancelled run), **Retry from the beginning**, and **Run again** — and states, on the run detail page, where a retry would resume. **All changes are additive** and pass the contract-surface checks in `BACKWARD_COMPATIBILITY.md`:

ADDITIVE (§2/§4): `data_sync/lib/resume-point.ts` exports `resolveResumePoint`, `isRetryableRunStatus`, `ResumePoint` (`none` / `noCommittedBatch` / `resumes`) and `ResumePointRun`. Nothing is renamed, moved or re-exported. All other contract categories are unchanged, including database schema, snapshots and the vestigial `paused` status.

API (§7): `POST /api/data_sync/runs/[id]/retry` and `POST /api/data_sync/run` retain their fields, statuses and errors. The UI now sends the already-supported `fromBeginning: true` and reads existing `cursor` / `initialCursor` / `batchesCompleted` fields, returned by list/detail GET routes since 2026-08-12.

**Contract commitments:** `supportsStartControl('fullSync', entityType)` governs dashboard offers, never API acceptance ([existing contract](#data-sync-start-control-applicability-2026-09-02)). Retry's `fromBeginning: true` and run's `fullSync: true` both request a null start cursor and MUST behave identically. Adapter restrictions only hide the UI action; API clients retain the escape hatch. Tightening either endpoint requires §7 deprecation.

`ResumePoint` deliberately has no `fromBeginning` variant: retry resolves `previous.cursor ?? resolveStartCursor(...)`, whose fallback reads shared `sync_cursors` state absent from the run row. Even a run without committed batches may resume from an earlier run's cursor. `noCommittedBatch` MUST mean only "this run committed nothing", never a retry position. Only a future additive `retryStartCursor` field could supply that position; it remains out of scope.

**Migration path for existing adapters and clients**: none. The module is new, every endpoint is unchanged, and an adapter or API client that ignores all of this behaves exactly as before.

<a id="customers-quick-create-injection-spot-bridge-2026-09-16"></a>

### Customers Quick-Create Injection Spot Bridge (2026-09-16)

[Quick-create spec](.ai/specs/2026-09-16-customers-quick-create-injection-spot-bridge.md) binds the sales document form's Person/Company quick-create dialogs to the customers module's declared `crud-form:customers.person` / `…company` hosts. The dialogs previously had no `injectionSpotId`, so `CrudForm` auto-derived `crud-form:customers.customer_entity` (§6, FROZEN) there instead.

|Surface|Change|Classification|
|---|---|---|
|Widget Injection Spot IDs (§6)|`CrudForm` gains an additive `legacyInjectionSpotId?: string` prop. When set, its header/body/field widgets are dual-published alongside the primary `injectionSpotId`'s — `crud-form:customers.customer_entity` stays live on these two dialogs via the bridge, so nothing that already targets it stops rendering|✓ ADDITIVE (bridge, not a removal — see Deprecation Protocol steps 1–3)|
|Widget Injection Spot IDs (§6)|The two dialogs now also publish `crud-form:customers.person` / `…company` (previously published only by the person/company detail pages)|✓ ADDITIVE ("MAY add new spot IDs to new or existing pages")|
|Context passed to widgets at `crud-form:customers.person` / `…company`|These hosts' widgets now also mount with `operation: 'create'` and no `recordId` on the two quick-create dialogs, for the first time — previously always `operation: 'update'` with a concrete `recordId`|Disclosed in [the quick-create upgrade note](#the-sales-document-quick-create-dialogs-publish-the-declared-customers-hosts-6017); not itself a contract surface change (§6 permits "new optional context fields", and `operation`/`recordId` were always part of the injection context shape)|
|Type definitions (§2)|New optional `CrudForm` prop `legacyInjectionSpotId?: string`|✓ ADDITIVE|

**Deprecation window.** `legacyInjectionSpotId` is scoped to these two call sites and intended for removal after at least one minor version (Deprecation Protocol step 1), tracked in the spec's Changelog and in `UPGRADE_NOTES.md`. No maintainer waiver was needed — nothing is removed by this change.

<a id="atomic-auth-command-replay-2026-10-04"></a>

### Atomic Auth Command Replay (2026-10-04)

[Auth replay spec](.ai/specs/2026-07-28-protected-roles-and-audit-seam.md) closes the auth undo/redo transaction, authorization, and membership-phantom gaps without changing existing command handlers by default.

|Surface|Change|Classification|
|---|---|---|
|Type definitions (`CommandHandler`, `CommandRuntimeContext`, `CommandExecuteResult`)|New optional `atomicReplay?: boolean` and `stabilizeReplay(...)` handler capabilities, optional `replayTransactionGuard` request guard, optional caller-owned `transactionLifetime`, and optional `replaySourceFinalized?: boolean` result signal. `TransactionLifetime` plus its observation/completion-registration helpers are new exports; lifetime creation/completion remains owned by `withAtomicFlush`|✓ ADDITIVE (optional fields and exports; omitted handlers and contexts keep the prior flow)|
|`ActionLogService` method signatures|`log`, `claimForUndo`, `releaseUndoClaim`, and `markUndone` accept an optional trailing transactional `EntityManager`; new `claimForRedo` method|✓ ADDITIVE (optional parameters appended and a new method; existing calls retain behavior)|
|`RbacService`|New `loadAclWithEntityManager`, `userHasAllFeaturesWithEntityManager`, and `getGrantedFeaturesWithEntityManager` methods bypass caches and bind every query to the supplied transaction|✓ ADDITIVE (new methods; existing cache-backed methods are unchanged)|
|Auth command replay behavior|Auth user/role handlers opt in so source-log state, domain changes, undo trace or new redo log, and redo source finalization commit or roll back together. Before the request guard or feature interceptors run, `stabilizeReplay` discovers and seals one actor/target/destination footprint and locks API keys, users, roles, tenant/organization hierarchy, and authorization children in a total order using the same transaction|⚠️ Intentional security hardening. A race that previously could deadlock or replay with stale authority is rejected with the existing domain `409`; successful, authorized replay keeps the same response shape|
|Action-log actor persistence and self replay|`actor_user_id` remains a UUID; new entries also store the canonical user or `api_key:<uuid>` subject in `context.actorSubject`. API-key list ownership, undo/redo ownership, exact-EM RBAC, locks, and latest replay queries use the canonical subject. Canonical history is selected before the legacy bare-UUID fallback, which additionally requires a coherent live `isApiKey`/`keyId`/`sub` tuple|✓ Database-compatible additive context metadata; same-UUID user, malformed, or ambiguous ownership cannot shadow canonical key history and fails closed|
|Auth authorization-state writers|First-party `UserRole`, `UserAcl`, and `RoleAcl` writers in commands, setup, CLI, execution principals, SSO, and agent orchestration now share the canonical parent-lock protocol; SSO membership and grant rows commit together|⚠️ Intentional concurrency hardening; no request, response, schema, import-path, event, feature, or CLI contract changes|
|Non-auth command replay|Handlers that omit `atomicReplay` retain the existing undo claim/release compensation and route-level redo finalization|✓ Behavior-preserving|
|API routes, response schemas, database schema, event IDs, ACL feature IDs, DI names, CLI commands, generated files|No shape or identifier change|✓ n/a|

**Migration**: none. Third-party commands remain on the established replay lifecycle unless they explicitly set `atomicReplay: true`. An opting-in handler must perform all replay database work through `ctx.transactionalEm`; when authorization depends on mutable domain rows it may add `stabilizeReplay` to acquire its complete footprint before guards and interceptors. The command bus supplies and owns the transaction by default. A caller deliberately composing replay inside an already-active `ctx.transactionalEm` must open that outer transaction with `withAtomicFlush(..., { transaction: true })`, obtain its exact `TransactionLifetime` inside the phase, and pass it as `ctx.transactionLifetime`; otherwise replay fails before mutation. Commit-only hooks and redo-finalization reporting follow the true outer completion. The capability does not claim that legacy non-opted-in action-log and domain writes are transactionally atomic.

<a id="organization-update-preserves-omitted-hierarchy-fields-2026-10-01"></a>

### Organization Update Preserves Omitted Hierarchy Fields (2026-10-01)

`directory.organizations.update` treated an omitted `parentId` as `null` and an omitted `childIds` as `[]`, so a partial update — notably `PUT /api/directory/organization-branding`, which sends only logo fields — detached the organization from its parent and orphaned its children. Omitted hierarchy fields are now preserved:

|Surface|Change|Classification|
|---|---|---|
|Command behaviour (`directory.organizations.update`)|`parentId` is written and validated only when present in the input; children are reconciled only when `childIds` is present. Explicit `parentId: null` and `childIds: []` still clear. With `childIds` present and `parentId` omitted, listing the current parent answers `400 Child cannot equal parent` (it answered `400 Cannot assign ancestor as child`)|⚠️ Behaviour change on a previously-corrupting path. A caller that omitted the fields to clear the hierarchy must send the explicit values. Regression-tested in `updateOrganization.partial-hierarchy.test.ts` and `TC-DIR-018`|
|API routes (`PUT /api/directory/organizations`, `PUT /api/directory/organization-branding`)|Same URLs, request schema (`organizationUpdateSchema` already declares both fields optional) and response shapes|✓ No shape change|
|Database schema, event IDs, ACL features, DI names, CLI commands|No change|✓ n/a|

**Migration**: send `parentId: null` / `childIds: []` where clearing is intended. Trees flattened before the upgrade are not repaired (see UPGRADE_NOTES.md).

<a id="arbitrary-precision-money-and-fx-rates-2026-10-08"></a>

### Arbitrary-Precision Money and FX Rates (2026-10-08)

[`.ai/specs/2026-10-08-arbitrary-precision-money-and-fx.md`](.ai/specs/2026-10-08-arbitrary-precision-money-and-fx.md) makes money and exchange-rate columns unconstrained `numeric` and moves money math to exact decimals (`@open-mercato/shared/lib/decimal`). Every `number` amount kept in a public contract stays and is filled with a float copy of a new `<field>Exact` decimal string.

| Surface | Change | Classification |
|---------|--------|----------------|
| Database schema | About 100 money columns (sales, catalog, checkout, cart, promotions, customers, customer_groups, payment_gateways, staff, warranty_claims) plus `exchange_rates.rate` and `sales_orders.exchange_rate` widen from `numeric(p,s)` to `numeric`; new nullable `exchange_rates.metadata jsonb`. These properties use the new `ExactDecimalType` (`@open-mercato/shared/lib/db/exactDecimalType`) so changes beyond float precision are detected | ✓ ADDITIVE (widening; no table rewrite, existing values unchanged) |
| Type definitions (`sales/lib/types.ts`, `sales/lib/providers/types.ts`, `TaxCalculationService`, `shared/modules/payment_gateways/types.ts`, staff `CostEntry`/`CostProject`/`TimeRateResolver` and report types, checkout payloads) | Optional `<field>Exact` string siblings next to every money `number`; `SalesCalculationContext.amountDecimalPlaces`; `TimeRateResolver` gains an optional `resolveExact(ctx): string \| null` (`resolve` still returns `number \| null`) and `TimeRateContext` keeps `entry.rateOverrideAmount` / `project.hourlyRate` as `number \| null` with optional `rateOverrideAmountExact` / `hourlyRateExact` siblings; staff `CostEntry.rateOverrideAmount` / `CostProject.hourlyRate` (inputs to `applicableRate` / `entryAmount`) also accept a decimal string; staff report types (`ReportLine`, `ReportGroup`, `ReportTotals`, `ResolvedEntryValues`) gain optional `*Exact` fields, with new `Exact*` types for the computed results | ✓ ADDITIVE (optional fields, optional `resolveExact`, input-only widening) |
| Calculation hooks (`sales.line.calculate.*`, `sales.document.calculate.*`, registered calculators, shipping/payment providers, `sales.tax.calculate.*`) | Engine computes on the exact fields; when a hook changes only a float field, the matching `<field>Exact` is re-derived from it and rounded to the amount precision, so number-only hooks keep working; amounts are paired by line/adjustment `id`, then object identity, then position for id-less lists of equal length | ✓ Behaviour-preserving for fiat (4 decimal internal precision unchanged), except that negative halves now round away from zero |
| Exported helpers | `toNumericString` (sales, catalog) accepts strings and never emits exponent notation; `resolveCatalogPriceAmount`, `toSubmittedAmount`, `validateExchangeRateForm` (`rate`), `buildExchangeRatePayload` (input), `AdjustmentSubmitPayload` / `AdjustmentRowData` and the pay page `formatAmount` prop keep their `number` contracts, with new `resolveCatalogPriceAmountExact`, `toSubmittedAmountExact`, optional `rateExact` / `metadata`, optional `amountNetExact` / `amountGrossExact` and an optional third `exact` argument; `ConvertedSums.totalExact` and the `exact` of a valid `CatalogPriceAmountValidationResult` are optional (`ExactConvertedSums` / `ExactCatalogPriceAmountValidationResult` guarantee them); new `withExactListAmounts` (shared), `exactAmountString`, `deriveExactLineNetFromGross`, `resolveOrderPaymentTotals`, `entryAmountExact`, `sumAmountsExact`, `applicableRateExact`, `resolveTimeRateExact`, `resolveOrderAmountDueExact`, `fromCentsExact`. Existing `CaptureAmounts`, `resolveCaptureAmounts`, `assertCaptureWithinRemaining`, `reserveCaptureAmount`, `settleCapturedAmount`, `releaseCaptureAmount`, `parseAmountUnits` and `formatAmountUnits` retain their fixed four-decimal bigint contracts as deprecated bridges until no earlier than 0.11.0. The gateway service uses separate `*Exact` helpers and `ExactCaptureAmounts` | ✓ ADDITIVE (legacy bridges retained) |
| Zod validators | Parsed output types unchanged (amounts stay `number`), except the built-in provider settings schemas in `sales/lib/providers/defaultProviders.ts`, which now output decimal strings; commands read the exact digits from the raw request. Decimals with more than 1000 significant digits, more than 300 integer digits or an exponent beyond 1000 are rejected; exchange-rate `metadata` is limited to 16 KB. Payment gateway amounts and staff `rateOverrideAmount` additionally accept decimal strings; upper bounds that mirrored the old column precision (`catalog` 12/4 digits, staff 10/4 digits and `99_999_999`, customer group `numeric(16,2)`, warranty `999_999_999` on money fields, exchange rate 8 decimals) are removed. Payment gateway session/capture/refund routes now reject amounts with more decimals than the currency allows (400) | ✓ ADDITIVE (inputs widened); ⚠ currency precision errors return 400, while invalid gateway payloads (including oversized and positive-underflow amounts) return 422; these checks reject input that was accepted before |
| API responses | Routes that return money as JSON numbers add `<field>Exact` strings (sales document lists, returns, payment order totals, gateway status/capture/refund, checkout templates/links/transactions, staff report sheet/preview totals, customer deal stats, summary and aggregate, customer group terms, warranty claim settings). Routes that return raw column strings keep them; new rows are stored without scale padding (`"40"` instead of `"40.0000"`), old rows keep their stored scale. Catalog history responses retain at least four decimal places and preserve any additional digits. OpenAPI money fields that really return strings are corrected from `number` to `string` | ✓ ADDITIVE; padding change is value-preserving |
| Persisted payment operations | Capture and refund operations hash their amount as the JSON number the request carried before this change whenever the exact amount fits a number, so a retry recorded before the upgrade keeps its request hash, automatic operation id and provider idempotency key; only an amount with more digits than a number holds is hashed as its decimal string | ✓ Behaviour-preserving (replay compatible across the upgrade) |
| Rounding | Division results round half-up to `max(4, currency.decimalPlaces)` in sales/catalog (fiat unchanged), to the currency's own decimals in staff (2 for fiat, unchanged), and FX math keeps 50 decimals; every division keeps at least 17 significant digits. Catalog prices keep the entered amount exact (only the derived side is rounded). Checkout link, template and transaction amounts round to the currency's own decimals (2 for fiat, as before) | ⚠ Intentional: exact values instead of float/2-decimal truncation |
| Buyer pricing, cart, promotions | `ResolvedLinePrice` / `LinePriceTier` gain optional `amountNetExact` / `amountGrossExact`; `BuyerPricingContext` gains optional `currencyDecimalPlaces`; the cart next-tier view gains `unitAmountExact`. Promotion effect amounts keep their padded format; budget sums keep at least two decimals | ✓ ADDITIVE |
| `currencies` | `decimalPlaces` cap raised from 8 to 50; new DI service `currencyPrecisionService`; exchange rates gain `metadata`; providers may return `metadata` (NBP stores its table number) | ✓ ADDITIVE |
| UI | `CrudForm` gains builtin field type `'decimal'` (exact decimal string value); `formatCurrency` gains optional `decimalPlaces` and a `{ showAllDigits }` option, formats decimal strings exactly, rounds to the currency precision when it is known (fiat display unchanged) and shows every digit for codes without a known precision (e.g. ETH) | ✓ ADDITIVE for fiat; ⚠ amounts in non-ISO currencies now display all their digits |
| Event IDs, ACL features, CLI commands, generated files | No change | ✓ n/a |

**Migration path for existing modules**: none required. Code that only reads/writes the `number` fields keeps working with float precision; read or write the `<field>Exact` strings (and use `@open-mercato/shared/lib/decimal` for math) to support amounts beyond float precision. Clients comparing padded strings such as `"40.0000"` should compare numerically.

<a id="staff-logout-runs-without-a-valid-access-token-2026-10-13"></a>

### Staff Logout Runs Without A Valid Access Token (2026-10-13)

`POST /api/auth/logout` answered `401` before its handler ran once the access token expired, so the remember-me session was never revoked ([#7225](https://github.com/open-mercato/open-mercato/issues/7225)). It now declares `requireAuth: false`, like the portal logout:

|Surface|Change|Classification|
|---|---|---|
|API route gating|`requireAuth` `true` → `false`; the handler revokes only the sessions its own cookies identify|⚠️ Narrow relaxation: missing/unverifiable token or no cookie got `401`, now `307` (UPGRADE_NOTES.md)|
|URL, method, response shape|Unchanged|✓ n/a|
|`auth.logout` event|Emitted only for a verified staff `auth_token` (now incl. MFA-pending); `session_token`-only revocation emits none|✓ No ID or payload change|
|Database schema, ACL features, DI names, CLI commands|No change|✓ n/a|

**Migration**: none. A client that read a logout `401` as "already signed out" gets the redirect instead.

<a id="oauth2-grant-lifecycle-core-2026-10-12"></a>

### OAuth2 Grant Lifecycle Core (2026-10-12)

[OAuth2 core spec](.ai/specs/2026-10-01-oauth2-grant-lifecycle-core.md) (parent: [OAuth2 app spec](.ai/specs/2026-09-27-app-spec-oauth2-grant-lifecycle.md) §10.1) adds a tenant-level OAuth2 grant core to `integrations` that no existing integration uses yet. **All changes are additive** except the reserved `__oauth_grant` suffix, an intentional security narrowing that no first-party integration or bundle id hits. Developer guide: `apps/docs/docs/framework/modules/integrations-oauth-grants.mdx`.

|Surface|Change|Classification|
|---|---|---|
|Import paths (§4)|New `@open-mercato/shared/lib/db/advisoryLock` (explicit `exports` entry); `@open-mercato/core/modules/integrations/lib/oauth/{token-endpoint,pkce,authorization,redirect,resource-challenge,descriptor,grant-service,health}` and `…/lib/oauth/testing/fakeAuthorizationServer` — exactly these files, no directory index. Every path, plus `…/lib/credentials-service`, `…/lib/log-service` and the hub's `…/communication_channels/lib/oauth-state`, is verified against the built `dist` by `scripts/check-oauth-publish-shape.mjs` in CI|✓ ADDITIVE (new import paths)|
|Type definitions (§2)|New `OAuthProviderDescriptor`, `OAuthGrantOwner`, `OAuthTokenEndpointResponse`, `OAuthClientAuthMethod`, the grant-service result and inspection types (the inspection carries no token), `AdvisoryLockOptions` (`waitDeadlineMs`, `maxConcurrentHolders`); the `FakeAuthorizationServer` handle with its options, `FakeInjection` and `FakeRotationMode`; error classes `OAuthGrantError`, `OAuthDescriptorError`, `AdvisoryLockUnavailableError` (`reason: AdvisoryLockUnavailableReason` = `'deadline' \|'transient_db' \|'commit_unknown'`); closed unions (`OAuthTokenFailure`, `OAuthConnectFailure`, `OAuthConnectionState`, `OAuthUnavailableReason`, …) that are additive-only, so consumers keep a default branch. `IntegrationOAuthGrantService` is a type to call, not to implement: adding a method is additive. Optional `IntegrationDetailPageConfig.connectTabId`. `CredentialsService`, `IntegrationLogService` and `IntegrationCredentialFieldOauth` are unchanged apart from `@internal` options|✓ ADDITIVE (new types; optional fields)|
|Function signatures (§3)|New `withAdvisoryXactLock`, `createPkcePair`, `buildAuthorizationUrl`, `exchangeAuthorizationCode`, `resolveOAuthRedirectUri`, `classifyResourceChallenge`, `mapInspectionToHealth` with `OAUTH_HEALTH_CODES`, `startFakeAuthorizationServer` with the methods of the handle it returns (`issueAuthorizationCode`, `inject`, `revokeAuthorization`, `reset`, `counters`, `requests`, `issuedTokens`, `close`) and the `IntegrationOAuthGrantService` methods|✓ ADDITIVE (new functions)|
|DI service names (§9)|New scoped `integrationOAuthGrantService`. Contract note: inside the grant lock the service builds its credentials and log services from the core factories, so DI overrides of `integrationCredentialsService` don't apply to grant rows|✓ ADDITIVE|
|API routes (§7)|`GET /api/integrations/:id` gains the nullable `oauthGrant: { status: 'active' \|'invalidated' \|'unavailable' } \|null` (always present; `null` without a live grant) and returns `integration.detailPage.connectTabId`|✓ ADDITIVE (response fields)|
|Widget injection context (§6)|Spot IDs unchanged; the `integrations.detail.v1` context gains the optional `detail.oauthGrant` and `integration.detailPage.connectTabId`|✓ ADDITIVE (context fields)|
|Log and health codes|Log codes `integrations.oauth_*` and the `OAUTH_HEALTH_CODES` values with `OAuthHealthCode`|✓ ADDITIVE; STABLE once released, additive-only|
|Persisted formats|The grant row id `<integrationId>__oauth_grant`; the blob `version`; the lock key `oauth_grant:<integrationId>:<tenantId>:<organizationId>:<userId or ->` and its mapping `pg_try_advisory_xact_lock(hashtextextended(key, 0))`; `resourceKind` `integrations.oauth_grant`; the `Symbol.for` brands `@open-mercato/shared:AdvisoryLockUnavailableError`, `@open-mercato/core:OAuthGrantError` and `@open-mercato/core:OAuthDescriptorError` that keep `instanceof` reliable across module copies. The codes `integrations.oauth_disconnected` and `integrations.oauth_revocation_{pending,confirmed,failed,unsupported,skipped_reconnected,skipped_invalidated}` with their `disconnectId` payload key are read back to derive `lastDisconnect`; the per-process holder-slot registry `globalThis.__openMercatoAdvisoryLockSlots__` is shared by every `@open-mercato/shared` instance|The lock key, its mapping and the brand keys FROZEN for every existing Grant Owner (processes of two versions must exclude each other during a rolling deploy); everything else ADDITIVE-ONLY|
|External dependency|Provider routes import the hub-owned `@open-mercato/core/modules/communication_channels/lib/oauth-state`: `createOAuthState`, `verifyOAuthState`, `consumeOAuthStateOnce`, `OAuthStatePayload`, `OAuthStateConsumeStore` and `OAuthStateError` (its `code` values additive-only, `replay` included) are documented as STABLE; the path's other exports are not covered|✓ No change to the path (now a documented STABLE import)|
|Testing contract|With `OM_ENABLE_TEST_OAUTH_GRANTS` on (or outside production), a descriptor may use `http:` endpoints on a loopback host (`localhost`, `127.0.0.1`, `[::1]`), so a provider's test seam can point its descriptor at an in-process fake; otherwise endpoints are `https:`|STABLE; the flag itself enables nothing else for providers|
|API routes (§7): `GET` / `PUT /api/integrations/:id/credentials`|Answer 404 for any id ending in `__oauth_grant`, also when an integration with that id is registered (I4: grant secrets never reach the admin credentials API)|⚠️ Intentional security narrowing only (no first-party integration id ends in the suffix)|
|Function behaviour (§3, §9): `resolve()` and `resolveUpdatedAt()` of `createCredentialsService` / DI `integrationCredentialsService`|Don't fall through to a `bundleId` ending in `__oauth_grant`, for every caller (integration list and detail GETs, the credentials route, the health service, data_sync); the grant service's Client Configuration read skips it too|⚠️ Intentional security narrowing only (I4, I7; no first-party bundle id ends in the suffix)|
|Explicitly not covered (`@internal`)|`createIntegrationOAuthGrantService`, `IntegrationOAuthGrantServiceDeps`, `requestTokenEndpoint`, `revokeToken`, `OAuthTokenEndpointError` with `OAuthTokenEndpointErrorKind` and its brand, `OAUTH_RESPONSE_MAX_BYTES`, `OAuthClientCredentials`, `OAuthInvalidatedReason`, `oauthProviderDescriptorSchema`, `resolveOAuthProviderDescriptor`, `AdvisoryLockOptions.onWait` with `AdvisoryLockWaitResult`, `isTransientLockDbError` (`@open-mercato/shared/lib/db/pg-errors`), the third parameter `{ kms }` of `createCredentialsService`, `CredentialsWriteOptions.ensureEncryptionMap`, `eraseIntegrationCredentials`, `readCredentialRowLayered`, `LayeredCredentialRead`, `isReservedOAuthGrantId`, `bundleFallthroughId`, `findLatestIntegrationLogsByCodes`, and every export of `lib/oauth/{grant-blob,pin-tenant-dek,error-brand}`|Not a contract surface; may change without the deprecation protocol|
|Not contracts|The test-only route `POST /api/integrations/test-oauth-grants`, its helper `@open-mercato/core/helpers/integration/oauthGrantTestRoute`, the flag `OM_ENABLE_TEST_OAUTH_GRANTS` (apart from the testing contract above) and the `test_oauth_grant` integration (like `test-seed`)|n/a|
|Event IDs, database schema, ACL features, notification types, AI agent and tool IDs, CLI commands|No change|✓ n/a|

**Migration**: none for first-party code. Third-party modules must not register an integration or bundle id that ends in `__oauth_grant` (see `UPGRADE_NOTES.md`).

<a id="staff-logout-uses-postredirectget-2026-11-05"></a>

### Staff Logout Uses Post/Redirect/Get (2026-11-05)

`POST /api/auth/logout` returns 303 instead of 307, even without cookies ([#7383](https://github.com/open-mercato/open-mercato/issues/7383)). It supersedes the October entry. The shared helper defaults to 307.

**Migration:** Accept 303 and follow `Location: /login` with GET. Revocation, cookie expiry, route URL/method, auth events and schema are unchanged. [Spec](.ai/specs/2026-11-05-logout-post-redirect.md#migration--backward-compatibility) · UPGRADE_NOTES.md.

<a id="crud-enrichers-receive-the-record-organization-2026-12-04"></a>

### CRUD Enrichers Receive the Record Organization (2026-12-04)

`makeCrudRoute` list and detail reads with automatic tenant and organization scoping now pass each record's own organization to response enrichers ([#11046](https://github.com/open-mercato/open-mercato/issues/11046)). Before, an "All organizations" read handed every enricher `organizationId: ''`, so enrichers that filter by `context.organizationId` returned empty or zero values (for example `_pipeline.openActivitiesCount` on deals).

|Surface|Change|Classification|
|---|---|---|
|Type interface (§2): `EnricherContext.organizationId`|On record-scoped CRUD reads it is the organization that owns the records in the batch, not the selected organization. `''` still means "no organization": either no single organization is in scope on a non-record-scoped route, or the record has no organization under an all-organizations scope|STABLE type, documented meaning narrowed (JSDoc)|
|Function behaviour (§3): `ResponseEnricher.enrichMany`|A list is split into one batch per authorized record organization, so `enrichMany` may run several times in one request (at most 4 batches in parallel). `userFeatures` are resolved for each batch's organization. `_meta.enrichedBy` / `enricherErrors` are merged in enricher priority order|Behaviour change, no signature change|
|Function behaviour (§3): record-scoped CRUD reads|Records whose organization cannot be confirmed inside the caller's tenant and organization scope, and every record read by a caller without a tenant (`auth.tenantId` null), are returned without enrichment (fail closed) instead of being enriched with `''`|⚠️ Intentional security narrowing|
|Routes with `list.omitAutomaticTenantOrgScope`, custom routes, API interceptors|No change: they keep the request organization (or `''`)|✓ n/a|
|API routes, event IDs, DB schema, ACL features, DI names|No change|✓ n/a|

**Action for enricher authors:** read the organization from `context.organizationId` per call, never cache it across `enrichMany` calls of one request, and treat `''` as "no organization" (`context.organizationId || null`). Do not assume one `enrichMany` call per request; keep per-call work batched so several organizations stay cheap. Enrichers that need the selected organization rather than the record's should take it from the record or from their own scope lookup. [Spec](.ai/specs/implemented/SPEC-041d-response-enrichers.md) · UPGRADE_NOTES.md.

<a id="kms-unavailable-policy-phase-2-2026-12-04"></a>

### KMS-Unavailable Policy Phase 2 (2026-12-04)

[#11616](https://github.com/open-mercato/open-mercato/pull/11616) implements Phase 2 of `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md`. It supersedes the classification of the 2026-11-25 "Encrypted custom field writes" entry in `BACKWARD_COMPATIBILITY.md`. Operator and module-author steps: [Tenant data encryption: no silent plaintext when no key is available](#kms-unavailable-phase2-policy).

|Surface|Change|Classification|
|---|---|---|
|API routes (§7)|With encryption on and no usable tenant key, writes of encrypted fields and reads that would return ciphertext answer 503 `code: ENCRYPTION_UNAVAILABLE` (with `Retry-After` while Vault is configured but down) instead of storing or returning plaintext/ciphertext. Search answers 503 with no partial results. Public sign-in routes answer their generic 500 without a `code`|STABLE behaviour change; bridge `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` (not for a selected KMS driver, secrets or reads)|
|Function behaviour (§3)|`encryptEntityPayload`, custom-field and custom-entity encrypt helpers, `findWithDecryption` and the query engines throw `EncryptionUnavailableError` (a `CrudHttpError`, 503) where they used to write plaintext or return ciphertext|STABLE behaviour change; same bridge|
|DI service (§9) `tenantEncryptionService`|Gains `requireWriteDek`, `resolveWriteDecision`, `sealWithWriteDecision`, `runWithPinnedWriteDek` and the optional constructor option `strictProvider`. A replacement without them keeps working through the `serviceKeys.ts` bridge, with the limitations in the guide; no replacement has to change before `getDek` is removed (not before 0.14.0)|✓ ADDITIVE, bridged|
|Type interfaces (§2)|`KmsService.readKeyListingIsComplete?`, `CommandRuntimeContext.tenantId?`, `CrudHttpError` `headers` option, optional `ignoreRuntimeHealth` on `QueryEncryptionService` and `EncryptedFieldNameSource`|✓ ADDITIVE (optional members)|
|New exports|`EncryptionUnavailableError`, `isEncryptionUnavailableError`, `resolveEncryptionUnavailablePolicy`|✓ ADDITIVE|
|Env vars|New `OM_ENCRYPTION_UNAVAILABLE_POLICY` (`reject` default, `plaintext`); `turbo.json` passes the encryption variables to `initialize`, `reinstall` and `db:migrate`|✓ ADDITIVE; the default is the behaviour change above|
|CLI (§13)|`mercato init` checks the key source and exits 78 when it fails under `reject`; on a fresh non-production install it writes a generated key into an empty `TENANT_DATA_ENCRYPTION_FALLBACK_KEY=` line of `.env` (the one exception to "an existing `.env` is never modified")|STABLE behaviour change, disclosed here|
|Event IDs, database schema, ACL features, notification types, widget spots|No change|✓ n/a|

**Migration**: follow the [guide](#kms-unavailable-phase2-policy). Installs that need the old write behaviour during the upgrade set `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` on every process.

<a id="kms-unavailable-policy-phase-3-2026-12-06"></a>

### KMS-Unavailable Policy Phase 3 (2026-12-06)

Phase 3 of `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md` ([#11800](https://github.com/open-mercato/open-mercato/pull/11800) Vault response classification, [#11799](https://github.com/open-mercato/open-mercato/pull/11799) raw writers through the encryption service, [#11803](https://github.com/open-mercato/open-mercato/pull/11803) strict write resolver, and the release PR). While Vault is configured (a non-empty `VAULT_ADDR`) no write is sealed with the env-derived key. Not an Emergency Security Exception: the bridge for the write default stays `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext`, which on Vault + fallback installs now stores plaintext during an outage instead of derived ciphertext (D63). Operator and module-author steps: [Tenant data encryption: no writes with the env fallback key while Vault is configured](#kms-unavailable-phase3-vault-writes).

|Surface|Change|Classification|
|---|---|---|
|API routes (§7)|New 503 `ENCRYPTION_UNAVAILABLE` on Vault + fallback installs where the derived key used to seal or open: writes for a tenant whose Vault key the process does not hold during an outage, or when the token cannot create a missing key; cold reads of Vault-sealed values during an outage, also on Vault-only installs with a denied token; credentials save, API-key create, OAuth connect and MCP session secrets during an outage. Signup, onboarding start, staff reset and portal login answer their generic error instead of succeeding. No `Retry-After` for `VAULT_ADDR` without `VAULT_TOKEN`|STABLE behaviour change; bridge `plaintext` for writes (D63)|
|Function behaviour (§3): `TenantDataEncryptionService.getWriteDek`, `requireWriteDek`, `encryptEntityPayload`|With a KMS that implements `resolveTenantWriteDek` they take only the Vault key: process-wide strict map, then the KMS cache, then one strict lookup that creates the key only after Vault answered `absent` (`requireWriteDek` with provisioning, `provisionFirst` included, D65). `absent` is remembered per key id for `VAULT_RECOVERY_COOLDOWN_MS`; a create bypasses it (D57, D66). Reads never start a strict lookup; a read-key list fetched without a current key expires after one cooldown (D71)|STABLE behaviour change; JSDoc updated|
|Function behaviour (§3): `createKmsService()`|A non-empty `VAULT_ADDR` means Vault mode whatever the token: with an empty `VAULT_TOKEN` it returns `FallbackKmsService` around the unusable primary (fallback key read-only, no write key, mode `vault+env-fallback` instead of `env-key`) or `NoopKmsService` without a fallback key, and logs one warning per process (D64)|STABLE behaviour change; fix: set the token or unset `VAULT_ADDR`|
|Function behaviour (§3): `resolveEncryptionRetryAfterSeconds`|Also requires a non-empty `VAULT_TOKEN` when keying on `VAULT_ADDR` (D69). The integrations credentials and health routes answer a credentials outage with the same 503 body and `Retry-After`|Behaviour change|
|Function behaviour (§3): `createKmsService()` instance lifetime ([#11821](https://github.com/open-mercato/open-mercato/issues/11821))|Without `OM_KMS_DRIVER` it returns one instance per process and configuration instead of a new one per call (D75): every caller shares the Vault key cache and circuit breaker, so after a failure no Vault request is sent until `VAULT_RECOVERY_COOLDOWN_MS` ends; a call that sees other settings gets a new instance. `retryWithFreshKms` on the session-key lookups does not retry when the supplied `kms` is that instance, so it sends no Vault read while it cools down. With Vault and an env fallback key, the legacy `getTenantDek`/`createTenantDek` of the returned instance hand out the derived key for every tenant while the shared breaker is open (one cooldown after any tenant's failure); use `resolveWriteDek`/`resolveReadDeks`, which refuse or try every read key. Do not `close()` the returned instance (the next call would build a new one and drop its key cache); construct `HashicorpVaultKmsService` for a client of your own. Tests that need a cold instance call the new `resetKmsServiceForTests()`|STABLE behaviour change (signature unchanged); ADDITIVE export|
|Function behaviour (§3): `VaultKmsClient` key reads ([#11821](https://github.com/open-mercato/open-mercato/issues/11821))|Concurrent `getTenantDek` and non-creating `resolveTenantWriteDek` calls for one tenant share one Vault read and its outcome (D76); creating calls keep their own read|Behaviour change (fewer requests, same results)|
|Function behaviour (§3): `HashicorpVaultKmsService` / `VaultKmsClient` reads|404 bodies are classified: `absent` (the only case that creates a key), `bad_route`, `key_deleted`. 401, 403, `bad_route`, 429, other 4xx and 5xx open the breaker, so `isHealthy()`, `resolveEncryptionMode()` and `TenantDataEncryptionService.isEnabled()` report unavailable on Vault-only installs; `key_deleted` keeps it closed. `createTenantDek` creates only after `absent`. Under `OM_KMS_DRIVER=open-mercato/vault` a misrouted 404 throws `bad_route` (503) instead of returning `null`. `probe()` unchanged (D21, D73, D74)|STABLE behaviour change|
|Deprecated key getters (§3, §9)|`getDek`/`createDek` and `KmsService.getTenantDek`/`createTenantDek` keep the legacy selection (Vault key, else derived key), and so do a subclass overriding `getDek` and a `getDek`-only replacement `tenantEncryptionService` (D54). One warning per process when they hand out the derived key while Vault is configured. Removal not before 0.14.0|✓ Bridged, deprecated|
|Type interfaces (§2)|`VaultKmsErrorCode` (`@open-mercato/kms-driver-vault`) gains `bad_route` and `key_deleted`. `KmsService.resolveTenantWriteDek?` now has an implementation contract: never the env-derived key, throws on refusal or failure, `null` only when no key exists. `SessionSecretOptions` gains optional `encryptionService` (`WriteKeyService`, so a `getDek`/`createDek`-only replacement works through the `serviceKeys.ts` bridge). `CredentialsEncryptionService` (the widened second parameter of `createCredentialsService`: `EncryptionMapCacheInvalidator` plus optional `requireWriteDek` and the optional, `@internal` `getHeldCurrentDek`) is new. `KmsService.isConfigured?` (`false` for Vault without its token) is new|✓ ADDITIVE (an exhaustive `switch` on the error code needs new cases)|
|New exports|`VaultKmsClient.resolveTenantWriteDek(tenantId, { createIfMissing })` (D72), `isVaultAddressConfigured()`, the D68 boot-time capability check (`startVaultCapabilityCheck`, `shouldRunVaultCapabilityCheck`, `logVaultCapabilityCheckResult`, type `VaultCapabilityCheckOptions`; `resetVaultCapabilityCheckForTests` is a test seam); optional `mode` parameter of `buildDerivedKeyFallbackBannerLines`. `TenantDataEncryptionService.getHeldCurrentDek`, `withHeldCurrentDek` and `resetLegacyDerivedKeyWarningForTests` are `@internal` or test seams, not contracts|✓ ADDITIVE|
|Raw-KMS writers|Integration credentials, OAuth grant saves and API-key session secrets take their write key from the DI `tenantEncryptionService` (`requireWriteDek(tenantId, { secret: true })`, through the `serviceKeys.ts` bridge for a replacement without it, D42, D55, D56); a service throw maps to `CredentialsEncryptionUnavailableError` (`no-dek`). The raw `resolveWriteDek(kms, …)` stays outside an app container|Behaviour change, signatures widened additively|
|CLI (§13)|`entities rotate-encryption-key --dry-run` prints `no Vault key yet, created on the real run` or `no write key available (Vault unreachable or denied)`; a real rotation run creates the missing Vault tenant key through its encrypt path, and stops for a tenant on `denied`, `bad_route` or an outage with no derived write (D67)|STABLE behaviour change, disclosed here|
|Compose (`docker-compose.fullapp.yml`, starter, create-app template)|The preflight refuses `VAULT_ADDR` without `VAULT_TOKEN` under either policy (D70)|Behaviour change; the default setup is unchanged|
|Startup output|The derived-key banner reads "in use for reading only" in `vault+env-fallback`; the startup line reports the missing `VAULT_TOKEN` as a configuration error, names variables only, never values (D69)|Not a contract|
|Surfaces Phase 2 shipped without a record|`KmsService.describeMode?`, `KmsMode`, `describeKmsMode`, `buildKmsBootBannerLines`, `writeKmsBootBanner`, `VaultKmsClient.isConfigured`/`preflight` with `VaultPreflightResult`, `runWithSealedReadsKept`, `isReadKeyUnavailable`, `RequireWriteDekOptions.provisionFirst` (#11793)|✓ ADDITIVE, recorded here|
|Event IDs, database schema, ACL features, DI keys, notification types, widget spots|No change|✓ n/a|

**Migration**: follow the [guide](#kms-unavailable-phase3-vault-writes): check the token's `create` capability before upgrading, and choose `reject` or `plaintext` knowingly. Rollback restores derived writes; data written meanwhile stays readable and Vault keys created meanwhile stay preferred.

### PostgreSQL Search-Token Provider (2026-12-09)

Spec: `.ai/specs/2026-12-07-search-token-providers.md` (PR `#11895`, implemented in PR `#12074`). No database migration.

|Surface|Change|Classification|
|---|---|---|
|Package & exports (§4)|New MIT workspace package `@open-mercato/search-token-provider-postgres` exporting `searchTokenProvider` (`open-mercato/postgres`), `createPostgresSearchTokenProvider`, `SearchTokenDictionaryOverflowError`, and `POSTGRES_SEARCH_TOKEN_PROVIDER_ID`; new `@open-mercato/shared/lib/search/tokenProvider` export subpath|✓ ADDITIVE (STABLE)|
|Type interfaces (§2)|New `SearchTokenProvider` (contract version `1`), `SearchTokenPostgresSupport`, `SearchTokenHostCallbacks`, `SearchTokenLogicalProjection`, `SearchTokenReadContext`, `SearchTokenProviderDefinition`, `SearchTokenProviderRegistration`, `SearchTokenProviderManifest`, and `SearchTokenProviderError` (`SearchTokenProviderErrorCode` is additive-only)|✓ ADDITIVE (STABLE)|
|App provider registration & generated manifest (§14)|New optional app registration file `src/providers/search-token.ts` exporting `searchTokenProviders`; CLI generator emits `.mercato/generated/search-token-providers.generated.ts` exporting `searchTokenProviders: ReadonlyArray<SearchTokenProviderRegistration>`|✓ ADDITIVE (STABLE)|
|Existing `shared` search facades (§3, §4)|`packages/shared/src/lib/search/{tokenLookup,availability,dictionary,storageMode}` remain thin host facades preserving all existing exports, `<DB = SearchTokenDictionaryDatabase>` generics, `isSearchFilterOp`/`hasSearchFilter`, and `SearchTokenDictionaryOverflowError` identity; `lib/search/config.ts` stays browser-safe and `shared/src/index.ts` stays empty|✓ Preserved|
|Database schema, CLI commands, events, DI keys, API routes, ACL features|No change; `#11831` Emergency Security Exception and `@deprecated earliest-removal=0.13.0` bridges remain in effect|✓ n/a|

**Migration**: none required for existing apps; standalone apps opting into explicit app registration add `src/providers/search-token.ts`, wire `setSearchTokenProviderManifestLoader` in `src/bootstrap-common.ts`, and run `yarn generate`.
