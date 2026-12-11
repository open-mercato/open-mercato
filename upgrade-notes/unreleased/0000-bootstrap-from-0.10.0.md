---
kind: upgrade-note
note: Bootstrap window for unreleased entries accumulated after 0.10.0
---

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

No database migration. [Batch specification](../../.ai/specs/2026-12-07-server-side-security-boundaries.md).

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

## Request-container memo flag compatibility (#2977)

`OM_REQUEST_CONTAINER_MEMO=on` now selects the audited process DI root from #8989 when `OM_PROCESS_CONTAINER_ROOT` is unset. An explicitly configured `OM_PROCESS_CONTAINER_ROOT` takes precedence, including `off`. Both options default to off. To use the alias with a copied `.env.example`, remove the explicit `OM_PROCESS_CONTAINER_ROOT=off` entry; otherwise that entry intentionally keeps the optimization disabled.

Registration definitions and audited infrastructure are reused across the process, including HTTP, CLI, workers and server-rendered pages. Every `createRequestContainer()` caller still receives its own EntityManager, query/data engines and command bus; caller-local registrations and units of work are never shared. Unmarked custom registrars, module DI overrides and custom event buses retain the complete legacy builder.

This replaces the unsafe prototype that shared one initialized container per HTTP request. `createRequestContainer({ fresh: true })` remains accepted; every call now provides that isolation without the option. Prefer `OM_PROCESS_CONTAINER_ROOT` for new deployments. No database migration, route, event or DI-key change is required.

<a id="kms-unavailable-phase3-vault-writes"></a>

## Tenant data encryption: no writes with the env fallback key while Vault is configured

Phase 3 of `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md`. No database migration. Compatibility record: [KMS-Unavailable Policy Phase 3](../compatibility-records/0000-legacy-records.md#kms-unavailable-policy-phase-3-2026-12-06).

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

See [Message Attachment Participant Access Control](../../.ai/specs/2026-12-02-messages-attachment-access-control.md#migration--backward-compatibility).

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
and rejections as appropriate. See the [compatibility spec](../../.ai/specs/2026-11-06-staff-message-decision-authorization-8884.md).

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
[operator rollout and rollback guide](../../packages/enterprise/README.md#tenant-rls-operations).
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
review [the analysis](../../packages/enterprise/tests/rls/pool40-analysis.md) before rollout.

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
before restarting them. [Agent Orchestration Scaling](../../apps/docs/docs/deployment/agent-orchestration-scaling.mdx)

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

The script is optional and has no undo. Take a deployment backup before applying it. It runs only when invoked explicitly. Use the query in the [security specification](../../.ai/specs/2026-10-20-notification-action-command-authorization.md) to inspect pending historical rows before applying cleanup.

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

The new Enterprise `maintenance` module turns on with `OM_ENABLE_ENTERPRISE_MODULES=true` ([guide](../../apps/docs/docs/enterprise/maintenance-mode.mdx), [specification](../../.ai/specs/enterprise/2026-11-13-maintenance-mode.md)). There is no database migration.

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

See [CRM record creation provenance](../../.ai/specs/2026-10-22-crm-record-creation-provenance.md) for the attribution and compatibility details.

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

[Compatibility spec](../../.ai/specs/2026-07-28-audit-log-read-tenant-scope-fail-closed.md).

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

See [Staff identity boundaries](../../.ai/specs/2026-11-24-staff-identity-boundaries.md) for compatibility and rollout details.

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
[dictionary key specification](../../.ai/specs/2026-09-18-dictionary-key-namespaces.md#system-dictionary-preservation-10341).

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

[Implementation spec](../../.ai/specs/enterprise/agent-orchestrator/2026-11-24-trace-ingest-scope.md)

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
- **Security exceptions.** See the [sort-map specification](../../.ai/specs/2026-11-07-crud-sort-map-boundary.md), [deleted-row access](#explicit-deleted-row-list-access-9154), and [relation labels and global query scope](#issue-9106) for the affected clients and migration steps.
- **Empty `in` / `not in` (#7637).** Join-column, custom-field and index-doc filters with an empty list compile to never-match / match-all instead of invalid SQL.
- **Search on plaintext columns (#5803).** With `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS` off (default), a search-token match on a column the encryption map reports as plaintext must also contain each search word (case- and accent-folded), so `?search=2026-08` no longer returns `2026-01`. Encrypted columns are unchanged. The folding uses Postgres `normalize()`, which requires a UTF8 database (PostgreSQL 13+).

<a id="issue-9106"></a>

## Relation options and explicit global query scope (#9106)

Generic relation lookups for Staff time projects, tasks, and reports return 403. These records have dedicated access rules, so custom pickers should load options through the Staff timesheet APIs and adapt the authorized records to option values and labels. Review existing relation field `optionsUrl` settings for these targets before upgrading. Stored relation values remain available to the owning modules.

Relation-option lookups now require the target entity's existing read authority, refuse platform-only and undeclared system targets, and accept only server-declared or fixed safe label fields. Clients should omit `labelField` or choose a declared label rather than request arbitrary columns. Lookup batches are capped at 100; split larger ID lists. Authorized callers can read scoped custom labels and declared module labels. Every first-party system entity declared in a `ce.ts` maps to its own module's view feature; third-party declared system targets without a mapped read feature require a superadmin.

For stored relation fields, edit the field configuration and remove the `labelField` query parameter from the existing `optionsUrl` to use the target’s default label. Keep the other query parameters. If the field needs a specific label, use a label declared by the owning module or the custom entity definition.

Module authors querying a table with neither `tenant_id` nor `organization_id` must explicitly use the existing trusted `omitAutomaticTenantOrgScope: true` option and enforce their own visibility filters. Never bind that option to a request parameter. Operators should review metadata-only roles that relied on excessive access and audit unintended secret or cross-tenant reads. No persisted data, migrations, startup options or configuration formats change. The security exception needs named human-maintainer acknowledgment before merge; automation does not supply it. [Specification](../../.ai/specs/2026-11-16-relation-options-query-scope.md).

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
is required. See the [filter specification](../../.ai/specs/implemented/2026-04-03-advanced-datatable-ux.md#migration--backward-compatibility).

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

Production installs seed sample portal accounts only when provided a private `OM_INIT_PORTAL_DEMO_PASSWORD`. Deactivate or reset older sample identities and revoke their active portal sessions. Restrict access to shared development registries and reprovision any registry that previously accepted anonymous writes. Existing external Verdaccio publishers should use a token issued for the provisioned publisher account. The bundled Traefik HTTPS routers now send a host-scoped HSTS policy. See the [deployment migration instructions](../../docker/README.md#updating-existing-deployments) and [registry authentication notes](../../config/verdaccio/README.md).

## `ecommerce` treats `customer_groups` and `customer_accounts` as optional peers (#9196)

`ecommerce` declares `requires: ['catalog', 'sales', 'customers']`. The Customers requirement was previously inherited through Sales.
With `customer_groups` disabled,
storefront buyer context falls back to channel-only pricing and assortment (no group terms,
no purchase on account, no approval threshold). With `customer_accounts` disabled, hostname
routing returns 404, and slug-based storefront requests require `OM_ECOMMERCE_DEV_STORE_SLUG=true`.
A store domain binding that sets `domainMappingId` still returns a 400 validation error in this
configuration. Behavior is unchanged when both optional modules are enabled. Previously,
`yarn generate` required both modules in the enabled module list. Keep them enabled in
`src/modules.ts` if your app uses their features. See
[module dependencies](../../apps/docs/docs/architecture/module-dependencies.mdx).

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

No database, event-id, route, or ACL-feature change. No stored credential or data becomes unusable — this only changes which auth path an HTTP tool call is allowed to take. See [security exception record](../security-exceptions/0000-legacy-security-exceptions.md#mcp-http-session-token-no-fallback-2026-11-14-5173) and spec [`2026-11-14-mcp-http-session-required-no-fallback.md`](../../.ai/specs/2026-11-14-mcp-http-session-required-no-fallback.md).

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
[migration and compatibility specification](../../.ai/specs/enterprise/agent-orchestrator/next/2026-06-26-agent-attachments-and-artifacts.md#migration--backward-compatibility).

## Optional process DI root (#8989)

`OM_PROCESS_CONTAINER_ROOT=on` enables generation-owned registration/bootstrap with isolated caller scopes. It defaults to off pending workload qualification. Existing `createRequestContainer()` calls retain separate EntityManagers and mutation boundaries. No schema migration is required.

Custom module/app registrars continue through the legacy builder unless explicitly audited and marked with `defineProcessDiRegistrar`. Use `asScopedService` for factories that need the resolving caller; never capture a process root as the request container. Module DI overrides and custom event buses also select the legacy builder to preserve registration and subscriber ordering. See the request lifecycle documentation for setup hooks, counters and explicit event-context boundaries.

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

[Specification](../../.ai/specs/enterprise/2026-11-15-sso-authority-ceiling.md).


## `sync_akeneo` no longer requires `sales` (#9211)

`sync_akeneo` now declares `requires: ['integrations', 'data_sync', 'catalog', 'progress']`.
`sales` is an optional peer: with it disabled, product import still runs and skips
channel-bound offers and prices, logging the `sync_akeneo.sales_channels_unavailable`
warning. `progress`, which import jobs already used, is now an explicit requirement; it was
previously enabled transitively through `sales` → `customers`. Apps that pass
`yarn generate` today are not newly rejected, and no action is needed unless your app
relied on `sync_akeneo` to force `sales` (and its `customers` chain) on. No API, schema
or configuration change. See
[module dependencies](../../apps/docs/docs/architecture/module-dependencies.mdx).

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
See the [migration specification](../../.ai/specs/enterprise/implemented/SPEC-ENT-001-2026-02-17-security-module-enterprise-mfa.md#mfa-removal-audit-hardening-9144).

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

[Rollout, inventory predicate and coverage](../../.ai/specs/2026-11-16-workflow-event-identity-rollout.md).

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

[Specification and coverage](../../.ai/specs/2026-07-06-eudr-compliance-module.md#migration--backward-compatibility).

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

[Migration and rollback runbook](../../starters/docker/encryption-migration.md) ·
[Specification](../../.ai/specs/2026-11-01-7231-compose-encryption-key.md).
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
[Policy and migration specification](../../.ai/specs/2026-11-05-private-attachment-read-permission.md).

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

[Implementation specification](../../.ai/specs/2026-11-04-create-app-template-flag.md).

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

[Implementation specification](../../.ai/specs/2026-10-29-production-content-security-policy.md).

## Undoing entity translation changes (#9099)

Undo now returns HTTP 409 with code `translations.errors.undoConflict` when
the current translations conflict with the saved action. The server leaves the
translations unchanged. Refresh the record and inspect the current values
before retrying. A successful undo of a delete restores the original row ID.
No database migration is required.

Actions recorded before the upgrade retain their original snapshots. If a
translation was edited concurrently with one of those actions, verify its
history before undoing it.

## Credential policy enforcement (#3821)

Supplied plaintext setup passwords, explicit derived-account environment overrides, and customer password creation/reset/change now follow the configured shared password policy. Production `auth setup` no longer honors weak-password skip aliases; provide a compliant password instead. Existing hashes and login inputs are unchanged. Explicit development-only demo/skip flows and trusted prehashed imports remain supported.

The isolated integration runner retains its historical disposable fixture credentials. It uses an explicit fixture password policy only in its database-initialization subprocess; the app and test subprocesses retain the configured runtime policy. This does not relax production credential validation or change existing hashes/login behavior.

Client applications must send compliant passwords for customer signup, invitation acceptance, reset confirmation, password change, administrator creation and administrator reset, and handle validation failures without retrying the rejected value. Operators and direct setup-service callers must supply policy-compliant plaintext passwords and explicit derived-account overrides; production bootstrap scripts must stop relying on all four skip aliases and handle primary validation exit code 2. Review credentials created under the former bypass and rotate them through authorized flows when appropriate; this update does not rotate stored credentials. Piotr Karwatka (@pkarw) approved the scoped direct-setup/customer security exception on 2026-11-13; see [migration and compatibility scope](../../.ai/specs/2026-11-12-credential-policy-enforcement.md#migration--backward-compatibility).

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

**Action for integrators:** accept 303 instead of asserting 307 and follow Location with GET. Operators need no configuration or database migration. Session revocation, cookie expiry and events retain their current behavior, and other users of the shared redirect helper still default to 307. See [spec](../../.ai/specs/2026-11-05-logout-post-redirect.md).

## Production bootstrap superadmin credentials (#7809)

With `NODE_ENV=production`, `mercato init` now rejects missing, blank, or built-in placeholder superadmin passwords and enforces the configured `OM_PASSWORD_*` policy. `--skip-password-policy` and `--allow-weak-password` no longer bypass it in production. Development and test defaults remain unchanged.

Operators using starter or generated-app full-app Compose deployments must set a unique `OM_INIT_SUPERADMIN_PASSWORD` securely before first initialization or reinstall; the Compose `password` fallback is only usable outside production. Existing initialized databases still support `--skip-if-initialized` without bootstrap credentials. Bootstrap scripts must supply the secret via environment or `--password` and handle initialization failures. Do not store secrets in source control or logs.

This does not rotate existing credentials. If a deployment previously initialized with a predictable password, rotate the superadmin credential and review account access separately. No schema migration is needed. See [the specification](../../.ai/specs/2026-11-06-production-bootstrap-credentials.md#migration--backward-compatibility). Maintainer @pkarw approved the production-only emergency security exception on 2026-11-06; see the specification for the approval record. QA and validation remain required.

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

**Compatibility:** Piotr Karwatka (@pkarw) explicitly approved the Emergency Security Exception on 2026-11-12, waiving deprecation steps 1–3 for this STABLE API/command narrowing; the dated ledger records the approval. No bridge can retain the old unrestricted assignment safely. See [the focused spec](../../.ai/specs/2026-11-05-customer-comment-author-attribution.md).

### MFA method encryption (#3854)

With tenant encryption enabled, Security now encrypts MFA method secrets and provider metadata, including legacy TOTP seeds. Apply the additive `secret_hash` migration before deploying the new writes; regenerate module registries. In-flight plaintext pending setups remain compatible and new setups use the lookup hash. The MFA methods list returns public provider metadata without the private legacy TOTP seed. Do not roll back to code that cannot decrypt these fields.

The SQL migration registers existing enabled scopes; it cannot encrypt historical seeds. During the established encryption maintenance window, preview `mercato entities rotate-encryption-key --tenant <tenant UUID> --dry-run`, then run without `--dry-run` and without an old key for every affected tenant, following the existing maintenance safety gates. Restart replicas and verify no plaintext remains. Disabled encryption/maps remain unchanged. This does not erase old backups or log snapshots; suspected exposure requires re-enrollment. See [the rollout spec](../../.ai/specs/enterprise/2026-11-07-mfa-secret-encryption.md).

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

**Compatibility:** this change invokes the emergency security exception (deprecation steps 1–3 waived); named maintainer approval is pending on the PR. See [the spec](../../.ai/specs/2026-11-26-issue-9142-task-completion-field-allowlist.md).

## Signal payloads (#10609)

The HTTP signal routes (`POST /api/workflows/instances/:id/signal`, `POST /api/workflows/signals`) now refuse, with HTTP 400 and a `code`, a signal that could rewrite engine-owned run state: a payload carrying an engine-reserved key (`__`-prefixed keys such as `__agentOutcome`, `__guardrailBlock`, `__result`, `__park`, `__error`, plus `_pendingAsyncActivities` — `RESERVED_SIGNAL_PAYLOAD_KEY`, with the refused keys in `reservedKeys`); an engine-internal signal name (`agent_orchestrator.proposal.ready`, `workflows.sub_workflow.completed` — `RESERVED_SIGNAL_NAME`); and a signal to a run parked on an INVOKE_AGENT or SUB_WORKFLOW step, whatever signal name the step declares (`RESERVED_SIGNAL_TARGET`; the correlation fan-out reports it per instance in `failures`). Previously a caller holding only signal rights could fake an agent disposition or resume a parent before its child finished. The context PATCH and advance routes now also refuse `__agentOutcome` and `__guardrailBlock` as reserved context keys.

Integrations must send ordinary business keys only. Agent dispositions go through the agent_orchestrator proposal dispose API, and sub-workflow parents resume when the child completes. In-process callers of `sendSignal` are unaffected; the new optional `origin: 'external'` option opts a caller into these checks. No database migration, environment variable or configuration change is required.

**Compatibility:** this narrows STABLE API behaviour and invokes the emergency security exception (deprecation steps 1–3 waived); named maintainer approval is pending on the PR. See [the spec](../../.ai/specs/2026-12-02-issue-10609-signal-reserved-keys.md).

## Bounded Work Inbox pagination (#8165)

`GET /api/workflows/work-inbox` (and claim-next) now select one globally ordered page of candidate keys inside PostgreSQL and load only that page, so a deep `offset` no longer materializes every skipped row from every source. Order is priority (extreme, high, medium/unset, low), then due date ascending with undated last, then creation ascending, then id, module and kind in byte order — previously undated ties could fall back to registry order. `pagination.total` stays the exact candidate count; `hasMore` now counts the candidates a page consumed (entity-hidden ones included). The response adds optional `meta.sourceIssues` (`{ moduleId, kind, code }`, codes `bounded-pagination-unsupported` / `source-failed`) and `diagnostics.scope: 'page'` plus `diagnostics.candidateCount`: entity-hidden diagnostics now cover the returned page only.

Third-party Work Inbox sources should implement the new optional `bounded` capability on `WorkInboxSourceProvider` (`prepare(query, context)` returning a key relation — entity, scoped `where`, and the `id`/`priority`/`dueAt`/`createdAt` properties — plus `hydrate(ids, context)` loading only those ids). A source that still only implements `list` is reported in `meta.degradedKinds` and `meta.sourceIssues` as `bounded-pagination-unsupported`; for one minor release it is still read through `list` (asked for the `offset + limit` prefix, as before) and merged into the page, after which list-only sources stop being queried. While such a source is admitted, the bounded sources are read as the same prefix, so deep pages lose the bounded cost guarantee until every source implements `bounded`. `list` remains part of the type and is `@deprecated`. No database migration, environment variable or configuration change is required.

**Compatibility:** response changes are additive; excluding list-only providers and page-scoped diagnostics are behaviour changes recorded in [the spec](../../.ai/specs/2026-11-22-bounded-work-inbox-pagination.md) and pending maintainer confirmation.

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
See the [grant ceiling specification](../../.ai/specs/2026-11-26-auth-current-grant-ceilings.md)
and [@kmrosiek’s waiver decision](https://github.com/open-mercato/open-mercato/pull/10828#issuecomment-7258656190).

## Apps can narrow the shipped locale set (#10954)

`@open-mercato/shared/lib/i18n/server` (and `/locale-registry`) exports `restrictLocales(codes)`, the counterpart of `registerLocales`. It sets an app-level allow-list that `getSupportedLocales()` intersects with the shipped and registered locales, always keeping `defaultLocale` and the shipped order:

```ts
import { restrictLocales } from '@open-mercato/shared/lib/i18n/server'

restrictLocales(['en', 'pl'])
```

Every consumer of the supported set follows it: `detectLocale()` and `resolveTranslations()` in pages and API handlers, `OM_FORCE_LOCALE`, the tenant locale resolver, `/api/auth/locale`, the language switcher, onboarding emails and the translations locale settings. An app that wrapped its layouts or proxy with its own locale allow-list to hide `es`/`de`/`ko` can replace that wrapper with one `restrictLocales` call at server bootstrap.

Without a `restrictLocales` call nothing changes. Two related call sites now read the runtime set instead of the raw `locales` constant: onboarding (start route and ready email), which accepts a locale only when it is both shipped and served, and `GET /api/translations/locales`, whose default selection is the shipped locales the app still serves. The promotions benefit labels editor now reads the served set from the i18n context (`useSupportedLocales()`), so a tenant's locale selection narrows its locale picker too.

See [Narrow the Supported Locale Set](../../.ai/specs/2026-11-30-narrow-supported-locales.md).

## API-key cost 12 and verification throttling (#3811, carry-forward of #8376)

New API-key hashes use bcrypt cost 12; existing keys remain valid without rotation or migration. Application/MCP API-key verification and public agent OAuth verification now run in isolated per-process admission lanes with fixed-size per-key/per-client buckets and bounded per-lane work budgets (with no comparison-result cache), so public OAuth dummy checks or single-key brute-force traffic cannot starve unrelated API-key or MCP clients. Clients can receive 429 with Retry-After when verification capacity is exhausted and should retry accordingly. Internal consumers must propagate ApiKeyVerificationRateLimitError as temporary overload, never treat it as a bad credential or rotate keys because of it. The standard request-authentication cache remains compatible but is not the DoS protection. Deploy every app/MCP process; retain ingress rate limiting for distributed traffic and database/connection pressure. See `.ai/specs/2026-11-06-api-key-bcrypt12-rate-limiting.md` for capacity and residual-risk details.

Internal business-rule/workflow calls now honor explicitly marked API-key authentication-capacity rejections with bounded retries and the same temporary key. Generic handler 429s, authorization errors and network failures receive no additional transport retries. Workflow redirect guards remain; CALL_OPEN_MERCATO now refuses redirect responses to preserve the retry marker's origin. Existing caller timeouts still apply.

## Standalone app Jest config transforms `kysely` and skips `__integration__` (#7621)

New apps scaffolded with `create-mercato-app` get a `jest.config.cjs` that transforms `kysely` and ignores `__integration__/` specs. `kysely` ships as ESM only and is imported by `@mikro-orm/sql` and by framework modules such as notifications, so unit tests that load `@mikro-orm/postgresql` or those modules failed with `Must use import to load ES Module`. The Playwright specs under `__integration__/` were collected by Jest and failed.

Existing apps own their copy of `jest.config.cjs`. To pick up the fix, add `kysely` next to `@mikro-orm` in `transformIgnorePatterns` and add `'/__integration__/'` to `testPathIgnorePatterns`. No database migration or runtime change is involved.
