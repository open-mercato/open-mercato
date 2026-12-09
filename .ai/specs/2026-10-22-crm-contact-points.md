# CRM contact points

## 📝 TLDR

Add multiple email addresses and phone numbers to CRM people and companies while preserving `primary_email` and `primary_phone` for existing consumers. A scoped child entity owns each value, its classification, delivery health and version. One transaction maintains primary selection and the legacy projection, and contact-point routes commit the audit log in that same transaction. Existing records need no backfill. Legacy writes are bridged into child rows under the parent lock. A record whose projection is not yet represented by child rows reports `reconciliation: required`, and one idempotent reconcile action materializes it before contact-point writes proceed. Each request runs mutation guards once, for the resource it addresses, and binds the guarded target and version to the locked write; the other rows and the projection it changes are cascades of that write, protected by the parent lock and versions. Secondary values are stored, shown and edited, but no consumer matches on them in this capability. Secondary-address matching is specified separately in [CRM contact-point matching](2026-12-08-crm-contact-point-matching.md). This independently deployable capability supports [issue #7700](https://github.com/open-mercato/open-mercato/issues/7700) and the [Phase 1 umbrella](2026-10-22-crm-field-model-phase-1.md).

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
|---|---|---|
| Q1. One specification for all CRM field changes? | Separate contact points from permissions, identifiers and deal changes. | Multiple addresses are useful without a consent engine. |
| Q2. What happens to existing primary fields? | They stay the supported compatibility projection, read and written as today, with writes adapted through the shared contact-point bridge. The bridge never refuses a legacy write that the field validators accept for contact-point policy reasons (limit, duplicates); storage failures (an unavailable encryption key, an unreadable stored row) fail it as they would for any encrypted field. They are not deprecated: issue #7700 rule C keeps them as a permanent mirror of the primary point, so the umbrella's `@deprecated` rule ("where applicable") does not apply and no removal version is named (maintainer decision 8). | Existing integrations, filters and exports remain compatible. |
| Q3. Infer a country for malformed or local legacy phone numbers? | Preserve the original as `legacy_unparsed`; require an explicit international replacement to normalize. | No guessed country, discarded values or invented routing destination. |
| Q4. Clear or delete a primary? | Through the contact-point API, a demotion or deletion leaves that kind without a primary and never promotes another value. Through the legacy fields, `null` removes (soft-deletes) the primary destination, exactly as clearing the field removed the value before this feature. | No message goes to an unintended address, and a legacy client that clears an address does not leave it behind as hidden PII. |
| Q5. Is person-level bounce status authoritative? | The companion permission spec exposes the primary email's bounce state as a compatibility projection. | Changing primary cannot transfer an old address's delivery failure. |
| Q6. Does a secondary-point mutation bump the parent version? | No. The parent `updated_at` advances only on an effective-primary transition: a change of the `primary_email`/`primary_phone` projection string, or a reconciliation that changes rows. `entityUpdatedAt` is optional, as every optimistic-lock token is; when sent, it is compared only for projection-changing mutations. The first-party UI always sends it on ordinary mutations. | Avoids false 409s on the parent edit form for unrelated child edits (root `AGENTS.md` optimistic-locking rule), while every change of the effective primary is visible to the parent token. |
| Q7. How do existing primaries become contact points? | Lazily. The legacy bridge reconciles inline under the parent lock. Contact-point writes require a reconciled kind and otherwise return 409 `CONTACT_POINT_RECONCILIATION_REQUIRED`. One idempotent reconcile action, which the UI calls when the user starts an action, materializes the projection. Reads report the state and never write. There is no bulk backfill and no receipt table (maintainer decision 7). | Upgrade actions are opt-in (`UPGRADE_ACTIONS_ENABLED`, module disabled by default). Example seeders, analytics fixtures and old binaries write the projection directly, so a one-time backfill can never be the correctness mechanism. Keeping reconciliation out of ordinary writes means client versions always refer to stored rows. |
| Q8. Do secondary values link inbound email or trigger duplicate warnings? | Not in this capability. Channel linking (`findPeopleByAddresses`, `inboundEmailContactLookup`) and `check-phone` keep matching primary fields only. No contact-point digest contract exists until the matching spec is approved (maintainer decision 9). | Safe secondary matching needs lookup digests with pepper-rotation coverage and a precise ambiguity contract for the existing matchers. That design is large and independent, so it has its own spec. |

## Implementation grounding — 2026-12-08

The design was re-verified against `main` `639c65c49a`. These rows supersede the 2026-10-22 text; the sections below already reflect them.

| Area | Current code evidence | Decision |
|---|---|---|
| Phone validity | The legacy `phoneSchema` (`data/validators.ts`) is trim, `max(50)` and `isValidPhoneNumber`. `validatePhoneNumber`/`extractPhoneDigits` (`@open-mercato/shared/lib/phone`) require a leading `+`, allowed characters only, one `+` and 7–15 digits. They accept a leading zero after `+` and treat empty input as valid. | The legacy field validator is unchanged. Contact-point input must also be nonempty and have a first digit 1–9 after `+`, as an E.164 country code does. Its canonical value is `'+' + extractPhoneDigits(value)`, with a 50-character input cap. A legacy value outside this rule materializes as `legacy_unparsed`. |
| Encryption map rollout | New entity maps reach deployed tenants only through a forward-only migration calling `buildEncryptionMapBackfillSql` (`Migration20261030195138_customers.ts`; `encryption-backfill-check.ts` warns otherwise). The helper is tested against PostgreSQL with pre-existing tenant maps in `shared/src/lib/encryption/__tests__/migration-backfill.pg.test.ts` (gated on `OM_ENCRYPTION_BACKFILL_PG_URL`) and as SQL in `migration-backfill.test.ts`. | The migration creates the table and appends that backfill. Its `down()` drops the table only while it is empty: with rows present it throws an error naming the row count and changes nothing, because dropping populated contact points loses every secondary value, ID and health record. The drop uses PostgreSQL's default `RESTRICT`, never `cascade`, so an object that depends on the empty table, such as a reporting view, blocks the rollback instead of being dropped with it. It leaves the maps, because the backfill is forward-only, as in `Migration20261030195138_customers.ts`. The supported rollback is application-only: the previous release runs against the expanded schema and ignores the table (decision 5). Its PostgreSQL boundary test follows `migrations/__tests__/Migration20261030195138_customers.integration.test.ts` (gated on `OM_PG_INTEGRATION=1`). |
| Encryption unavailable | `BACKWARD_COMPATIBILITY.md` §9: with encryption on and no usable key, encrypt/decrypt throw `EncryptionUnavailableError` (503) and never write plaintext or return ciphertext, unless `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` allows the write. `resolveEncryptionUnavailablePolicy` (`shared/lib/encryption/toggles.ts:24`) defaults to `reject`; under `plaintext`, `TenantDataEncryptionService` stores encrypted fields unencrypted while no key is available, and the policy covers writes only, never decryption (`tenantDataEncryptionService.ts:551`, `:617`). | Contact points add no policy of their own and follow the platform setting through the same encryption service (see Encryption). |
| Missing version | There is no 428. Optimistic locking is additive: a missing header skips the check, and conflicts return 409 `optimistic_lock_conflict` (`optimistic-lock.ts`, `optimistic-lock-command.ts`). `enforceCommandOptimisticLockWithGuards` always runs the OSS floor `enforceCommandOptimisticLock` before the enterprise guard (`optimistic-lock-command.ts:395-401`), and the floor compares the request's `x-om-ext-optimistic-lock-expected-updated-at` header when no expected value is passed (`:163-174`). `assertOptimisticLock` (`:118`) is the pure assertion: it honours the `OM_OPTIMISTIC_LOCK` per-resource switch, skips a missing or unparseable token, and has no header fallback. `CustomerEntity.updatedAt` has `onUpdate: () => new Date()` (`data/entities.ts:133`); a raw-SQL writer may not advance it. MikroORM applies `onUpdate` while computing an update change set, so a value assigned to the managed entity before flush is replaced by the hook's clock. `CustomerContactPoint.updatedAt` has no `onUpdate` hook. | Client version headers are interpreted once, by the route's guard pass (see Route guards). The route binds the target version it observed, and the command requires the locked target to still have it; commands never compare client headers, so they cannot refuse a retry the guard pass verified. `entityUpdatedAt` is checked through `assertOptimisticLock` with the parent's resource kind, so it never falls back to the child header and the operator's per-resource switch applies to both. Drift detection never relies on the parent version: it compares content (see Reconciliation). |
| Route guards | `runRouteMutationGuards` (`@open-mercato/shared/lib/crud/route-mutation-guard`) takes `req: Pick<Request, 'method' | 'headers'>` and forwards those headers to every guard in the global store plus the bridged legacy `crudMutationGuardService`; a rejection returns the guard's `errorStatus`/`errorBody` (default 422 `{ error: 'Operation blocked by guard' }`). `makeCrudRoute` passes `resourceId: null` for create and calls `runAfterSuccess(createdId)`. The universal `customers.optimistic-lock` guard (`customers/data/guards.ts`, `targetEntity: '*'`, update/delete) compares the `x-om-ext-optimistic-lock-expected-updated-at` header with the version returned by the reader registered for the guarded `resourceKind` (`customers/di.ts` registers person and company readers) and returns immediately without a `resourceId`. With `record_locks` enabled, the enterprise decorator lets a "Keep my changes" retry that still carries the loaded version pass the floor once `canKeepMineOverrideStaleVersion` (`recordLockService.ts:983`) verifies its conflict (`record_locks/lib/crudMutationGuardService.ts`, `TC-LOCK-CRM-keep-mine-floor.spec.ts`). | Each contact-point mutation runs one pass for its target with `resourceKind: 'customers.contact_point'`, and all of that pass's after-success callbacks run. The reconcile route runs one pass for `customers.contact_point_reconcile` and the parent ID. No pass runs for cascaded rows or for the parent (maintainer decision 6). A `customers.contact_point` reader lets the floor cover the target. |
| Record locks | Record locking covers every resource by default (`DEFAULT_RECORD_LOCK_SETTINGS.enabledResources: ['*']`); the conflict widget is injected into every `CrudForm` (`record_locks/widgets/injection-table.ts`, `crud-form:*`). In `validateMutation` (`recordLockService.ts:1014`), the pessimistic strategy returns 423 `record_locked` when another user holds a lock and the caller holds none. The optimistic strategy derives the caller's base from `x-om-record-lock-base-log-id` or the caller's own lock and returns 409 `record_lock_conflict` only when another user wrote the record after that base; another editor's presence alone is no conflict. The guard's `afterMutationSuccess` (`record_locks/lib/crudMutationGuardService.ts:221`) calls `releaseAfterMutation`, then emits the incoming-changes notification. `scopeRecordLockHeadersToResource` drops headers that name another kind or ID. | The target pass evaluates record locks on the target contact point with the caller's own headers, under either strategy, including a verified "Keep my changes" retry. Parent record locks do not gate contact-point writes (decision 6): another user's person/company lock does not block a write that moves the primary, and that user's next profile save gets the shared optimistic-lock 409, because the parent version advanced. |
| Command interceptors | Command `beforeExecute` interceptors may return `modifiedInput`, which the bus merges into the input after the route's checks (`command-interceptor-runner.ts:94`, `command-bus.ts:462`), or reject the command. `CommandRuntimeContext.beforeTransactionalWrite(em, input)` (`shared/lib/commands/types.ts:84`) receives the final input inside the write transaction; `workflows/api/definitions/[id]/route.ts:68` (`bindDefinitionTarget`) uses it to refuse a retargeted write. | Interceptors are trusted server code and may rewrite input, as for every command, but not the guarded target: the route binds the target identity and operation through `beforeTransactionalWrite`, and a rewrite that changes them fails with 409 `CONTACT_POINT_TARGET_MISMATCH` before anything is written (see Routes). Commands plan under the parent lock from the final input and re-validate scope, features, value, type, limit, duplicates and versions. An interceptor rejection is returned with the interceptor's status and body. |
| Transactions and the action log | Without a caller-owned transaction, a handler commits its own transaction and the bus persists the action log afterwards (`command-bus.ts:542-601`), so a failed log write cannot roll the domain change back. With `ctx.transactionalEm` and its `transactionLifetime`, the bus runs the command in that ambient transaction and writes the log there (`command-bus.ts:401`, `:1280`); post-commit work follows `onTransactionLifetimeComplete`. Handlers declaring `atomicReplay: true` run undo and redo, the replay authorization and the log transition in one transaction (`command-bus.ts:853-894`). References: `shared/lib/crud/form-sections/mutation-facade.ts:573-711` (route-owned transaction) and `create-app/template/src/modules/example/commands/todos.ts` (`atomicReplay`, `beforeTransactionalWrite`). | Contact-point and reconcile routes own the write transaction and pass it to the command, so the domain change and its action log commit or roll back together. Contact-point commands declare `atomicReplay: true`. Events, parent side effects and after-success callbacks run after the commit. Person and company commands keep their current lifecycle (see Risks). Their contact-row writes (the legacy bridge, explicit removal before delete, absent-parent restore) run in a transaction with its own transaction lifetime, or join a caller's ambient transaction only when that transaction carries its lifetime, so contact-point events follow its commit. A caller that opened a transaction without a lifetime is refused with an internal error before any write, because post-commit events could otherwise fire for a transaction that later rolls back. |
| Command authorization | Undo replay authorizes only audit-log features and organization scope (`audit_logs/lib/replayAuthorization.ts`). `requireEntityCleanupAccess` (`commands/entityChildren.ts:76`) re-checks a parent-kind feature inside commands with `rbacService.userHasAllFeaturesWithEntityManager`, allowing `ctx.systemActor` without auth, and throws `forbidden()`. | Contact-point execute, undo, redo and reconcile check the locked parent for its kind's `.view` and `.manage` features in one call, and map a denial to the uniform 404 body, so direct invocation and replay expose no parent-kind oracle. |
| Organization scope for writes | Person and company update commands require the record's organization to be in the command context's scope (`ensureOrganizationScope(ctx, record.organizationId)`, `people.ts:1184`), which checks `organizationScope.allowedIds` when a scope is resolved (`shared/lib/commands/scope.ts:95-147`). Without a resolved scope it compares `ctx.selectedOrganizationId ?? auth.orgId`, and when neither exists it only logs and allows unless `OM_ENFORCE_ORG_SCOPE_STRICT` is set. `ensureTenantScope` (`:149`) accepts a system actor's `organizationScope.tenantId`. The person detail read resolves records within `filterIds` (the selected organization and its descendants, or the allowed set) and answers an explicitly empty scope with 404 (`api/people/[id]/route.ts:478-500`, `isExplicitlyEmptyOrganizationScope`). | Routes resolve the parent within the caller's tenant and the request's `filterIds`, the set the detail page reads, so a record the page can show is a record whose contact points it can change; an explicitly empty scope is the uniform 404. Commands never take the unscoped allow branch (see Commands, steps 1 and 3): they require a trusted tenant and organization context, apply `ensureOrganizationScope` against `allowedIds` when a scope exists, and copy tenant and organization of every row from the locked parent. Replay uses the logged organization through the existing replay authorization. |
| ACL by parent kind | `makeCrudRoute` metadata cannot express people-OR-companies; customers `AGENTS.md` says "MUST use `makeCrudRoute` with `indexer`". `lib/detailReadAccess.ts` (#5504) forbids 403-vs-404 existence oracles on customers detail reads. | Hand-written routes and the absence of an indexer are proposed as two separate exceptions, scoped to these routes. **Neither is approved by this spec**: see Decisions required from maintainers. A uniform 403 precedes any lookup; every later denial is the same 404. |
| Query index and caches | Indexing children would copy encrypted PII into `entity_indexes`/search tokens with no consumer. `emitCrudSideEffects` only marks ORM changes; CRUD caches are invalidated by the command bus from the log's `resourceKind` and `context.cacheAliases` (`command-bus.ts`; `commands/tags.ts:428`). | No indexer or search entity for children. Because every ORM entity is a query-index system entity, `customers/di.ts` also registers `customers:customer_contact_point` through `registerQueryIndexExcludedEntityTypes` (`query_index/lib/excluded-entity-types.ts`): a reindex refuses the type with `excluded-entity-type` and logs the refusal, the batch and single-record writers skip it, and the status and coverage lists omit it. A transaction that advances the parent version (a projection change, or a reconciliation that changed rows) emits the parent's update side effects and sets `cacheAliases` to the parent resource. |
| Audit read shape | The audit list route returns `snapshotBefore`, `snapshotAfter`, `changes` and a filtered `context`, never `command_payload` (`audit_logs/api/audit-logs/actions/route.ts:294-316`); the export route reads `changesJson` and `snapshotBefore` only. A command's undo `payload` is persisted as `command_payload` (`command-bus.ts:1249`) and handed to undo and redo handlers (`:786`, `:835`). `audit_logs/encryption.ts` encrypts `command_payload`, the snapshots, `changes_json` and `context_json`. `customers/di.ts:115` registers `actionLogRedactionProvider`, which passes unknown customers kinds through. | Contact values, provenance, projection strings and bridge groups used for replay live only in the encrypted undo payload. The snapshots and changes that audit reads return are value-free, except the projection fields of a projection change, which a profile-form save of the same change already records (see Undo and redo). The redaction provider is unchanged. |
| Dictionary kinds | All 13 built-in route kinds on `main` are hyphenated (`api/dictionaries/context.ts`). The custom-kind route regex accepts hyphens only. The stored-kind validator `CUSTOM_DICTIONARY_KIND_PATTERN` (`/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/`, `data/validators.ts:363`) also accepts underscores. `ensureDictionaryEntry` (`commands/shared.ts`) throws 400 "Unsupported dictionary kind" unless the kind is in `DICTIONARY_KINDS` or matches that pattern. The dictionary route resolves ancestor entries only for `activity_type` (`api/dictionaries/[kind]/route.ts:103`). The kind-settings PATCH schema accepts any kind up to 100 characters (`validators.ts:843-848`, `api/dictionaries/kind-settings/route.ts:101-106`). | Route kinds `person_contact_types` and `company_contact_types` (underscore, so no custom route kind can equal them) map to stored kinds `contact_points.person_type` and `contact_points.company_type`. A `.` fails the custom pattern, so no tenant can have created dictionary entries of either kind. Both kinds are added to `BUILTIN_DICTIONARY_ROUTE_KINDS`, `KIND_MAP`, `KNOWN_DICTIONARY_KINDS` and `DICTIONARY_KINDS`, and the dictionary route resolves them with ancestors as it does `activity_type`. The kind-settings routes and `customerKindSettingsUpsertSchema` are unchanged: no setting is reserved or used as a marker, so a setting a tenant created for either name stays readable and writable and has no effect on contact points. |
| Type defaults | Open PR #11868 seeds its kinds with a hidden kind-settings marker, a per-tenant advisory lock, ancestor adoption and seeding at the top-most organization. The dictionary-entry create command (`commands/dictionaries.ts:177-230`) is not transactional, takes no lock, and updates an existing entry with the same value, returning 200 (`api/dictionaries/[kind]/route.ts:298`). `ManageTagsDialog` lists every non-built-in kind setting, hidden ones included (`ManageTagsDialog.tsx:551`). | No seeding and no marker (maintainer decision 3). A chain without entries offers the built-in defaults virtually; the first entry an administrator creates in such a chain materializes the defaults at that organization (see Types). Contact-point requests never write dictionary data. Both tag dialogs exclude the two stored kinds. |
| Backfill | Upgrade actions run one transaction per (action, tenant, organization), have no resume, return `already_completed` on rerun, and are disabled unless `UPGRADE_ACTIONS_ENABLED=true` (`upgradeActionsService.ts:54`). | No backfill action and no receipt table (Q7, maintainer decision 7). |
| Parent commands | Physical delete. `commands/entityChildren.ts` enumerates the indexed child entities (`indexedChildren`) and emits their query-index deletes; the person and company commands snapshot, remove and restore the remaining children explicitly (`commands/people.ts`, `commands/companies.ts`). Person update reads the record without a lock and has no command-level version check; the route's guard floor checks the header first (`people.ts:1168-1184`). It assigns the projection in its scalar phase (`people.ts:1217`). The company update reads the record without a lock, then assigns the projection after `applyCompanyParent` (`companies.ts:572`), which takes `lockCompanyHierarchy` only when the parent company changes (`parentChanged`, `companies.ts:919`). Company delete and create-undo take `lockCompanyHierarchy` before the row lock (`companies.ts:719`, `:1214`). Person update-undo locks via `lockPersonRow` (`people.ts:457`, without `refresh`); company update-undo takes no row lock (`companies.ts:1026`). Update redo re-executes the command; person redo already strips an unchanged `companyEntityId` from the logged input (`people.ts:1509-1512`). The bus captures `before` and `after` snapshots in separate phases around execute. The first-party profile form always sends `primaryEmail` and `primaryPhone` (`components/formConfig.tsx:2191-2192`). `inbox-actions.ts` creates people through `customers.people.create`. | Contact points join the explicit snapshot/remove/restore paths through `lib/contactPoints/parentSnapshots.ts`; they are not added to `indexedChildren`, because they have no query index. Any company transaction that takes both locks takes the hierarchy lock first. A parent update carrying a projection key locks the row with `refresh: true` before classifying keys. That needs no sign-off: the update already holds this row lock from its write until commit, and taking it at read time only extends it over the command's reads; the person path takes no other lock before it, and the company path keeps hierarchy-then-row order. The parent's version stays checked by its route's guard pass, as today; the command does not compare the header again (see Legacy bridge). Company update-undo gains a row lock. The projection delta a parent command wrote is recorded inside its locked transaction, never inferred from the bus snapshots alone (see Legacy bridge and Undo and redo). |
| Undo log identity | The undo route accepts only the latest entry per actor, `resourceKind` and `resourceId`. Address and activity logs set `parentResourceKind`/`parentResourceId` (`commands/addresses.ts:270`), which the changelog query with `includeRelated` uses (`audit_logs/api/audit-logs/actions/route.ts:78`). | Child logs use `resourceKind: 'customers.contact_point'` and the child ID; reconcile logs use `customers.contact_point_reconcile` and the parent ID, so they never shadow an undoable entry. Both set `parentResourceKind` (`customers.person` or `customers.company`) and `parentResourceId`, so the person and company changelogs list them. |
| Legacy write normalization | People lowercase `primaryEmail` (`people.ts` `normalizeEmail`); companies store it trimmed as submitted; phones are trimmed and validated by `phoneSchema`. | Legacy writes keep exactly these projection spellings. |
| CRUD delete | `makeCrudRoute` reads the delete ID from the query string (`url.searchParams.get('id')`, `shared/lib/crud/factory.ts`); `deleteCrud` (`ui/src/backend/utils/crud.ts:127`) sends it there. | `DELETE` takes `?id=` and an optional `?entityUpdatedAt=`, with no body. |
| Foreign key | Sibling children (`customer_addresses_entity_id_foreign`) use `on update cascade` with no delete rule; older binaries know about addresses. | The new FK uses `on update cascade on delete cascade`. A binary from before this release does not know the table, so its parent delete still succeeds (maintainer decisions 4 and 5). New binaries remove and snapshot children explicitly before deleting the parent, so the cascade never removes rows they manage. |
| Matching consumers | `lib/findPeopleByAddresses.ts` (`findPeopleByAddresses`, `createInboundEmailContactLookup`) and `api/people/check-phone/route.ts` match the primary fields through `primary_email_hash` and `primary_phone_digits_hash`. | Unchanged by this capability (Q8). |
| Data Exit | `data_exit/__tests__/secrets-and-scope-guard.test.ts` requires every hash-like column in `DENIED_COLUMNS` (`data_exit/lib/secretsDenylist.ts`). | The new table has no hash-like column, so the denylist is unchanged. |
| Locales | `customers/i18n` ships `en`, `de`, `es`, `pl`, `ko`. | Every new key goes into all five files. |
| RLS inventory | `packages/shared/src/lib/db/tableInventory.generated.ts` is produced by `scripts/generate-rls-table-inventory.mjs`. `customer_entities` is `enforced` (the reviewed CRUD canary); every customers child table, including `customer_addresses`, is `deferred`. | Regenerate after building. The new child table is `deferred` like `customer_addresses` and follows the RLS program's per-module enrollment. Never hand-edit. |
| Lock coverage registries | `core/src/__tests__/optimistic-lock-editable-entities.test.ts` lists user-editable customers entities (`CustomerAddress` at :49, route map at :172). `core/src/__tests__/record-locks-coverage.test.ts` records an `enabled`/`exempt` decision per entity (`customers:CustomerAddress` at :71). | Register `CustomerContactPoint` in both: editable via the hand-written contact-point route, and `enabled` with resource kind `customers.contact_point`, because the route runs every registered mutation guard for the target row and the dialog sends the child version. `core/src/__tests__/optimistic-lock-command-coverage.test.ts` fails on any direct `enforceCommandOptimisticLock(` call outside its allowlist; no new file calls it, because commands compare bound versions instead of client headers. |

## Decisions required from maintainers

This spec does not grant these exceptions. The implementation PR must state them in its description and request sign-off; if any is rejected, the affected section is revised before merge.

1. **Route and index exceptions.** These are separate decisions:
   - **1a. Hand-written routes instead of `makeCrudRoute`.** The required feature depends on the parent kind, and the envelope returns parent state. If rejected, the fallback is a pair of per-kind routes (`people/contact-points`, `companies/contact-points`) built on `makeCrudRoute`.
   - **1b. No query indexer for contact points**, whichever route shape is chosen, because an index would copy encrypted PII with no consumer. If rejected, the indexer is restricted to an allowlist with no value fields: `id`, `entity_id`, `kind`, `type`, `is_primary`, `delivery_status`, `created_at`, `updated_at`. That fallback adds up to 101 `entity_indexes` rows per kind and parent; contact points then join `indexedChildren` so parent deletes emit their index deletes, the FK cascade from older binaries leaves orphaned index rows until the next reindex, tombstone purges and undo/redo emit index upserts and deletes, existing data needs a reindex of `customers:customer_contact_point`, and the index rows follow the RLS program's enrollment for `entity_indexes`.
   - **1c. No custom fields on contact points.** Customers `AGENTS.md` asks reference entities to wire custom fields and include them in undo snapshots. Contact points are a value child with no tenant-defined attributes in issue #7700, so the entity declares no custom-field entity ID, the dialog's `CrudForm` loads no custom-field definitions, and snapshots carry none. If rejected, writes go through the shared custom-field helpers, responses add the normalized `customFields` object, and snapshots and undo payloads carry them.
2. **Dotted stored dictionary kinds** (`contact_points.person_type`, `contact_points.company_type`) instead of the underscore convention of PR #11868, so dictionary entries cannot collide with tenant-created kinds.
3. **Virtual type defaults instead of the #11868 seeding design.** Setup, upgrade actions and contact-point requests never write the two contact-type dictionaries. A chain without entries offers the built-in defaults virtually. The first entry an administrator creates in such a chain materializes the defaults at that organization, under a per-tenant lock that only the dictionary-entry commands take, for these two kinds. There is no kind-settings marker and no umbrella `customers_dictionary_kind` lock.
4. **`on delete cascade`** on the new FK, unlike sibling child tables, to keep older binaries' parent deletes working.
5. **Mixed-version rollout loss.** During a rolling deployment, or after a rollback to the previous release, older instances do not know the table:
   - an older instance's parent delete removes the contact rows through the cascade without logging them, so no later undo, by any instance, can recover secondary points, original IDs or delivery health;
   - an older instance's delete-undo restores the parent and its projection but not its contact points, even when a new instance performed the delete; the logged snapshot keeps the rows.

   In both cases the next reconciliation recreates the primary from the restored projection with `unknown` health. The loss is bounded to parents deleted or restored by an older instance during that window. The supported rollback is application-only and keeps the table; running the database `down()` by hand is refused while contact points exist (see Encryption map rollout). The alternative is a compatibility release that understands child snapshots and fences parent deletes before this one ships. This spec proposes accepting the documented loss.
6. **Cascade authorization.** Mutation guards run once per request, for the resource it addresses: the target contact point on the contact-point routes, the parent on the person and company routes, the record on the reconcile route. Rows and fields an operation changes besides that resource are cascades: a demoted former primary, the projection a contact-point write moves, the child rows a legacy write changes, and the rows reconciliation changes. Cascades are authorized by that one pass and by the command-level parent-kind authorization, and are protected by the parent row lock, planning under it and the target and parent versions. Consequences:
   - a guard registered for `customers.contact_point`, including another user's record lock on that row, is not consulted when a promotion demotes it, when a legacy parent write overwrites, demotes or removes it, or when reconciliation overwrites, demotes or soft-deletes it, and that row's after-success callbacks do not run;
   - parent guards, including another user's person/company record lock, are not consulted when a contact-point write moves the primary or a reconciliation advances the parent version;
   - a holder of a parent record lock gets no incoming-changes notification or merge view for contact-point or reconcile writes; their next profile save gets the shared `optimistic_lock_conflict`, not `record_lock_conflict`;
   - direct command calls and undo/redo run no route guards, as for every command.

   If rejected, the fallback runs, in addition to the target pass: one pass per cascaded row (the demoted former primary, each row a legacy write or reconciliation changes) with that row's resource kind and ID and a request carrying no client version or record-lock headers; and one parent pass, carrying the parent token and no child headers, for every write that moves the projection or advances the parent version, the reconcile route included. Every pass's after-success callbacks run.
7. **No backfill.** Lazy reconciliation with an explicit reconcile action, without a backfill upgrade action or receipt table (Q7), instead of the umbrella's "dry-run/backfill → reconcile" sequence.
8. **Non-deprecated primary fields.** `primary_email`/`primary_phone` stay a permanent compatibility projection with no `@deprecated` tag or removal version (Q2), instead of the umbrella's deprecation rule.
9. **Matching split.** Secondary-address matching and its digest contract move to [CRM contact-point matching](2026-12-08-crm-contact-point-matching.md); until it ships, every consumer matches primary fields only (Q8).
10. **Live limit.** A kind holds at most 50 live non-primary points (see Limit). Duplicate checks, undo fences and parent-delete snapshots decrypt a kind's full live set under the parent lock, so the limit bounds that work and the lock's duration. API writes past it return 422, replay steps 409; the legacy bridge and reconciliation never refuse for it. If rejected, the alternative is no limit, with duplicate checks paged through the set and lock time growing with the number of points.
11. **Permanent tombstone purge.** A kind keeps at most 50 soft-deleted rows; older ones are hard-deleted (see Tombstone retention), which bounds parent-delete payloads and whole-parent fences. Undo of a deletion whose row was purged returns 409, and the purged row's history remains only in its action logs. If rejected, the alternative keeps every soft-deleted row, so parent deletes, their payloads and whole-parent fences grow with the record's history.

## 📝 Overview

`customers/data/entities.ts` stores one primary email and phone on `CustomerEntity`; `encryption.ts` protects both. The person and company commands are the bridge call sites. Existing email privacy and conversation-sharing permissions remain intact.

Non-goals:
- matching or linking by secondary values (Q8; separate spec);
- address verification and number ownership verification;
- automated merging;
- phone-number geolocation and external enrichment;
- custom fields on contact points (decision 1c) and a contact-point search entity;
- searching or filtering parent lists by secondary values;
- removal of any existing column.

Postal addresses keep their entity. The guarded delivery-status action belongs to the [contact permissions capability](2026-10-22-crm-contact-permissions-and-consent-history.md).

## 📝 Problem Statement

Overwriting a personal email with a work email loses useful identity history; making a new CRM person creates duplicate relationship histories. Multiple values also need clear primary and delivery semantics. [HubSpot documents](https://knowledge.hubspot.com/records/add-multiple-email-addresses-to-a-contact) multiple emails with primary-only behavior in several tools and per-address bounce/unsubscribe state; [EspoCRM](https://docs.espocrm.com/administration/fields/) separates primary, invalid and opted-out flags. Those are useful patterns, not grounds to copy their implementation.

Two dated user reports describe [fragmented history while managing multiple addresses](https://community.hubspot.com/t/managing-one-contact-with-multiple-email-addresses/135691) and [automation selecting the wrong primary address](https://community.hubspot.com/t/email-automation-sending-to-the-wrong-email/135493). They are qualitative evidence from individual users. The resulting design requirement is explicit destination selection with stable contact-point identity; it is not a claim about how common those failures are.

## 📝 Proposed Solution

Represent email and phone values in `customer_contact_points`. Show them in a **Contact points** tab on the existing person and company detail pages. A row can be added, edited, made primary or deleted; each action reports which primary projection changed. Creating a point does not choose a primary unless `isPrimary: true` was submitted.

A duplicate canonical value within one record and kind is rejected. A value shared by separate records is allowed (shared switchboards and role inboxes are legitimate), so values are never globally unique. Classification uses two built-in customer dictionaries, managed in the existing dictionary settings:
- person defaults: `work`, `mobile`, `private`;
- company defaults: `general`, `billing`, `switchboard`.

A type token must resolve in the dictionary matching the parent kind. Validation reads the parent organization's whole dictionary chain once and resolves tokens against it with the same nearest-organization deduplication as type options, falling back to the built-in defaults only when the chain has no entries. A row's stored token stays readable and accepted after it is removed from the dictionary.

## 📝 Architecture

All domain code stays in `packages/core/src/modules/customers/` unless noted:

| Concern | Location |
|---|---|
| Entity | `data/entities.ts` (`CustomerContactPoint`) |
| Validators | `data/validators.ts` |
| Constants (client-safe: kinds, route and stored dictionary kinds, reserved kinds, limits, defaults) | `lib/contactPoints/constants.ts` |
| Canonicalization and identity, including projection identity | `lib/contactPoints/canonical.ts` |
| Types (`ContactPointPlan`, response items, `ChangedPoint`, `PrimaryEntry`) | `lib/contactPoints/types.ts` |
| Planning (`planContactPointMutation`, `planReconciliation`) | `lib/contactPoints/plan.ts` |
| Parent row lock with `refresh: true` and company lock ordering | `lib/contactPoints/lock.ts` |
| Parent-kind access, organization scope and the uniform 404 | `lib/contactPoints/access.ts` |
| The single guard pass and modified-payload re-parsing | `lib/contactPoints/routeGuards.ts` |
| Route-owned transaction, target and version binding, post-commit callbacks | `lib/contactPoints/routeExecution.ts` |
| Reconciliation (`ensureContactProjectionMaterialized`, `isKindReconciled`) | `lib/contactPoints/reconcile.ts` |
| Projection writes, spelling and the parent version touch | `lib/contactPoints/projection.ts` |
| Monotonic row and parent versions (`nextVersion`, `advanceParentVersion`) | `lib/contactPoints/versions.ts` |
| Tombstone retention | `lib/contactPoints/retention.ts` |
| Legacy bridge for person/company create/update and their replay | `lib/contactPoints/bridge.ts` |
| Parent snapshots, explicit removal and absent-parent restore | `lib/contactPoints/parentSnapshots.ts` |
| Serialization, value-free log snapshots, undo payloads and errors | `lib/contactPoints/serialize.ts`, `lib/contactPoints/snapshots.ts`, `lib/contactPoints/errors.ts` |
| Type options, virtual defaults, type validation and labels | `lib/contactPoints/typeOptions.ts` |
| Event emission for every write path | `lib/contactPoints/events.ts` |
| Commands | `commands/contactPoints.ts` (`customers.contact_points.create|update|delete|reconcile`), registered in `commands/index.ts`; shared parent side-effect configs in `commands/customerEntitySideEffects.ts` |
| Parent command integration | `commands/people.ts`, `commands/companies.ts` |
| Events | `events.ts`: `customers.contact_point.created|updated|deleted` (entity `contact_point`, category `crud`) through `createModuleEvents`; run `yarn generate` |
| API | `api/contact-points/route.ts`, `api/contact-points/reconcile/route.ts`, `api/contact-points/type-options/route.ts`, each exporting `openApi` |
| Optimistic-lock reader | `di.ts` registers the `customers.contact_point` reader |
| Dictionaries | `api/dictionaries/context.ts`, `api/dictionaries/[kind]/route.ts` (ancestor resolution for the two kinds), `data/validators.ts`, `lib/dictionaries.ts`, `lib/dictionaryDefaults.ts`, `commands/shared.ts`, `commands/dictionaries.ts` (lock and default materialization for contact-type kinds), `components/DictionarySettings.tsx`, `components/detail/EntityTagsDialog.tsx`, `components/detail/ManageTagsDialog.tsx` |
| UI | `components/detail/ContactPointsSection.tsx`, `components/detail/ContactPointDialog.tsx`, `components/detail/PersonDetailTabs.tsx`, `components/detail/CompanyDetailTabs.tsx`, `backend/customers/people-v2/[id]/page.tsx`, `backend/customers/companies-v2/[id]/page.tsx` |
| Cross-package | regenerated `packages/shared/src/lib/db/tableInventory.generated.ts`; `packages/core/src/__tests__/{optimistic-lock-editable-entities,record-locks-coverage}.test.ts` |

**Planning.** One pure function, `planContactPointMutation(state, input)`, runs inside the command on the locked state and the final input. Its result decides the affected rows, the projection delta, the log and the events; the route does not plan. It returns a `ContactPointPlan`:

```ts
type ContactPointPlan = {
  op: 'create' | 'update' | 'delete'
  entityId: string
  kind: 'email' | 'phone'
  targetId: string | null
  affected: Array<{ id: string; action: 'update' | 'delete' }>
  projection: { kind: 'email' | 'phone'; before: string | null; after: string | null } | null
}
```

`targetId` is null only for create. `affected` lists every existing row other than the target that the operation changes. Today that is only the current primary demoted by a promotion. The projection changes only when:
- a row becomes primary (create or update with `isPrimary: true` on a non-primary): `after` is the new primary's projection spelling;
- the current primary is demoted (`isPrimary: false`): `after` is `null`;
- the current primary is deleted: `after` is `null`;
- the current primary's `value` is edited and its projection spelling differs from the current projection string.

No other operation touches the projection. An untouched parent string — for example a formatted legacy phone `+48 600 100 200` whose row stores `+48600100200` — is never rewritten. Omitted `isPrimary` keeps a row's selection, and `false` on a non-primary is a no-op.

`planReconciliation(state, kinds)` returns `{ op: 'reconcile', entityId, actions: Array<{ kind, id: string | null, action: 'create' | 'update' | 'delete' }> }` from the rules in Reconciliation.

**Routes.** Handlers follow `api/labels/assign/route.ts` for auth from the dispatcher context, one request container and `resolveOrganizationScopeForRequest`, and run the access sequence in API Contracts. For `POST`/`PUT`/`DELETE`:

1. **Observe.** The access sequence resolves the parent and, for `PUT`/`DELETE`, the target row. The route keeps the target's `updatedAt` as observed there, before the guard pass.
2. **Guard pass.** Call `runRouteMutationGuards` once with the original request:
   - `resourceKind: 'customers.contact_point'`;
   - `operation` `create`/`update`/`delete`;
   - `resourceId` the target ID, or `null` for create;
   - `mutationPayload` the parsed input; for `DELETE`, `{ id, entityUpdatedAt? }` from the query.

   The request's own headers describe the target: its child version header and record-lock headers apply to that row only. This pass is the only place client version and record-lock headers are interpreted, so a "Keep my changes" retry that `record_locks` verifies is accepted here and nowhere refused later. A `modifiedPayload` is re-parsed with the same strict schema and the target identity is pinned: `id` for `PUT`/`DELETE`, `entityId` and `kind` for `POST`.
3. **Guard result.** A rejection returns that guard's response unchanged: its own status and body, by default 422 `{ error }`.
4. **Dispatch in a route-owned transaction.** Open `withAtomicFlush(em, [...], { transaction: true })` and run `commandBus.execute` inside it with the (possibly rewritten) input and a context built from the request (`request: req`, the request's organization scope) plus `transactionalEm`, its `transactionLifetime` and a `beforeTransactionalWrite` binding. The command calls the binding under the parent lock with its final input, after loading the target. The binding refuses:
   - a final input whose target identity (`id`, or `entityId` and `kind`) or operation differs from the guarded one: 409 `{ error, code: 'CONTACT_POINT_TARGET_MISMATCH' }`;
   - for `PUT`/`DELETE`, a soft-deleted target or one whose `updatedAt` differs from the observed version: the shared optimistic-lock 409 body with the current version. A target that no longer exists, because retention purged its tombstone, has no current version to report and gets the uniform 404.

   Nothing is written before the binding passes. The bus persists the action log in the same transaction, so the write and its undo record commit together.
5. **After success.** After the commit, call `runAfterSuccess` for the pass, with the created ID on create. Every callback of the pass runs. A rolled-back transaction runs none.
6. **Response.** Set `x-om-operation` whenever the command's log entry carries an undo token, in the shape sibling CRUD routes use: on every create and delete, and on every update that changes the row. An update whose submitted fields all equal the locked row — the same value, normalized value and normalization state, the same type and selection, and no projection change — is a no-op: it advances neither version, emits no event and writes no action log, so it returns 200 with the current item and envelope, an empty `changedPoints` and `projectionChanged`, and no `x-om-operation`. A case-only respelling is a change.

The reconcile route runs the access sequence and one guard pass with `resourceKind: 'customers.contact_point_reconcile'`, `resourceId` the parent ID, `operation: 'update'` and payload `{ entityId, kinds }`. `kinds` is a strict array of one or two distinct values `email` and `phone`, defaulting to both; a direct command call with an empty list reconciles nothing. Reconciliation writes no destination that is not already the parent's stored projection, and its row transitions are decided under the lock, so this pass authorizes reconciling that record, not individual transitions. A `modifiedPayload` is re-parsed with `entityId` pinned. Dispatch uses the same route-owned transaction, and its binding refuses a final input whose `entityId` differs or whose `kinds` is empty or not a subset of the guarded `kinds` (the kinds of the payload the guard pass approved, re-parsed after any `modifiedPayload`) with 409 `CONTACT_POINT_TARGET_MISMATCH`, so a guard or interceptor can only narrow `kinds`. After success the pass's callbacks run with the parent ID. The response carries no `x-om-operation`, because the command is not undoable; its audit entry is the record.

Request cost:
- GET: one read-only transaction holding two scoped parent reads (an identity read before the feature check, then a projection read refreshed in the identity's organization), one feature check, one reconciliation read per kind, one count query, one page query and one type-label lookup.
- Mutations: one guard pass and one command, in one write transaction.
- Route feature checks (the gate and the parent-kind check) go through the cached `rbacService.userHasAllFeatures`, as the dispatcher's own check does; only the command's authorization under the parent lock reads grants uncached through the transaction's manager. The command bus loads the caller's features once more for command interceptors inside that transaction.

**Commands.** Commands never trust the request for scope or authority. Through a route, execute runs in the route's transaction (above); a direct call without one runs in its own `withAtomicFlush(..., { transaction: true })` and the bus persists its log after it commits, as for every command. Undo and redo declare `atomicReplay: true`, so the replay authorization, the domain change and the log transition commit together. Each execute, undo and redo:

1. **Resolve.** Establish the trusted scope before any read. The tenant is `ctx.auth.tenantId`; for a system actor without auth it is `ctx.organizationScope.tenantId` (the `ensureTenantScope` rule). A context with no tenant is the uniform 404. The child lookup and the parent lock query both filter by that tenant, and the child must belong to the parent it names. A child whose tenant, organization or parent differs is not found.
2. **Lock.** Take the parent row lock: `PESSIMISTIC_WRITE` with `refresh: true`, so no stale identity-map value survives. The lock reads only the parent's identity and access columns; its encrypted projections are read after step 3 authorizes, so a denied caller sees the uniform 404 even when its key is unavailable. Every decision below reads after this lock. Contact-point commands take only this lock. A company path that also takes `lockCompanyHierarchy` takes it first.
3. **Authorize.** Organization: with a resolved `ctx.organizationScope`, an explicitly empty scope is denied and otherwise `ensureOrganizationScope(ctx, parent.organizationId)` applies, the rule the parent's own update applies. Without a resolved scope, `ctx.selectedOrganizationId ?? ctx.auth.orgId` must equal the parent's organization; a context with neither is denied even when `OM_ENFORCE_ORG_SCOPE_STRICT` is off, and a super admin passes as in `ensureOrganizationScope`. Features: the parent kind's `.view` and `.manage` features in the parent's organization through `rbacService.userHasAllFeaturesWithEntityManager`, with the `requireEntityCleanupAccess` system-actor rule; a system actor is exempt from features but not from the tenant and organization rules. Every denial becomes the uniform 404.
4. **Reconciled check.** Require the kind to be reconciled (see Reconciliation), or return 409 `CONTACT_POINT_RECONCILIATION_REQUIRED` without changes. The reconcile command skips this step.
5. **Load and bind the target.** Load the target under the lock and call `ctx.beforeTransactionalWrite?.(em, finalInput)`, the route binding above. A missing or soft-deleted target is the uniform 404 for a direct call; through a route the binding has already answered, with 409 for a soft-deleted or changed target and the uniform 404 for a purged one. Commands compare no client version header themselves; a direct call without a binding writes without a child version check, as any caller that sends no token.
6. **Plan.** Compute `planContactPointMutation` from the locked state and the final input.
7. **Validate.** Check the value and type (see Types), the limit against the resulting live set (see Limit) and duplicates against the kind's full live set.
8. **Parent version.** When the plan has a projection delta and the input carries `entityUpdatedAt` (the route copies it from the body, or from the query for `DELETE`), assert it against the locked parent's `updatedAt` with `assertOptimisticLock` and the parent's resource kind (409 on mismatch). The assertion has no header fallback, so the child header is never compared with the parent.
9. **Write.** Demote and flush the old primary before promoting a new one, write the target, assign the projection from the plan, advance versions (see Versions in Data Model), and apply tombstone retention.
10. **Result.** Return the changed rows and `projectionChanged`, the kinds whose projection string this command changed.

A partial unique index enforces one live primary per `(tenant_id, organization_id, entity_id, kind)`. Because every writer holds the parent lock, a unique violation indicates a bug. It is mapped by constraint name and never retried: `customer_contact_points_primary_uniq` returns 500 `{ error, code: 'CONTACT_POINT_PRIMARY_INVARIANT' }`, rolls back and reports `customers.contact_point_primary_invariant` through telemetry. The shared optimistic-lock 409 stays reserved for version mismatches.

**Side effects.** After the owning transaction commits (`onTransactionLifetimeComplete` for route-owned and atomic replay transactions), every write path emits the contact-point events through `lib/contactPoints/events.ts`. The paths are the contact-point commands, reconciliation (command and inline), the legacy bridge, explicit removal before a parent delete, every undo and redo, and the absent-parent restore. Events describe transitions of the live set:
- a row that enters it emits `created`: a new live row, or a soft-deleted row revived by undo or redo;
- a live row that changes and stays live emits `updated`: an edit, promotion, demotion or overwrite;
- a live row that leaves it emits `deleted`: a soft delete, or a hard delete of a live row;
- a row that is soft-deleted before and after emits nothing: restoring or re-inserting a tombstone (delete-undo, create-redo), removing tombstones before a parent delete, and purging.

The payload is `{ id, entityId, kind, tenantId, organizationId, updatedAt }`, never values. Bulk imports follow the existing `ctx.bulkImport` suppression, as parent events do. A rolled-back transaction emits nothing.

When the parent version advanced on execute, undo or redo (the projection changed, or a reconciliation changed rows), the command also:
- emits the parent's update side effects exactly as its update command does: `emitCrudSideEffects` with the person or company indexer and events, plus the `customer_entity` query-index upsert;
- records `context.cacheAliases: ['customers.person']` or `['customers.company']` on the log, so the command bus invalidates the parent's CRUD caches.

The indexer and event configs move from `people.ts`/`companies.ts` into `commands/customerEntitySideEffects.ts`. A failed post-commit effect never rolls back committed state; it is logged and reported through `getTelemetryRuntime()?.reportError(error, { module: 'customers', code: 'customers.contact_point_side_effect_failed' })`. Core contact points do not depend on the permission service.

## 📝 Data Model

`CustomerContactPoint` (`customer_contact_points`) uses a UUID primary key, a same-module `ManyToOne` to `CustomerEntity` (`entity_id`, FK `on update cascade on delete cascade`) and standard MikroORM decorators. Timestamps are UTC.

| Column | Type / constraint |
|---|---|
| `id`, `tenant_id`, `organization_id`, `entity_id` | UUID; required; tenant and organization copied from the locked parent, which is a person or company |
| `kind` | `email` or `phone`; immutable after create |
| `type` | Nullable dictionary token, maximum 150 characters |
| `value` | Required encrypted text (see spelling rules); input cap 320 characters for email, 50 for phone, enforced by the command as a 422; request schemas reject a raw value over 1,024 characters before canonicalization |
| `normalized_value` | Encrypted canonical text; null only for `legacy_unparsed` rows |
| `normalization_state` | `valid` or `legacy_unparsed`; clients cannot set it |
| `is_primary` | Boolean, default false |
| `delivery_status` | `unknown`, `deliverable`, `bounced`, `invalid`; default `unknown`; a phone is never `bounced`; not writable through this capability's API |
| `delivery_status_at`, `delivery_source` | Nullable timestamp and encrypted provenance text (maximum 200 characters) |
| `created_at`, `updated_at`, `deleted_at` | Required create/version times; nullable soft-delete time |

Indexes:
- `customer_contact_points_entity_idx` on `(tenant_id, organization_id, entity_id, kind)`, partial on `deleted_at is null`;
- unique `customer_contact_points_primary_uniq` on `(tenant_id, organization_id, entity_id, kind)` where `deleted_at is null and is_primary`;
- `customer_contact_points_entity_all_idx` on `(entity_id, kind, deleted_at)`, not partial, for whole-parent snapshots, tombstone retention and the FK cascade.

There is no database uniqueness on values, because the canonical value is encrypted. Same-record duplicates are rejected by comparing decrypted identities of the locked parent's full live sibling set, which every writer does under the parent lock.

**Limit** (maintainer decision 10). A kind holds at most 50 live non-primary points. The check runs on the resulting live set: an operation is refused when the live non-primary count after it exceeds 50 and is higher than before it.
- API create of a non-primary point, or of a primary while another primary exists (the old primary becomes non-primary) → 422 `{ error, code: 'CONTACT_POINT_LIMIT' }`;
- API demotion of the current primary → the same 422;
- promoting an existing non-primary point swaps two rows and keeps the count, so it is allowed at the limit;
- a child undo or redo step → 409, as for every undo/redo invariant.

The legacy bridge and reconciliation never create a non-primary row and never refuse for the limit. Their operations keep the non-primary count unchanged: create or overwrite the primary, promote a match while demoting the old primary, or soft-delete the primary. Edits, promotions and deletes are always allowed. Through this release's writers a kind therefore never exceeds 51 live rows. Exact restorations of a whole parent — delete-undo and create-redo — restore the logged rows as they were.

**Tombstone retention** (maintainer decision 11). A kind keeps at most 50 soft-deleted rows. Every write that soft-deletes a row — contact-point delete, legacy `null`, reconciliation, undo and redo — then hard-deletes that kind's oldest soft-deleted rows beyond 50 (by `deleted_at`, then `id`) in the same transaction. An undo or redo that needs a purged row fails its fence with 409. When the purge removes a row the same write soft-deleted — a contact-point delete or its redo, a reconciliation, or a legacy write that clears a primary — that row's `customers.contact_point.deleted` event still carries its tombstone `updatedAt`, the write's log and `changedPoints` omit its after state, and an undo of that write returns 409. A parent therefore holds at most 101 rows per kind, which bounds parent-delete payloads, whole-parent fences, full-set reads and the cascade. The permission capability references contact points by scalar ID and keeps its own encrypted destination snapshot, so a purge removes none of its evidence.

**Canonicalization and spelling.**

| Kind | `value` | `normalized_value` (identity) |
|---|---|---|
| Email | Input trimmed of surrounding Unicode whitespace, case kept; must pass the existing email schema (≤320) | `value` lowercased; plus tags and provider dots kept |
| Phone, valid | Canonical `'+' + extractPhoneDigits(input)`. The input (≤50) must pass `validatePhoneNumber`, be nonempty and have a first digit 1–9. | Same as `value` |
| Phone or email, `legacy_unparsed` | Trimmed legacy value, byte-for-byte otherwise | null |

Identity is `normalized_value` for valid rows and the trimmed `value` for `legacy_unparsed` rows. The identity of a projection string `P` follows the same rules: the canonical identity of `P` for its kind when `P` canonicalizes, otherwise trimmed `P`. Only reconciliation and the legacy bridge may create `legacy_unparsed` rows. The contact-point API rejects unparseable input. National-number inference and extensions are out of scope.

**Projection spelling.** When a contact-point command (or undo/redo) sets the projection, it writes:
- a person email's `normalized_value` (today's `normalizeEmail` result), or its trimmed `value` when the row is `legacy_unparsed`;
- a company email's `value`;
- a phone's `value`.

Legacy writes keep their own spelling (people lowercase emails; companies as submitted; phones trimmed as submitted). The projection therefore holds whatever spelling its last writer produced. A row and its projection may differ in spelling but never in identity; equivalent spellings are not drift and are never rewritten.

**Encryption.** Add a `customers:customer_contact_point` map for `value`, `normalized_value` and `delivery_source` without `hashField`, plus the forward-only `buildEncryptionMapBackfillSql` migration. Reads use `findWithDecryption`/`findOneWithDecryption` with `{ tenantId, organizationId }`; no SQL compares ciphertext columns with plaintext.
- **Unavailable key.** Contact points follow `OM_ENCRYPTION_UNAVAILABLE_POLICY` through the tenant encryption service, like every encrypted field. Under the default `reject`, `EncryptionUnavailableError` propagates unchanged as the platform's 503 from every path (reads, contact-point writes, reconciliation, the legacy bridge, undo and redo, and the action-log write), and the transaction commits nothing. Under `plaintext`, a write that only encrypts stores new values, provenance and the action log unencrypted, as the platform does for every encrypted field, and identity and duplicate checks still use the canonical value. The policy never covers decryption, so any path that must decrypt an already encrypted row still fails with 503 and commits nothing. A plaintext-stored value is readable, not unreadable.
- **Unreadable row.** A value that still has the encrypted-payload shape after a decrypted read, or whose decryption fails for another reason, is corrupt stored data. Each path fails closed with 500 `{ error, code: 'CONTACT_POINT_UNREADABLE' }`, commits nothing and reports `customers.contact_point_unreadable` through telemetry, when an unreadable column is one it needs:
  - GET needs `value` and `normalized_value` of the rows it returns and of each kind's primary, which `primaries` and the reconciliation check read; an unreadable row on another page or of another kind does not fail it;
  - a write needs the full live set of each affected kind, because it validates the resulting set;
  - whole-parent operations (parent delete, delete-redo, create-undo) and undo payloads need every column of every row they copy, `delivery_source` included.
- `CONTACT_POINT_DUPLICATE` is returned only for a verified identity collision.

No raw-value logs, unencrypted caches, embeddings or digests are created.

**Projection writes.** A command that changes the projection assigns `primaryEmail`/`primaryPhone` on the locked, managed `CustomerEntity` inside the same flush. `primary_email_hash` is re-derived by the encryption subscriber (when the tenant map declares it) and `primary_phone_digits_hash` by the entity hooks, exactly as for a person/company update. Both for a projection change and for a reconciliation that changes rows, the command first flushes the projection assignment, then writes the parent's `updated_at` by the rule below with a native update (`advanceParentVersion` in `lib/contactPoints/versions.ts`) and reloads it. The native update bypasses the ORM `onUpdate` hook, which would otherwise replace an assigned value with its own clock reading on flush, so the persisted token is exactly the computed one.

**Versions.** Every contact-point row a write changes, and every parent version it advances, gets `updated_at` = the later of the current time and the locked previous value plus 1 ms, truncated to milliseconds, the precision of the HTTP version token. Two changes within one millisecond therefore still produce distinct, increasing tokens, and a client holding the earlier one conflicts. This applies to contact-point rows on every path, and to the parent version that contact-point commands, the reconcile command, inline reconciliation by a dependent capability, and contact-point undo and redo advance. Inline reconciliation inside a person or company command, and those commands themselves, leave the parent version to the parent command's own behaviour. Exact restorations (absent-parent restore) keep the logged timestamps. Contact-point rows carry no `onUpdate` hook, so their assigned `updated_at` is the value flushed; the parent token is written natively as described in Projection writes.

## 📝 API Contracts

**Access sequence** (all routes; no body or query accepts `tenantId` or `organizationId`; feature checks are wildcard-aware through the RBAC service):

1. Unauthenticated → 401.
2. Before any lookup, the caller must hold the features for at least one parent kind, evaluated in the organization the platform resolves for feature checks (`resolveFeatureCheckContext`, the API dispatcher's rule), otherwise a uniform 403. A caller whose organization grant is explicitly empty holds no feature in any organization, so it gets this 403, as the person detail route does:
   - reads need `customers.people.view` or `customers.companies.view`;
   - mutations and reconcile need, for one kind, both its `.view` and its `.manage`.
3. Resolve the parent by `entityId` (GET, POST, reconcile, type options), or through the child by `id` (live or soft-deleted; PUT, DELETE), within the caller's tenant and the request's `filterIds`, the set the person and company detail reads use (`null` for an unrestricted principal means the whole tenant). All of the following return the same 404 body (the `denyCustomerDetailReadAsNotFound` pattern), with or without a version header:
   - a missing child or parent;
   - a deleted parent;
   - a parent that is not a person or company;
   - an explicitly empty organization scope (`isExplicitlyEmptyOrganizationScope`), as on the detail routes;
   - a parent outside the organization scope, including one the grant allows but the current selection excludes;
   - a parent whose kind's required features (view for reads; view and manage for mutations) the caller lacks in the parent's organization.
4. Only then, for a soft-deleted child: `enforceRecordGoneIsConflict` returns 409 when the child version header holds a parseable version and optimistic locking is enabled for `customers.contact_point`. The body reports the client's version as `expectedUpdatedAt` and the tombstone's own `updated_at`, the deletion version, as `currentUpdatedAt`. In the helper's skip cases — no header, an unparseable token, the not-yet-saved sentinel, or locking disabled for the resource — the route returns 404.

| Route | Input | Success |
|---|---|---|
| `GET /api/customers/contact-points` | Query: `entityId` required; optional `id`, `kind` (filters combined with `entityId`); `page=1`, `pageSize=20` (max 100) | `{ items, total, page, pageSize, totalPages, entityUpdatedAt, primaries, reconciliation }` |
| `POST /api/customers/contact-points` | Body: `{ entityId, kind, type?, value, isPrimary?, entityUpdatedAt? }` | 201 `{ item, entityUpdatedAt, projectionChanged, changedPoints }` |
| `PUT /api/customers/contact-points` | Body: `{ id, type?, value?, isPrimary?, entityUpdatedAt? }` | 200 `{ item, entityUpdatedAt, projectionChanged, changedPoints }` |
| `DELETE /api/customers/contact-points` | Query: `id` required, optional `entityUpdatedAt`; no body | 200 `{ id, deletedAt, updatedAt, entityUpdatedAt, projectionChanged, changedPoints }` |
| `POST /api/customers/contact-points/reconcile` | Body: `{ entityId, kinds? }` (one or two distinct kinds; default both) | 200 `{ changedPoints, entityUpdatedAt, previousEntityUpdatedAt, projection, reconciliation }` |
| `GET /api/customers/contact-points/type-options` | Query: `entityId`; optional `q`, `page=1`, `pageSize=50` (max 100) | `{ items: [{ value, label, icon, color, isDefault }], total, page, pageSize }` |

All request objects are strict; `PUT`/`DELETE` address a row only by `id`. Mutation and reconcile callers hold the parent kind's view feature (step 2), so their responses may carry values.

**Items.**

```ts
type ContactPointItem = {
  id: string; entityId: string; kind: 'email' | 'phone'
  type: string | null; typeEntry: { label: string; icon: string | null; color: string | null } | null
  value: string; normalizedValue: string | null; normalizationState: 'valid' | 'legacy_unparsed'
  isPrimary: boolean; deliveryStatus: 'unknown' | 'deliverable' | 'bounced' | 'invalid'
  deliveryStatusAt: string | null; createdAt: string; updatedAt: string; deletedAt: string | null
}
type ChangedPoint = ContactPointItem & { change: 'created' | 'updated' | 'deleted' }
type PrimaryEntry =
  | (ContactPointItem & { pending: false })
  | { id: null; kind: 'email' | 'phone'; value: string; pending: true }
```

`item` and each `items` element are `ContactPointItem`, with explicit nulls, and hold live rows only. Each value of the `primaries` map is a `PrimaryEntry` or null: only its `pending: false` variant is a `ContactPointItem` (a live stored row); the `pending: true` stub carries exactly `id: null`, `kind`, `value` and `pending`. The Zod response schemas and the OpenAPI documents publish this union.
- `typeEntry` comes from one exact lookup for the union of the tokens on the page and in the `pending: false` primaries; pending stubs have no type. In a chain without entries a built-in default token resolves to its translated default label. It is null for an unknown or removed token.
- `changedPoints` lists, as `ChangedPoint`, every row the request changed besides `item`, such as a demoted former primary or every row reconciliation changed. A soft-deleted row carries `change: 'deleted'` and its `deletedAt`. Purged tombstones are not listed.
- `projectionChanged` is `Array<'email' | 'phone'>`: the kinds whose projection string this request changed, taken from the command's locked result. Clients use it, not a timestamp comparison, to tell whether the primary moved.
- `delivery_source` is never returned.
- The reconcile response's `previousEntityUpdatedAt` is the parent version before the command (equal to `entityUpdatedAt` when nothing changed), and `projection` is `{ email: string | null; phone: string | null }`, the parent's projection strings, which reconciliation never changes. The UI uses both to keep its own profile draft valid (see UI/UX).
- GET combines `id` and `kind` with `entityId`: an `id` that names a row of another parent or kind yields an empty page in the normal envelope.

**Reconciliation state and primaries.** GET runs its reads in one read-only `REPEATABLE READ` transaction, so `entityUpdatedAt`, `reconciliation`, `primaries`, `total` and `items` describe one database snapshot. `reconciliation` is `{ email, phone }`, each `reconciled` or `required`, computed read-only (see Reconciliation). `primaries` is `{ email: PrimaryEntry | null; phone: PrimaryEntry | null }`, independent of pagination:
- **Reconciled kind.** The entry is the primary row's item with `pending: false`, or null when the kind has no primary. `items[].isPrimary` is the stored flag.
- **Required kind.** The entry is the pending stub with the projection string, or null when the projection is empty. Every item of that kind reports `isPrimary: false`, because no stored row is the effective primary until reconciliation.

The page query receives the reconciled kinds as a parameter and orders `(is_primary and kind = any(:reconciledKinds)) desc, created_at asc, id asc`. `total` comes from a separate count of stored live rows. GET never writes.

**Type options.** `type-options` resolves the parent kind's dictionary for the parent's organization and its ancestors (`organizationHierarchyService.resolveAncestorIds`, as the dictionary route does for `activity_type`). Entries are deduplicated by value with the nearest organization winning, ordered by organization distance then label, filtered by `q` on label and value, and paginated. A chain without entries returns the built-in defaults virtually, with `isDefault: true` and translated labels.
- Write validation selects the submitted values within the kind's organization chain, resolves their normalized keys against nearer entries, and checks for an existing dictionary row before offering virtual defaults. Ordinary option pages select the requested IDs and count in PostgreSQL before loading their labels. The built-in translation provider supplies a scoped PostgreSQL relation for search and counting. The caller selects the nearest entry before matching its value or displayed label. A nonblank translation in the owning organization takes precedence over the stored label, including a materialized default. An empty chain uses translated virtual defaults. The submitted token must resolve to an entry of that deduplicated chain or, in a chain without entries, to a built-in default token. A chain whose entries do not include the token rejects a default token, because stored entries shadow the defaults.
- A row's currently stored token is always accepted unchanged.
- No contact-point request writes dictionary data (see Types).

**Errors.**

| Status | Body | When |
|---|---|---|
| 400 | `{ error, details }` (shared Zod mapping) | Shape errors: unknown keys, missing fields, wrong types, a body on `DELETE` |
| 422 | `{ error, fieldErrors }` | Semantic errors: a value that does not canonicalize, an unknown or wrong-kind type token |
| 422 | `{ error, code: 'CONTACT_POINT_LIMIT' }` | A write past the non-primary limit |
| 409 | `{ error, code: 'CONTACT_POINT_DUPLICATE' }` | A verified same-record identity collision |
| 409 | `{ error, code: 'CONTACT_POINT_RECONCILIATION_REQUIRED', kind }` | The kind is not reconciled. The client calls reconcile and retries; reconcile commits on its own, so the retry cannot loop. |
| 409 | Shared optimistic-lock body | Version conflicts: the child header at the guard pass, the bound target version under the lock, and `entityUpdatedAt` |
| 409 | `{ error, code: 'CONTACT_POINT_TARGET_MISMATCH' }` | A guard or interceptor rewrite changed the target identity, the operation, or widened reconcile `kinds` |
| 500 | `{ error, code: 'CONTACT_POINT_UNREADABLE' }` | A stored row the operation needs cannot be decrypted (see Encryption) |
| 500 | `{ error, code: 'CONTACT_POINT_PRIMARY_INVARIANT' }` | The one-primary index was violated, which indicates a bug |
| 503 | The platform's `EncryptionUnavailableError` response | No usable encryption key, under the default `reject` policy or when an existing encrypted row must be decrypted |
| guard's status | Guard's body (default 422 `{ error }`) | A mutation-guard rejection, including a record lock on the target row (423 `record_locked`, 409 `record_lock_conflict`) |
| interceptor's status | Interceptor's body | A command-interceptor rejection |

**Versions.**
- **Child header.** `PUT`/`DELETE` honour `x-om-ext-optimistic-lock-expected-updated-at` in the route's guard pass, which compares it with the stored `updatedAt` when optimistic locking is enabled for `customers.contact_point` (409 on mismatch), or accepts a "Keep my changes" retry that `record_locks` verifies. The route then binds the version it observed before that pass, and the command requires the locked target to still have it, so no write lands between the guard's decision and the lock. A soft-deleted target follows the access sequence's step 4. Writes never reconcile, so the stored row is the row the client saw.
- **`entityUpdatedAt`.** Accepted by ordinary mutations only, not by reconcile. Asserted with `assertOptimisticLock` against the locked parent whenever the plan has a projection delta. The `OM_OPTIMISTIC_LOCK` switch for the parent's resource kind applies, and a missing or unparseable token skips the check.
- **Effective-primary transitions.** Every transition of a kind's effective primary advances the parent version: a projection change or a reconciliation that changes rows through the explicit version rule (see Versions in Data Model), and a legacy write as a parent update. A client's `entityUpdatedAt` therefore also fences out a raw-SQL projection change that another request has since reconciled.
- **Clients that omit it.** API clients that omit `entityUpdatedAt` get last-write-wins on the projection, as with every optional optimistic-lock token in the platform.

**Health on edit.** Under the same lock, compare old and new identity.
- **Unchanged identity:** preserve `delivery_status`, `delivery_status_at` and `delivery_source` exactly, while recording the display edit in the undo payload and advancing `updated_at`.
- **Different destination:** reset status to `unknown` and clear timestamp and source.
- **`legacy_unparsed` value:** an unchanged value keeps its state; repairing it into a valid destination follows the different-destination rule.
- **Promotion or demotion** never changes a row's health.

## 📝 Reconciliation

`ensureContactProjectionMaterialized(em, parent, kinds)` is the single reconciliation entry point. It must run inside a write transaction holding the parent lock. It applies the parent projection `P` to the child rows with the same semantics the legacy bridge gives a legacy write of `P`. With `C` the live primary child and `S` a live non-primary child whose identity equals the identity of `P`:

| State | Reconciled? | Action |
|---|---|---|
| `P` empty, no `C` | yes | None |
| Identity of `C` equals identity of `P` (spellings may differ) | yes | None |
| `P` empty, `C` exists (an out-of-band writer cleared the field) | no | Soft-delete `C` |
| `P` set and `S` exists | no | Demote `C` if present; promote `S`. Both rows keep their health. |
| `P` set, `C` exists, no `S` (an out-of-band writer replaced the value) | no | Overwrite `C` in place: ID kept, value and identity from `P`, health reset |
| `P` set, no `C`, no `S` (legacy-only record) | no | Create a primary row from `P` (`valid` when it canonicalizes, otherwise `legacy_unparsed`), `unknown` health |

The read-only check `isKindReconciled` derives the identity of `P` as in Canonicalization and compares it with the identity of `C`. A formatted legacy phone `+48 600 100 200` whose row stores `+48600100200` is therefore reconciled. GET uses this check, and commands run it under the lock.

**Guarantee.** Reconciliation converges on the projection observable when it runs. It cannot see writes in between: if an older writer clears `A` and sets `A` again before reconciliation, the existing row is kept with its ID and health, whereas the live bridge would have soft-deleted it and created a new row with `unknown` health. Both outcomes point to the same address; keeping its delivery history is intended.

Reconciliation never changes the projection and never refuses for policy reasons. When it changes any row, it also advances the parent `updated_at`, and its caller emits the parent's update side effects and `cacheAliases` (see Commands). It runs:
- **as the `customers.contact_points.reconcile` command**, from the reconcile route. The command plans under the lock. Its log uses `resourceKind: 'customers.contact_point_reconcile'`, the parent ID and the parent linkage, and keeps the before and after state of every changed row in its payload. It is not undoable (`isUndoable: false`), because undoing it would recreate a projection/child mismatch. It is idempotent: a reconciled kind is a no-op and advances nothing;
- **inline in the legacy bridge**, before the scalar phase (see Undo and redo for how it is logged);
- **inline in any dependent capability** that needs contact-point IDs for the current primaries, such as the contact permissions capability, under its own parent lock. `ensureContactProjectionMaterialized` returns the rows it changed; a caller that receives a non-empty result emits the parent's update side effects through `commands/customerEntitySideEffects.ts`.

Ordinary contact-point writes never reconcile. They return `CONTACT_POINT_RECONCILIATION_REQUIRED` instead, so a client's version always refers to a stored row and a rejected write cannot discard a repair.

## 📝 Undo and redo

**Log contents.** Contact rows with values and provenance, projection strings and bridge groups live only in each log's undo `payload`, persisted as the encrypted `command_payload`, which audit reads never return. The snapshots and changes of contact-point and reconcile logs are value-free: row ID, kind, type, primary flag, normalization state, delivery status and the timestamps `createdAt`, `updatedAt`, `deletedAt` and `deliveryStatusAt`. When a contact-point command changed the projection, its snapshots add that projection field before and after, the same data a profile-form save of the change already records in a person or company log. Person and company log snapshots are unchanged. The `actionLogRedactionProvider` therefore needs no change.

**Child commands.** Every undo and redo of a contact-point create, update or delete:
1. runs as an `atomicReplay` handler, so its authorization, fences, writes and the log transition commit or roll back together;
2. authorizes like the command (steps 1 and 3, denial → 404); replay contexts carry the logged organization;
3. locks the parent like the command (step 2);
4. requires each affected kind to be reconciled;
5. validates the resulting live sibling set of each affected kind: identity uniqueness, at most one primary, and the limit. If any check fails it returns 409 without changing anything.

Parent update replay reconciles inline through the bridge, and whole-parent replay (create-undo, create-redo, delete-undo, delete-redo) uses its own logged-set fences; neither requires a reconciled kind.

The child log records the before and after state of every row the command changed and, when the projection changed, the projection string before and after.
- **Undo** requires each logged row's current `updated_at` and `deleted_at` to equal its after state; a purged row fails. When the projection was involved, it also requires the current projection string to equal the logged after-string; the parent `updated_at` is deliberately not compared, so an unrelated parent edit never blocks a contact-point undo. It then restores the before state with original IDs: a created row is hard-deleted, a soft-deleted row is revived, and an edited or demoted row gets its old values and flags. The projection is restored together with the rows.
- **Redo** cannot use versions, because undo issued new ones. Instead, every persisted column of each logged row except `updated_at` must equal the logged before state: identity, exact `value`, type, primary flag, deleted state, health and provenance. The projection string must equal the logged before-string. Redo then reapplies the after state with original IDs and fresh versions. A case-only edit made by another actor between undo and redo therefore blocks the redo.
- **After redo.** The bus records redo as a new log entry. Its payload holds the rows' after state with the versions the redo wrote, and the projection after-string. A later undo consumes that entry and fences on those versions, so execute, undo, redo and undo again succeed when nobody else touched the rows, and fail with 409 after an intervening edit.

**Person/company update.** A new log records, inside the locked write transaction, the exact projection delta the command wrote. For each changed kind it records the projection before and after and two groups:
- `reconciled`: rows the inline reconciliation created or changed, with their before and after state. These are compatibility repair, never reverted by undo.
- `bridged`: the bridge's before and after rows, created IDs and soft-deleted IDs. Each before state is the post-reconciliation state.

Replay uses only this recorded delta, never a difference between the bus's `before` and `after` snapshots, so a promotion that commits between those captures is never attributed to the parent command. A historical log has no recorded delta. Its field counts as changed only when its logged input carried the key with a value whose stored spelling equals the logged after-value, and the logged `before` and `after` snapshots differ; any other difference was not written by that command and is left unchanged. This rule cannot tell whether another writer set the same value between the snapshot and the write. Such a historical log is attributed as it was before this release, whose undo also restored the logged before-value; the projection fence below still refuses it once the field has changed again.
- **Undo** leaves an unchanged field exactly as it is now. Undoing a name-only edit, including one logged before this release, never reverts a later promotion. For each changed kind, the current projection string must equal the logged after-value and each `bridged` row must still match its after version. The undo then computes the resulting live sibling set and requires identity uniqueness and at most one primary; the non-primary count is unchanged, because every bridge transition keeps it. Any failed check returns 409 for the whole undo with nothing changed. For example, after a legacy write replaced `A` with `B` by overwriting the primary row, a later secondary `A` makes the restored row a duplicate, so the undo returns 409. Otherwise the undo restores the `bridged` rows to their before state and the projection field to its before value:
  - created rows are hard-deleted;
  - soft-deleted rows are revived;
  - overwritten, promoted and demoted rows get their logged before state.

  The record ends in the post-reconciliation state, which is reconciled. For example, on a legacy-only record with primary `A`, setting `B` reconciles a row `R` with `A`, then overwrites `R` with `B`; undo restores `R` to `A` and the projection to `A`. A historical log has no child data, so after passing the projection fence it restores the field through the bridge as a legacy write.
- **Redo** strips from the logged input every projection key that the recorded delta (or, for a historical log, the rule above) does not mark as changed, as person redo already does for an unchanged `companyEntityId` (`people.ts:1509-1512`). For each changed kind it requires the current projection string to equal the logged before-value and each `bridged` row's content to equal its before state. Under the lock it then plans the bridge for the logged value and requires that plan to reproduce the logged transitions: the same row IDs with the same actions (overwrite, promote, demote, soft-delete, create). A secondary added since — for example one matching the logged after-value, which the bridge would now promote instead of overwriting the primary — changes the plan. The resulting live set must also pass identity uniqueness and one primary. Any failed check returns 409 with nothing changed. It then re-executes the command, passing the logged created IDs so re-created rows keep their original IDs.
- **Absent parent.** When the parent no longer exists, update undo and redo touch no contact rows. An update undo whose log records bridged contact rows returns the replay 409, because those rows cannot be fenced and restoring the parent without them would lose their IDs, types and delivery history. An update log without bridged rows, including every pre-upgrade log, restores the parent as before.

**Person/company create.** A new parent has no prior projection, so create runs no reconciliation; the bridge's rows are logged as created. Create-undo locks as the existing create-undo does (hierarchy first for companies). It returns 409 when the parent has any contact row, live or soft-deleted, that is not in the log, or a logged row changed; otherwise it removes the rows, then the parent. Create-redo uses the absent-parent restore.

**Person/company delete.** Delete puts all contact rows, live and soft-deleted (at most 101 per kind), into the undo payload after the lock, and removes them explicitly before the parent. Delete-undo uses the absent-parent restore. A delete log without contact data — written by an older instance, or for a legacy-only parent — restores no rows; the restored projection then reports `required` until reconciled.
- **Delete-redo** locks the restored parent like the delete. It requires the parent's current contact rows, live and soft-deleted, to be exactly the logged set: the same IDs and every persisted column except `updated_at` equal to the logged snapshot, so a log with no rows requires none. It also requires the parent's current `primary_email` and `primary_phone` to equal the logged projection strings (for a log written before this release, the `primaryEmail` and `primaryPhone` of the parent snapshot in its undo payload), so a projection-only writer (an older instance, a seeder) that changed a restored legacy-only parent blocks the redo. A missing, changed or additional row, including one a later reconciliation created, or a changed projection string returns 409 before anything is deleted. Then the delete runs again.

**Absent-parent restore** (delete-undo, create-redo). One transaction:
1. Authorize through the existing audit replay authorization. When the log carries contact rows, the logged organization must be within the actor's organization scope, by the command rule in step 3 of Commands, for a system actor as well; also require the `.view` and `.manage` features of the logged parent kind in the logged tenant and organization (`ctx.systemActor` exempt); a denial returns the uniform 404. A log without contact rows — every log written before this release, and one for a parent that had none — keeps exactly today's authorization, so no actor loses an undo they had. Actors who may undo deletions through audit features alone but lack the CRM features cannot restore a parent whose log carries contact points; `UPGRADE_NOTES.md` states this.
2. Restore the parent as today, then insert every logged contact row with its original ID, health and timestamps. The limit is not applied, because this is an exact restoration.
3. The restored parent must have no contact rows, live or soft-deleted, before the insert; any existing row returns the replay 409 with no changes, even when the log carries no rows. The primary keys are the atomic claim. If any row with a logged ID already exists, the insert fails with a primary-key violation, which returns the same replay 409, and the whole undo commits no partial rows. A concurrent restore of the same log blocks on the primary-key index and fails the same way after the first commits.

## 📝 Migration & Backward Compatibility

All changes are additive:
- one new table with three indexes;
- a new encryption map;
- two built-in dictionary kinds whose stored names no tenant can already use for entries;
- new routes, events and command IDs.

Existing columns, routes, request fields, response fields and schemas keep their contracts, including the kind-settings routes and `customerKindSettingsUpsertSchema`.

**Legacy bridge.** Person and company create/update commands keep accepting `primaryEmail`/`primaryPhone`.

**Update.** When the input carries either key, the command:
1. takes the locks before reading the projection: for a company whose parent company changes (`parentChanged`, decided as today), `lockCompanyHierarchy` first; then the parent row lock with `refresh: true`;
2. classifies each submitted key against the locked projection: a key whose value, after the command's own normalization (people lowercase emails), equals the current projection string exactly is unchanged. The same changed-key set drives the scalar phase and the bridge, so an unchanged key is neither written nor bridged. The first-party profile form always sends both keys, so saving it without changing them reconciles nothing and changes no row;
3. reconciles each changed kind against the pre-update projection;
4. runs the existing scalar phase for the changed keys, which writes the new projection with today's spellings;
5. applies the bridge to each changed kind. For the new value `V` and the current primary `C`:

   | `V` | Action |
   |---|---|
   | Identity equal to `C` | No row change |
   | `null` | Soft-delete `C` |
   | Matches a live non-primary row | Demote `C`; promote the match. Both rows keep their health. |
   | Any other value, `C` exists | Overwrite `C` in place: ID kept, health reset |
   | Any other value, no `C` | Create a primary row with `unknown` health |

   A legacy value outside the contact-point validity rule becomes a `legacy_unparsed` row. The bridge never refuses for contact-point policy reasons (see Limit and Encryption).

**Create.** The bridge creates a primary row for each non-null value.

The child rows a legacy write changes are cascades of that parent write (maintainer decision 6), so the parent route's mutation guards authorize them and child guards do not run for them. Legacy requests keep their parent optimistic-lock contract unchanged: the route's guard pass checks the parent header, including a verified "Keep my changes" retry, and the command does not compare it again. A promotion that commits between that guard pass and the command's lock is seen by the classification above; the profile form's resent key then differs from it and is treated as a change, exactly as any other field written in that window is last-write-wins today. The bridge reads child versions inside the transaction and never claims a child edit from a caller-supplied snapshot. Person/company APIs do not accept contact-point arrays, so contradictory mixed payloads cannot arise. Imports through `sync_excel`, and `inbox-actions.ts`, use the same commands and are bridged. Direct projection writers (example seeders, analytics fixtures, old binaries) need no change: their records report `reconciliation: required` until reconciled.

**Types.** Setup, upgrade actions and contact-point requests never write the contact-type dictionaries (maintainer decision 3). For each kind, the chain is the parent's organization and its ancestors:
- **Chain without entries:** `type-options`, labels and write validation use the built-in defaults virtually.
- **Chain with entries:** the chain's entries, deduplicated with the nearest organization winning, as every inherited customers dictionary behaves. A descendant whose own list is empty inherits its ancestors' entries, and a chain whose every entry was deleted offers the built-in defaults again.
- **First entry.** For a contact-type kind, the dictionary-entry create command runs in a transaction and takes the per-tenant lock `customers:contact-point-types:<tenantId>`. When the chain of the entry's organization has no entries, it first inserts the built-in defaults at that organization, then the requested entry through its existing upsert, and invalidates the dictionary cache after commit. When the requested value is itself a default token, the entry inserted by the materialization is the result, reported as created (201). Update and delete take the same lock. Rows already using a default token keep resolving to the same value.
- **First-entry undo and redo.** The create log records the IDs and snapshots of every materialized default together with the requested entry, as one operation. Undo takes the same lock and removes the requested entry and the materialized defaults only when each is unchanged since the create and the chain holds no other entry; otherwise it returns 409 and changes nothing. The chain is then virtual again. Redo takes the lock, requires the chain to be empty, and re-inserts the same rows with their logged IDs, otherwise 409.
- **Labels.** Virtual default labels come from `customers.contactPoints.defaultTypes.<token>` (`work`, `mobile`, `private`, `general`, `billing`, `switchboard`) in all five locales; materialized defaults store the label translated in the administrator's locale.

Only an administrator who may write dictionary entries in that organization can trigger the first-entry materialization, and it writes nothing in other organizations. Contact-type entry create, update and delete commands require `customers.settings.manage` in the entry's organization through `rbacService.userHasAllFeaturesWithEntityManager` before they take the lock, the feature the dictionary route requires (`ctx.systemActor` exempt), so a direct command call cannot bypass the route's guard; a denial is 403. A user who edits contact points never writes dictionary data, in any organization.

The two contact-type settings sections show the hint "Built-in types are used while this list is empty. Adding a type saves them to this organization." whenever the dictionary route returns no entries for the selected organization and its ancestors. Both tag dialogs exclude the two stored kinds through the reserved-kind list in `lib/contactPoints/constants.ts`. Merge this list with #11868's `RESERVED_TAG_CATEGORY_KINDS` when both land.

**Consumers.** Responses, list columns, filters, search, exports, channel email linking, the inbound contact lookup and `check-phone` keep using the legacy primary fields, unchanged (Q8).

**Deployment and rollback.** Migrations run before the new code. The supported rollback target is the previous release. Instances without this release — during a rolling deployment or after a rollback — ignore the table:
- their projection writes leave records `reconciliation: required` until reconciled;
- their parent deletes succeed, and the FK cascade removes contact rows without logging them;
- their delete-undo restores the parent and projection but not the contact points, whichever instance performed the delete (maintainer decision 5).

The migration's `up()` drops nothing, and its `down()` refuses to drop a populated table. `UPGRADE_NOTES.md` covers:
- the bridge, including `null` removing the destination and the unchanged-key rule;
- reconciliation, the reconcile endpoint and its parent version advance;
- the virtual type defaults and first-entry materialization;
- cascade authorization (decision 6), including that a person/company record lock does not block a contact-point write;
- the live limit and tombstone retention (decisions 10 and 11);
- that secondary values are not matched yet;
- that contact-point values follow `OM_ENCRYPTION_UNAVAILABLE_POLICY` like every encrypted field, including plaintext storage under `plaintext`;
- that undoing a person or company deletion whose log carries contact points also needs the parent kind's view and manage features;
- this deployment and rollback behaviour: roll back the application only and keep the table; the database `down()` refuses while contact points exist.

## 📝 UI/UX

Both detail pages (`people-v2/[id]`, `companies-v2/[id]`) get a **Contact points** tab (`contact-points`) rendering `ContactPointsSection` with stable `extensionTableId` `customers.contact_points`. Records in any organization of the request's scope are editable, as on the profile form.

**Table.**
- **Columns:** kind, type label (`typeEntry`; an unknown stored token shows the raw token), value, a primary marker from `primaries`, and delivery/repair status. Status is shown as text through `StatusBadge`, never color alone.
- **Required kind:** a summary line above the table shows the record's primary value with the hint "Stored on the record; added to this list when you next change contact points" and a **Manage** action. It is never rendered as a table row, so a matching row cannot appear twice. **Manage** posts `{ entityId, kinds: [kind] }` to the reconcile route and reloads, after which the stored row appears with its row actions.
- **Actions:** `RowActions` ids `edit`, `make-primary`, `delete`; the section action adds a point.
- **Permissions:** write actions (add, row actions, **Manage**) render only when the page's `hasFeature(grantedFeatures, …)` check grants the parent kind's `.view` and `.manage` features. Otherwise the table is read-only and nothing reconciles. Server enforcement is unchanged.

**Starting an action on a required kind.** Page views never write. Every action that reconciles first is bound to the kind's effective primary the user saw (from `primaries`, by kind and identity) when the dialog or confirmation opened.
- **Add:** the dialog opens first and the kind is chosen there. On submit, when that kind is `required`, the section posts `{ entityId, kinds: [kind] }` to the reconcile route through `runGuardedMutation` and reloads. When the kind's effective primary is still the one the user saw, it submits the create with the refreshed `entityUpdatedAt`. When it changed — another user replaced it while the dialog was open — the section keeps the dialog and its values, shows "Contact details were updated; review and submit again" naming the current primary, and waits for a new submit.
- **Edit, make primary, delete:** the section reconciles the row's kind and reloads first. It then resolves the selected row by ID. When the row is gone, its value differs from the value the user acted on, or the kind's effective primary changed, the section stops and shows that the contact point changed; the user starts again from the reloaded list. Otherwise the dialog or confirmation opens with the reloaded row and version.
- **A write answered with `CONTACT_POINT_RECONCILIATION_REQUIRED`** (the projection changed after the page loaded): the section reconciles that kind once, reloads, keeps the dialog and its values, and shows the same translated notice, applying the effective-primary rule above. It never reconciles automatically twice for one submit; a second answer shows the notice without another reconcile. For an edit, the section then resolves the edited row by ID in the reloaded list: when the row is gone or its value or type changed, the dialog closes with the changed-contact-point notice and the list reloads; otherwise the next submit compares the kept values with the reloaded row, sends only what differs, and uses the reloaded row version. A 404 for the edited row closes the dialog the same way.

**Dialog.** `ContactPointDialog` is an embedded `CrudForm` supporting Cmd/Ctrl+Enter and Escape:
- fields: a kind select (create only), a searchable type select backed by paged `type-options`, the value and a primary toggle;
- edit mode passes `initialValues.updatedAt` and sends only changed fields, so an unchanged removed type is never resubmitted for validation.

**Confirmations.** Make-primary and delete use `useConfirmDialog`. The confirmation names the old destination from `primaries` (on any page) and the new one. Deleting or demoting a primary explains that no default destination remains. Only a changed effective primary reopens a confirmation, with the review notice and the reloaded row. A 404 for the row ends the action, shows the changed-contact-point notice and reloads the list; any other failure ends the action with its error.

**Writes.**
- Row writes go through the page's `runGuardedMutation` prop (`useGuardedMutation().runMutation`) with `withScopedApiRequestHeaders(buildOptimisticLockHeader(row.updatedAt))`; the injection context already carries `retryLastMutation`. Deletes send `?id=` and `?entityUpdatedAt=`.
- Every ordinary mutation includes `entityUpdatedAt` from the latest envelope, refreshed from each response including reconcile responses, so two users changing the primary concurrently get one success and one 409. The reconcile request never includes it.
- The shared `optimistic_lock_conflict` and `record_lock_conflict` bodies keep unsaved dialog values and go through `surfaceRecordConflict`. A row action's conflict marks the list stale and the section surfaces it with an `onRefresh` that reloads only the section; the conflict bar holds one entry, so this replaces the bar `useGuardedMutation` showed, and its refresh never discards a dirty profile draft. A dialog's conflict is surfaced by the dialog's `CrudForm`, not again by the section; the section reloads the list and, when the edited row's value and type are unchanged, re-targets the dialog to the reloaded row, so resubmitting the kept values uses the current versions. `CONTACT_POINT_RECONCILIATION_REQUIRED`, which that helper does not handle, gets the notice above, and `CONTACT_POINT_TARGET_MISMATCH` and `CONTACT_POINT_DUPLICATE` keep the dialog open with their translated messages.
- Any other guard rejection, including 423 `record_locked` for another user's lock on the target row, or an interceptor rejection keeps the dialog open with its values and shows the returned error through the standard flash path. A 500 `CONTACT_POINT_UNREADABLE` or a 503 shows `ErrorMessage` for the section.

**After a successful write** the section reloads its own list and passes the response's `entityUpdatedAt` and `projectionChanged` to the page:
- if the parent profile form is not dirty, the page calls `loadData(entityUpdatedAt)` whenever the token changed;
- if it is dirty, the page keeps the draft's values. It shows an inline notice that the primary contact changed only when `projectionChanged` is non-empty, and a later profile save then receives the shared 409, surfaced by `surfaceRecordConflict` with the draft kept.
- after a reconcile this page triggered, the page advances the version the dirty profile form will send from `previousEntityUpdatedAt` to `entityUpdatedAt`, without touching the draft's values, when the form's version equals `previousEntityUpdatedAt` and the projection strings the form loaded equal the response's `projection`. Reconciliation never changes a profile field or the projection, so the user's own first contact-point action on a legacy record does not turn their draft into a false conflict. In every other case, including a raw-SQL projection change the form never saw, the version is left alone and the later save gets the 409.

**Parent version from the page.** Both pages pass the profile form's current version to the section as `parentVersion`. When it moves to a token the section's list was not loaded with, for example after a profile save, the section marks its list stale and reloads it (immediately when idle, otherwise before its next write), so the next contact-point write carries the new `entityUpdatedAt` instead of meeting a false 409.

A `legacy_unparsed` row shows a repair badge and keeps the old value until a valid replacement is saved.

**States, copy and settings.**
- States: `LoadingMessage`, `ErrorMessage`, `TabEmptyState`; a missing parent keeps the page's not-found state.
- Copy uses keys in all five customers locales (`en`, `de`, `es`, `pl`, `ko`) and DS semantic tokens; icon-only buttons have accessible names.
- New client leaves stay under 300 lines each, cancel effects on unmount, fetch one page, and add no provider or browser library.
- Dictionary settings gain the two contact-type sections, with the built-in-types hint while their chain has no entries.

## 📝 Edge Cases & Failure Scenarios

- A legacy-only record is reconciled once — by the UI at the first action, by an API client after the 409, or by the next legacy write that changes the field — and then behaves like any other record.
- An out-of-band projection change between a GET and a write makes the write return `CONTACT_POINT_RECONCILIATION_REQUIRED`. Reconciliation then advances the parent version and the overwritten row's version, so stale tokens conflict and no edit lands on a destination the user did not see.
- A change between the guard pass and the command's lock (another promotion, a deleted primary) is planned under the lock. A promotion still demotes whichever row is primary then, and `entityUpdatedAt`, which the UI always sends, returns 409 because the primary moved. A change to the target row itself in that window fails the route's version binding with 409.
- A guard or command interceptor that rewrites the target identity or operation, or widens reconcile `kinds`, gets 409 `CONTACT_POINT_TARGET_MISMATCH` and nothing is written.
- A failure while persisting or encrypting the action log rolls back the contact-point write with it, because both share the route's transaction; nothing is emitted.
- Concurrent promotions on one parent serialize on the parent lock. With `entityUpdatedAt`, one succeeds and the other gets 409.
- A deleted parent blocks child mutation with 404.
- Empty, `legacy_unparsed` and bounced points never become an implicit send fallback; no secondary point links a message.
- An unavailable encryption key returns 503 and changes nothing under the default policy; under `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` new values are stored unencrypted, while paths that must decrypt existing rows still return 503. An unreadable stored row returns 500 `CONTACT_POINT_UNREADABLE` on every path that needs it until an operator repairs it.
- A post-commit index, cache or event failure is reported and never rolls back domain state.

## 📝 Risks & Impact Review

| Risk / severity | Area | Mitigation | Residual |
|---|---|---|---|
| Lost primary when the first child write lands on a legacy-only record / high | Data | Writes require a reconciled kind; reconciliation and the bridge materialize the projection first, under the parent lock | — |
| Alternate-address privacy leakage / high | Security | Uniform 403 then indistinguishable 404, also for command-level denials; view and manage required for writes; trusted tenant and organization predicates in commands, never the unscoped allow branch; scoped decrypted reads; no query index; contact values only in undo payloads, which audit reads never return | Projection fields in audit snapshots keep today's exposure |
| Cascaded changes bypass resource-specific guards / medium | Security | Maintainer decision 6; one guard pass for the addressed resource, bound to the locked write's target and version; planning under the parent lock; parent-kind manage feature checked in commands; target and parent versions | A child-specific guard or record lock does not see promotions that demote its row, legacy writes or reconciliation; parent guards and parent record locks do not see contact-point or reconcile writes |
| Write committed without its undo record / medium | Data | Contact-point and reconcile routes commit the write and its action log in one transaction; contact-point undo and redo use `atomicReplay` | Person and company commands keep the platform's log-after-commit lifecycle, so a failed log write after a parent delete loses the undo data of its contact points, as it already does for the parent's other children |
| Plaintext storage under the operator's unavailable-key policy / medium | Security | Default `reject` returns 503; contact points add no exception of their own | Under `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext`, values written while the key is unavailable are stored unencrypted, as for every encrypted field |
| Profile save racing a promotion / low | Concurrency | The parent guard pass checks the version; keys are classified under the lock | A promotion committed between the parent route's guard pass and its row lock can be reverted by the save's resent key, the same window every other parent field has |
| Legacy client blocked by the new limit / high | Compatibility | The bridge and reconciliation never create non-primary rows and never refuse for policy reasons | Storage failures (503, unreadable row) fail legacy writes as for any encrypted field |
| Undo or replay breaking invariants / medium | Concurrency | Version fence for undo, full-content fence for redo, projection fences, projection deltas recorded under the lock, reconciliation logged separately, unchanged keys stripped from redo, whole-parent logged-set fences, invariant re-validation, primary-key claim for absent-parent restore | Undo of a purged deletion returns 409 |
| Unbounded deleted history / medium | Performance | Tombstone retention of 50 per kind; all-row index for snapshots, retention and the cascade | — |
| Stale parent caches after a promotion or reconciliation / medium | Consistency | `cacheAliases` and parent side effects on every parent version advance | — |
| Mixed-version rollout / medium | Operations | `on delete cascade` keeps old-binary deletes working; reconciliation recreates the primary from the restored projection | Secondary points, original IDs and primary health are lost for parents deleted or restored by an older instance (maintainer decision 5) |
| Merge conflicts with #11868/#11906 dictionary changes / low | Delivery | Small hunks, reserved-kind lists merged | Manual merge in dictionary files |

No new production dependency is required.

## 📋 Phasing

1. Schema, encryption map and migrations, canonicalization, planner, reconciliation, commands, tombstone retention, legacy bridge, parent delete/undo integration, events, value-free logs, lock registries.
2. Dictionary kinds, virtual type defaults with first-entry materialization, routes with the guard pass, contact editing UI.
3. Upgrade notes and the full validation gate.

## Integration Coverage

**API** (`TC-CRM-7700-contact-points.spec.ts`), for both parent kinds unless stated. Fixtures are self-contained: records, dictionary entries, roles and users are created through the API; legacy-only, drifted, unreadable and history-heavy states are seeded through `withClient`; everything is cleaned up in `finally`.

- **Reads.**
  - GET with `kind`/`id` filters, pagination, deterministic order, `typeEntry`, and `primaries` on page 2, including the label of an off-page primary whose type occurs nowhere on page 2.
  - A legacy-only record reports `required` with the pending stub in `primaries` and every item `isPrimary: false`; a required kind whose projection is empty reports `primaries[kind] === null`. Both shapes validate against the published response schema.
  - `id` naming a row of another parent or kind returns an empty page in the normal envelope.
  - A changed or cleared projection reports `required`; spelling-only differences, including a formatted legacy phone, report `reconciled`.
  - Twenty GETs racing alternating promotions each return an envelope whose `primaries`, `items[].isPrimary` and `entityUpdatedAt` agree.
  - GET writes nothing.
- **Access.**
  - 401; uniform 403 without any people/companies feature, for a view-only user on mutations, and for a manage-only user (no view) on mutations.
  - 404 for a company probed by a people-only user, for cross-organization and cross-tenant parents and children, and for unknown IDs with and without the child header — on every route, including `reconcile` and `type-options`.
  - Organization scope: a multi-organization user who selects an allowed organization other than their home organization changes contact points of a record there (201/200). With the "all organizations" selection the platform narrows a restricted grant's read scope to the home organization, so that record answers 404 on every contact route, as the parent's detail read does. With a selection narrower than the grant, a record outside the selected subtree returns 404 although the grant includes it. A user whose grant is explicitly empty gets the uniform 403 on every route, as on the parent's detail read. A record outside the grant returns 404. A user whose grant excludes their own account organization reads and changes contact points in the granted organization.
  - A soft-deleted child returns 409 with a valid version header, and 404 with no header, an unparseable token, the not-yet-saved sentinel, and with optimistic locking disabled for `customers.contact_point`.
  - Access through the `customers.*` wildcard.
- **Validation.**
  - 400 for `kind`/`entityId` on PUT, an unknown key, and a JSON body on DELETE.
  - 422 for an invalid email, a phone without `+`, `+0…`, a whitespace-only value, an unknown type token and a wrong-kind type token.
  - 409 `CONTACT_POINT_DUPLICATE` for a case/format variant on the same record; the same value on two records is accepted.
  - A formatted phone is stored and returned as `+<digits>`.
  - A removed type token stays readable and survives an edit that resends it.
- **Limit.**
  - With a primary and 50 non-primary points, creating a non-primary point, creating a new primary and demoting the primary each return 422 `{ error, code: 'CONTACT_POINT_LIMIT' }` and change nothing. Promoting an existing non-primary point succeeds: 50 non-primary points remain, the promoted row is primary and the parent field mirrors it.
  - With 50 non-primary points and no primary, creating a primary succeeds.
  - At that limit, a legacy client sets, changes and clears `primaryEmail` through `PUT /api/customers/people` with 200.
- **Tombstones.** After 51 deletions in one kind, 50 soft-deleted rows remain, and undoing the purged row's deletion returns 409.
- **Storage failures.**
  - An undecryptable secondary seeded on page 2: GET of page 1 returns 200, GET of page 2 returns 500 `{ error, code: 'CONTACT_POINT_UNREADABLE' }`, and a create in that kind returns the same 500 with nothing changed.
  - An undecryptable primary fails GET of every page of its kind with 500.
- **Reconciliation.**
  - A write on a `required` kind returns 409 `CONTACT_POINT_RECONCILIATION_REQUIRED` and changes nothing.
  - `reconcile` with exactly `{ entityId, kinds }` materializes a legacy-only primary, promotes a matching secondary keeping its health, overwrites a replaced primary in place (ID kept), and soft-deletes a cleared one, which `changedPoints` lists with `change: 'deleted'` and `deletedAt`.
  - A reconcile that changes rows advances `entityUpdatedAt`; a repeated reconcile changes nothing and does not advance it.
  - The reconcile audit entry (`customers.contact_point_reconcile`, parent ID) exists and cannot be undone, and the response has no `x-om-operation`.
  - The old child version of an overwritten row conflicts after reconciliation.
  - A stale confirmation: after a GET, a raw-SQL projection change without a version bump and a reconcile by another call, a promotion sent with the first GET's `entityUpdatedAt` returns 409.
  - A raw-SQL clear followed by a raw-SQL set of the same address leaves the kind `reconciled`, with the row ID and seeded health kept.
- **Projection.**
  - Promotion moves the projection, `changedPoints` lists the demoted primary, and `projectionChanged` names the kind.
  - Demoting the primary through `PUT { isPrimary: false }` sets the projection to `null`.
  - List search finds the person by the new primary, and so does the `?email=` filter wherever `primary_email` is stored in plaintext. With tenant data encryption the platform's exact `?email=` list filter compares the plaintext argument with the ciphertext column and matches no record, even after a plain profile save; that pre-existing query-engine gap (equality on a hashed encrypted column does not use its `hashField`) is outside this slice, so the test asserts the filter only when the stored column is plaintext.
  - A mixed-case email stores a lowercase person projection; a company keeps the display spelling.
  - A secondary edit beside a formatted legacy phone leaves the parent string and version byte-for-byte unchanged, with an empty `projectionChanged`.
  - Search by a secondary-only value finds nothing.
  - With `ENABLE_CRUD_API_CACHE=true` and a warm cache, person and company detail reflect a promotion and a reconciliation in the next request. List, filter and search results follow the query index and reach the new primary through the same side effects, and within the same polling bound, as after a profile save that changes `primaryEmail`.
  - The `x-om-operation` header is present on every create, delete and update that changes the row, and absent on reconcile and on an unchanged update (see the no-op case below).
  - After a write and a full query-index reindex, `entity_indexes` and the search tokens hold no document for `customers:customer_contact_point`, and neither a secondary-only value nor delivery provenance occurs in any index row or token (separate fixtures).
- **Versions and health.**
  - A stale `entityUpdatedAt` on a secondary edit returns 200 and leaves the parent `updated_at` unchanged.
  - A value-only PUT on the primary returns 409 with a stale `entityUpdatedAt` and 200 with a fresh one.
  - DELETE of the current primary returns 409 with a stale `?entityUpdatedAt=` and changes nothing; with a fresh one it returns 200, clears the projection and lists the kind in `projectionChanged`. DELETE of a secondary with a stale token returns 200 and leaves the parent version unchanged.
  - Make-primary with an existing primary, where the target, the former primary and the parent have three distinct timestamps: `PUT { isPrimary: true }` with the target's child header and the parent's `entityUpdatedAt` succeeds and demotes the former primary.
  - Explicit `isPrimary: false` on a secondary keeps the primary.
  - A PUT that resends a row's stored fields, with or without `type`, `isPrimary` and `entityUpdatedAt`, returns 200 with the current item and envelope, no `x-om-operation`, and changes no stored byte; a case-only respelling of the same row then advances its version.
  - Two concurrent promotions with the same `entityUpdatedAt` return one success and one 409, and fresh reads show exactly one primary matching the projection.
  - A case-only PUT on a seeded `bounced` point keeps its status, timestamp and source; a PUT to a different address resets them.
- **Undo/redo** through the real endpoints, with tokens from `x-om-operation`:
  - child create, update and delete;
  - update, undo, redo, then undo again succeeds; the same sequence with an edit by another call between redo and the second undo returns 409;
  - promote A, promote B, undo A → 409 with one live primary;
  - delete X, re-add X, undo the delete → 409;
  - undo, then a case-only edit by another call, then redo → 409;
  - an unrelated parent rename does not block undo of a promotion;
  - person and company update undo restores a bridged child, and returns 409 after a newer child edit;
  - a legacy update replacing `A` with `B`, then `A` added as a secondary: undo of the update returns 409 with both rows unchanged;
  - a legacy update replacing `A` with `B`, undo, then `B` added as a secondary: redo returns 409 because the bridge would promote the new row;
  - legacy-only `A`, update to `B`, undo (row back to `A`, kind `reconciled`), redo (row `B`), without a reconcile call;
  - name-only update, promotion, undo of the update → promotion kept;
  - a profile save that resends an unchanged `primaryEmail`, a later promotion, then undo and redo of the save → the promotion is kept;
  - create with `primaryEmail` → undo → redo restores the parent and its row with original IDs;
  - create-undo → 409 after a later contact point;
  - parent delete + undo restores every row with original IDs, including more than 50 rows and soft-deleted rows seeded through `withClient`;
  - parent delete, undo, a new contact point, redo → 409 and nothing deleted;
  - a legacy-only parent: delete, undo, redo succeeds; delete, undo, reconcile, redo → 409; delete, undo, a raw-SQL change of `primary_email`, redo → 409 and nothing deleted;
  - a person delete logged before this release (no contact data), undone by a user holding audit undo features but no customers features, succeeds as today; a delete log carrying contact points, undone by the same user, returns 404 with nothing restored.
- **Legacy bridge.**
  - Create via `POST /api/customers/people|companies` with `primaryEmail`/`primaryPhone` creates primary rows.
  - A profile save resending the unchanged projection on a legacy-only record changes no row and leaves the kind `required`.
  - `primaryEmail: null` soft-deletes the primary and keeps secondaries.
  - A legacy overwrite keeps the row ID.
  - Selecting an existing matching point keeps its own health.
  - A case/whitespace-only edit preserves a seeded `bounced` status, timestamp and source; a different destination resets them.
  - A parent delete through raw SQL, simulating an older instance, removes its contact rows through the cascade.
- **Dictionaries.**
  - Entries created through `/api/customers/dictionaries/person_contact_types` and `company_contact_types` appear in `type-options` for the matching kind only.
  - `type-options` pages, searches with `q`, and resolves an inherited entry beyond the first page.
  - A chain without entries returns the virtual defaults. A contact-point write with a default token, by a user who edits people only in a leaf organization, succeeds and creates no dictionary entry or kind setting in any organization.
  - The first entry an administrator creates in an empty chain materializes the defaults plus that entry at that organization only; ancestor and sibling organizations are unchanged. Creating a default token first returns 201 with the materialized row.
  - Undo of that first create returns the chain to virtual defaults; after an administrator edits a materialized default, the undo returns 409 and changes nothing; redo re-creates the same IDs.
  - Deleting every entry of a chain brings back the virtual defaults; a descendant whose own list is empty inherits an ancestor's entries.
  - `PATCH /api/customers/dictionaries/kind-settings` with either stored kind name returns 200 as before, and the setting does not change `type-options`.
- **Audit.** Fixtures: `A` the original primary, `B` a value promoted over it (so `A` becomes a secondary), `C` a secondary that is never primary, and seeded delivery provenance. After the promotion, a reconciliation and a bridged person update, read with an audit-only reader (audit features, no customers features) and with an administrator, through both the audit list and the export routes:
  - `A` and `B` appear only as the projection field's before and after values of the entries that moved the projection, the disclosure a profile-form save of the same change already makes to the same readers;
  - `C` and the provenance appear in no response;
  - the person and company changelogs queried with `includeRelated` list the contact-point and reconcile entries.
- **Storage.** The encryption map row for `customers:customer_contact_point` exists after migration.

**UI** (`TC-CRM-7700-contact-points-ui.spec.ts`):
- add, edit, and make primary from page 2, where the confirmation names both destinations;
- delete a primary without fallback;
- **Manage** on a legacy-only record reconciles and shows the stored row;
- Add on a required kind: the kind is chosen in the dialog, and reconciliation runs on submit;
- editing a row whose value a reconciliation replaced stops with the changed notice and opens no dialog;
- with the "all organizations" selection on a record the grant excludes, no request reaches the contact-points route or any of its subpaths, including `type-options` and `reconcile`;
- a view-only user sees no write actions and triggers no reconcile request;
- with an allowed organization other than the home organization selected, a record in that organization is editable; with the "all organizations" selection a restricted grant is narrowed to the home organization, so that record is not found, as on the parent's detail read;
- Add as primary on a required kind while another user replaces the primary through the API: the dialog stays open with its values and the "review and submit again" notice naming the new primary; a second submit succeeds and demotes that primary;
- a write answered with `CONTACT_POINT_RECONCILIATION_REQUIRED` after a raw-SQL projection change reconciles once and shows the notice with the dialog values kept;
- keyboard submit/cancel, the empty state, and a stale-row conflict (with `record_locks` present, the test turns record locking off for its own run so it checks the shared banner);
- two tabs promoting different rows → the second gets the conflict;
- a dirty profile draft is kept after a promotion with the notice, and the later save surfaces the conflict; a secondary edit while another user renames the record shows no notice;
- a dirty profile draft on a legacy-only record, then adding a secondary point (which reconciles first): the draft is kept, no notice appears, and the profile save succeeds;
- searching the type select;
- managing both contact-type sections in dictionary settings, including the built-in-types hint, with the contact-type kinds absent from both tag dialogs.

When the enterprise `record_locks` module is enabled, `TC-CRM-7700-contact-points-locks.spec.ts` runs with separate fixtures per strategy, saving and restoring the lock settings:
- **Pessimistic:** another user's lock on a contact point makes a PUT of that row return 423 `record_locked` and change nothing; the lock holder's PUT succeeds.
- **Optimistic:** user B opens the row (acquiring the lock and base), user A saves an edit to it, and B's PUT with B's base returns 409 `record_lock_conflict` — not the OSS `optimistic_lock_conflict`, because B's version header is sent as fresh for this step. B's "Keep my changes" retry, carrying the verified conflict ID and the version B loaded, returns 200. A further edit by A after the resolution makes B's retry fail again. Another editor's presence without a conflicting write lets B's PUT succeed.
- **Profile saves:** a "Keep my changes" retry of a person and of a company profile save that carries `primaryEmail` succeeds (the bridge adds no version check of its own).
- **Dialog:** in `TC-CRM-7700-contact-points-ui.spec.ts`, a stale edit in the contact-point dialog opens the record-lock conflict dialog before any write; "Keep editing" keeps the draft and sends nothing, and "Keep my changes" sends one PUT with `x-om-record-lock-resolution: accept_mine` that saves the draft.
- **Decision 6:** a promotion while another user holds a lock on the person succeeds, and that user's next profile save returns the shared `optimistic_lock_conflict`; a promotion while another user holds a pessimistic lock on the former primary row succeeds, demotes it, and runs no callback for that row.

The spec is skipped otherwise.

**Unit tests** cover what HTTP cannot reach deterministically:
- canonicalization, spelling and projection identity, including the formatted legacy phone;
- every reconciliation state, `isKindReconciled`, `planReconciliation`, and the parent version touch only when rows change;
- `planContactPointMutation` for every operation, including the affected rows;
- the limit on the resulting live set, including the promotion swap at capacity;
- tombstone retention, with no event on purge;
- the guard pass:
  - a rejection with a custom status;
  - a `modifiedPayload` re-parsed with `id` pinned for `PUT`/`DELETE` and `entityId` and `kind` for `POST`;
  - every after-success callback run after commit, with the created ID on create, and none after a rollback;
  - the `DELETE` payload built from the query;
  - the reconcile pass's resource kind, a rewrite that narrows `kinds`, and a rewrite to an empty or wider `kinds` refused with `CONTACT_POINT_TARGET_MISMATCH`;
- the route binding: an interceptor that retargets `id`, `entityId` or `kind` gets 409 `CONTACT_POINT_TARGET_MISMATCH` with nothing written; a target edited between the guard pass and the lock gets the shared 409; an interceptor that rewrites `value` or `isPrimary` is re-validated by the command; an interceptor rejection returns its status and body;
- transactions: a failure injected while encrypting and while persisting the action log rolls back the parent projection, the contact rows and the replay state, and emits no event or callback; an injected failure during atomic undo leaves the log claimable and the rows unchanged;
- decision 6: a `customers.contact_point` guard is not consulted by the bridge, by reconciliation or for a demoted former primary, and a parent guard is not consulted by contact-point or reconcile writes;
- versions against PostgreSQL through real flushes (`encryptedRoundTrip.pg.test.ts`, gated on `OM_PG_INTEGRATION=1`): with the stored parent token ahead of the clock, two promotions advance it by exactly 1 ms each, the stored `updated_at` equals each returned token, and the earlier token is refused with 409;
- the migration rollback against PostgreSQL: an empty table with a dependent view is kept until the view is dropped;
- the section dialog: after a late reconciliation that demotes the edited row, the kept values are resubmitted with the reloaded row version; a gone or changed row, or a 404, closes the dialog with the changed-row notice; a 404 or a guard rejection after a confirmed delete ends the action without another confirmation;
- versions: `entityUpdatedAt` through `assertOptimisticLock` without header fallback; optimistic locking disabled for the parent kind; a resource allowlist; with a fixed clock, two child writes and two parent transitions (a promotion and a reconciliation, and two competing promotions) within one millisecond produce strictly increasing tokens;
- the primary-index violation mapped by constraint name to 500 `CONTACT_POINT_PRIMARY_INVARIANT` with telemetry and no retry;
- command authorization for direct invocation and undo replay (view and manage, organization scope as for parent updates), with denial mapped to 404; direct dispatch with a scope of A and B reaching a record in B; a system actor without a tenant or organization scope, an explicitly empty scope, and a context with neither scope nor current organization, each denied with `OM_ENFORCE_ORG_SCOPE_STRICT` off;
- encryption policy: under `reject` an unavailable key fails a create, a bridged person update and the action-log write with 503 and commits nothing; under `plaintext` the same create and bridged update succeed and store plaintext, and a path that must decrypt an existing encrypted row still returns 503;
- the lock order for companies, invariant re-validation and the limit on undo/redo, and the reconciled precondition scoped to child commands: undo and redo of a pre-release person update log and delete-redo of a pre-release delete log on legacy-only records;
- the recorded projection delta: an overlapping name-only update and promotion followed by undo, and the ownership rule for historical logs;
- bridge classification under the lock with a promotion between the route check and the lock; the bridge calls no command-level version check; the person path's lock order (row lock before any other lock) and concurrent person updates and promotions completing without deadlock, alongside the company hierarchy-then-row order;
- the replay sibling-set checks for parent update undo and redo, and redo's plan equality with the logged transitions;
- delete-undo of a log without contact data;
- absent-parent restore with revoked permission and a competing restore leaving no partial rows;
- event emission by live-set transition for the bridge, reconcile, parent delete, undo/redo and restore paths: delete-undo and create-redo with live and soft-deleted rows emit `created` for the live rows only, and the emitted IDs are asserted;
- contact points are absent from `commands/entityChildren.ts` `indexedChildren`;
- storage failures: under the default policy an unavailable key on read, write, bridge, reconciliation and undo returns 503 and commits nothing; an unreadable row returns 500 only on the paths that need it (see Encryption);
- log contents: values only in the payload, value-free snapshots and changes, projection fields only on a projection change, and the parent linkage;
- type defaults: virtual defaults and their label keys, validation in both chain states, first-entry materialization at the entry's organization only under the lock, a first entry that is itself a default token, two concurrent first entries, undo and redo of the first entry with their fences, an emptied chain, and kind settings ignored;
- the migration: a unit test asserts its `up()` contains `buildEncryptionMapBackfillSql` output for the contact-point map and its `down()` drops only the table, and only when it is empty. A PostgreSQL boundary test modelled on `Migration20261030195138_customers.integration.test.ts` starts from the pre-release schema with existing tenant maps and customers rows, runs `up`, and checks that the map is installed once per encrypting scope and that existing rows are unchanged. It then inserts a contact point and checks that `down` refuses with the table and row intact, deletes the row, runs `down`, and checks that the table is gone and the maps remain;
- an encrypted round trip with the tenant encryption service, asserting the persisted `value` is ciphertext;
- both lock-coverage registries;
- component tests for the section and dialog.

The cross-spec permission/sender regression remains owned by the permission capability.

## Final Compliance Report — 2026-10-22 (revised 2026-12-08)

| Rule source | Design result |
|---|---|
| Root, core, customers, shared AGENTS | Scoped child ownership; no cross-module ORM; one `runRouteMutationGuards` pass for the addressed resource, bound to the locked write, with cascades recorded as maintainer decision 6; route-owned transactions so writes and action logs commit together; `atomicReplay` undo/redo; command-level parent-kind authorization with trusted tenant and organization predicates; planning under the parent lock; version- and content-fenced undo/redo; lock coverage registries. The customers `makeCrudRoute`, indexer and custom-field exceptions, the live limit and the tombstone purge are **pending maintainer decisions**, not assumed. |
| Core encryption and cache/events guides | Explicit PII map with migration backfill; the platform's unavailable-key policy (503 under `reject`) and a fail-closed 500 for unreadable rows; values only in encrypted undo payloads; `cacheAliases` and scoped after-commit effects with telemetry; typed events by live-set transition in `events.ts` on every write path; no plaintext cache, index or digest copy. |
| UI/backend guides and DS rules | `CrudForm` dialog, `DataTable`, page-level guarded mutations, feature-gated write actions, parent token on every ordinary mutation, draft-preserving refresh driven by `projectionChanged`, i18n in all five locales and accessibility. |
| BACKWARD_COMPATIBILITY.md | Additive schema, routes, events, command IDs and collision-free dictionary kinds; kind-settings contracts unchanged; primary read/write bridges that never refuse a valid legacy write for policy reasons and keep the parent's optimistic-lock and "Keep my changes" behaviour; retained columns and unchanged consumers; legacy `null` documented; unchanged replay authorization for historical delete logs; §9 encryption-unavailable behaviour including the `plaintext` policy; application-only rollback with a refusing `down()`, cascade and a maintainer decision for mixed-version loss. |
| Umbrella spec | Same atomic child/primary projection; recorded deviations for lazy reconciliation, virtual type defaults, non-deprecated primary fields and the separate matching spec, each listed as a maintainer decision. |
| QA and spec guides | Every API and key UI path has same-change integration coverage; unit tests cover the remainder. |

### Optional translation search contract for provider review

The optional third argument to `registerTranslationOverlayPlugin` is a trusted server-side `TranslationSearchSource`. It returns a parameterized PostgreSQL SELECT and positional bindings for a single registered text field and locale. It must return at most one row per `(entity_id text, organization_id uuid)` with `translated text` in the supplied tenant and organization set. Providers must bind input values, enforce their overlay field permissions and return only strings. Registration replaces the entire plugin, including this capability.

The contact-type query joins that relation on both ID and owner in the same repeatable-read snapshot. PostgreSQL computes the exact total and returns at most one page of labels, even for an offset past the last match. One source call and zero per-row overlay calls are required per search. Database work still scales with candidate count. Existing two-argument plugins retain the cursor path and exact totals, with no bound on cumulative overlay work. No HTTP changes or provider sign-off are implied.

## Changelog

- 2026-10-22: Initial autonomous design for issue #7700; separated contact points from contact-permission policy.
- 2026-10-25: Preserve delivery health/provenance for canonical-equivalent child and legacy-primary edits; require cross-spec bounce/grant/sender regression coverage.
- 2026-12-08: Implementation grounding against `main` `639c65c49a`: hand-written routes with parent-kind ACL; no query index for children; built-in dictionary kinds; no 428 (shared optimistic-lock contract); parent version bumped and checked only on projection change; helper-computed `v2:` digests with org/kind context (moved to the matching spec in round 4); encryption-map backfill migration; explicit parent delete/undo integration; detail-tab UI.
- 2026-12-08 (spec council round 1): replaced the upgrade-action backfill and receipt table with lazy reconciliation and a primary summary; dropped `previousPrimary`; `runRouteMutationGuards`; uniform-403/indistinguishable-404 access; full parent side effects on projection change; version-fenced undo; 50-row limit; deterministic ordering; 400/422/409 split; dictionary inheritance; draft-preserving refresh; `events.ts`, RLS generator, five locales and expanded coverage. Shared-address precedence, the two digest families, the digest maintenance command and the Data Exit denylist change moved to the matching spec in round 4.
- 2026-12-08 (spec council round 2): reconcile before the legacy scalar phase; parent guards and command-level parent-kind authorization; invariant re-validation on undo/redo; `cacheAliases`; canonical E.164 phone values via the shared validator; spelling ownership; optional `entityUpdatedAt`; seeding design of #11868; `ensureContactProjectionMaterialized` for dependents; expanded coverage.
- 2026-12-08 (spec council round 3):
  - **Writes and reconciliation:** ordinary writes no longer reconcile. They require a reconciled kind (409 `CONTACT_POINT_RECONCILIATION_REQUIRED`), and a separate non-undoable reconcile command and route materialize it. `target: 'primary'`, the pre-reconciliation version check and the not-yet-saved sentinel are dropped.
  - **Reconciliation and legacy `null`:** reconciliation applies bridge semantics, so out-of-band overwrites update in place and out-of-band clears soft-delete. Legacy `null` now soft-deletes the destination.
  - **Guards and binding:** one projection planner for route and command; parent guards get derived headers and the actual projection delta; `approvedProjection` binds approval under the lock; command-level denials map to 404.
  - **Projection and spelling:** the projection is rewritten only by primary-affecting operations; a `legacy_unparsed` person email uses its value.
  - **Locks:** refresh on lock; company hierarchy lock first; company update-undo row lock.
  - **Undo and redo:** fences on projection strings instead of the parent version; full-content redo fence; parent update replay derives changed fields from logged snapshots; absent-parent restore with a primary-key claim.
  - **Limits:** defined for bridge, replay and restore paths.
  - **Phones:** first digit 1–9 and nonempty.
  - **Reads:** GET reports `reconciliation` with effective primaries; type options are paged and searchable with exact write validation.
  - **Dictionaries:** collision-free dotted stored kinds; lazy type seeding for tenants without upgrade actions; dictionary-entry commands share the seed lock.
  - **Matching** (moved to the matching spec in round 4): pepper fingerprints and a parent coverage index; unreadable candidates make an address indeterminate; batched lookups; per-message ownership checks; ingestion-level tests.
  - **Rollout:** `on delete cascade` for mixed-version deletes.
  - **Housekeeping:** lock coverage registries; guard error envelope; the UI always sends `entityUpdatedAt` and only changed fields; corrected RLS and company-undo grounding rows; maintainer decisions listed instead of assumed.
- 2026-12-08 (spec council round 4):
  - **Scope:** secondary-address matching moved to [CRM contact-point matching](2026-12-08-crm-contact-point-matching.md), with the digest columns and indexes, the parent coverage index, the digest maintenance command, consumer changes and the Data Exit change (Q8).
  - **Guards and approval:** child guards for every affected row and each reconcile action; a parent pass without record-lock or child headers; 422 for plan-changing guard rewrites; the full plan bound to the request and compared under the lock; explicit `entityUpdatedAt` comparison. All superseded in round 5.
  - **Access:** mutations need view and manage for the parent kind and bind to one write organization (superseded in round 5); audit reads redact contact values (superseded in round 5).
  - **Limit:** counts non-primary rows only, so the bridge and reconciliation never refuse.
  - **Undo and redo:** inline reconciliation logged separately and never reverted; redo strips unchanged projection keys and the bridge ignores them; delete-redo requires the logged child set; limit violations in replay return 409.
  - **Logs, events and API:** reconcile logs use their own resource kind and carry no `x-om-operation`; events on every write path; `DELETE` takes its ID in the query; `primaries` is a defined union; the reconciled kinds are passed to the ordering query; a promoted row keeps its health.
  - **Dictionaries:** entry commands write the marker under the seed lock; upsert semantics; kind-settings rejects the reserved kinds; the kinds join `DICTIONARY_KINDS`. Marker and rejection superseded in round 5.
  - **Rollout:** mixed-version delete-undo is a maintainer decision.
- 2026-12-08 (spec council round 5):
  - **Guards:** one guard pass per request for the addressed resource, with all its after-success callbacks; cascaded rows and the projection are covered by maintainer decision 6. Per-row guard passes, the parent pass, the approved-plan binding and `CONTACT_POINT_GUARD_REWRITE_UNSUPPORTED` are removed, which also removes the false 409 on make-primary. The reconcile route guards the record.
  - **Organization:** writes follow the parent's own update rule (`ensureOrganizationScope`) instead of a single write organization.
  - **Versions:** `entityUpdatedAt` asserted through `assertOptimisticLock`; every effective-primary transition, including a reconciliation that changes rows, advances the parent version; responses carry `projectionChanged`.
  - **Audit:** values, provenance and replay data only in the encrypted undo payload; value-free snapshots; parent linkage on child and reconcile logs; no redaction-provider change.
  - **Dictionaries:** virtual type defaults with first-entry materialization by administrators; no seeding, marker or kind-settings change.
  - **Storage and history:** 503 for an unavailable key, 500 `CONTACT_POINT_UNREADABLE` for unreadable rows; tombstone retention of 50 per kind and an all-row index.
  - **Replay:** projection deltas recorded under the lock with an ownership rule for historical logs; the reconciled precondition scoped to child commands; whole-parent replay of legacy-only parents; bridge keys classified under the lock.
  - **Reads and UI:** GET in one repeatable-read snapshot; labels for off-page primaries; `ChangedPoint` with `deletedAt` and `change`; kind chosen before reconciling on Add; re-validation of the selected row after reconciliation; feature-gated write actions.
  - **Decisions:** mixed-version loss covers old-instance deletes; decisions added for cascade authorization, no backfill, non-deprecated primary fields and the matching split.
- 2026-12-08 (spec council round 6):
  - **Transactions:** contact-point and reconcile routes own the write transaction, so the write and its action log commit together; undo and redo are `atomicReplay` handlers; events, side effects and after-success callbacks follow the commit.
  - **Guards and versions:** the route binds the guarded target identity, operation and observed version through `beforeTransactionalWrite` (409 `CONTACT_POINT_TARGET_MISMATCH` for retargeting rewrites); commands and the legacy bridge no longer compare client version headers, so verified "Keep my changes" retries succeed; versions advance monotonically at millisecond precision; primary-index violations return 500 `CONTACT_POINT_PRIMARY_INVARIANT`.
  - **Scope:** commands require a trusted tenant and organization context and never take the unscoped allow branch; routes resolve parents within the detail-read `filterIds`; an explicitly empty scope is 404.
  - **Storage:** the platform's `OM_ENCRYPTION_UNAVAILABLE_POLICY` applies, including `plaintext`; unreadable-row failures limited to the rows an operation needs; `down()` refuses a populated table and rollback is application-only.
  - **Replay:** a second undo after redo fences on the redo's log; parent update undo and redo validate the resulting sibling set and redo reproduces the logged transitions; delete-redo fences the projection strings; historical attribution documented; historical delete logs keep today's authorization; first dictionary entries undo their materialized defaults.
  - **Events and API:** events follow live-set transitions; `x-om-operation` on every undoable write; `PrimaryEntry` union published as such; GET filters combine with `entityId`; reconcile returns `previousEntityUpdatedAt` and `projection`.
  - **UI:** primary-changing actions bound to the primary the user saw; one automatic reconcile per submit with a dedicated notice; the page fast-forwards its own profile draft after a reconcile it triggered.
  - **Decisions and tests:** decisions 1b consequences, 1c custom fields, 6 consequences and fallback, 10 live limit and 11 tombstone purge; corrected audit, record-lock, index, scope, DELETE-token and storage-failure coverage.
- 2026-12-08 (implementation):
  - **Query index:** an excluded-entity-type registry in `query_index` keeps the full system-entity reindex, the batch writer and `query_index.upsert_one` from indexing contact-point rows; reindex refusals are logged with the reason.
  - **Organization scope:** the platform narrows a restricted grant's "all organizations" selection to the home organization, so the coverage expects the parent's detail-read 404 there and exercises cross-organization writes with the allowed organization selected. The feature gate now evaluates features in the organization resolved for feature checks, not the account organization, so a user whose grant excludes their account organization is no longer refused with 403 on a record the detail page shows. A user with an explicitly empty grant gets the uniform 403, as the detail read does.
  - **Email filter:** the `?email=` coverage applies where `primary_email` is stored in plaintext; with tenant encryption the platform's exact email list filter matches no record (pre-existing).

- 2026-12-08 (final code council round 1):
  - **Scope:** commands, absent-parent restore and the parent lock check the trusted organization scope before any lookup or lock, a system actor included; route access reads the parent identity before the feature check and the projection after it, in the identity's organization; authorization failures are reported to telemetry before the uniform 404.
  - **Restore and replay:** absent-parent restore requires a parent without contact rows and maps a primary-key collision to the replay 409; person create-redo restores custom fields inside the atomic flush; contact-row writes require a transaction lifetime when joining an ambient transaction.
  - **Dictionaries:** contact-type entry commands require `customers.settings.manage`; redo re-inserts materialized defaults only when the log recorded them; duplicate renames return the translated duplicate error; type validation looks up only the submitted tokens plus a chain count.
  - **Routes and UI:** the reconcile binding compares against the approved, re-parsed kinds; 409 and 422 response schemas admit guard rejection bodies; trimming handles zero-width and Unicode whitespace in linear time; an unchanged row edit sends no write; the contact-type settings ignore stale loads and disable management after a failed load; a failed person refresh with a dirty draft flashes instead of replacing the page.
  - **Coverage:** an all-organizations UI case for a restricted grant; tombstone purge order derived from `(deleted_at, id)`; the warm-cache detail case asserts the cache-enabled runner; the record-locks case skips only when the module is absent.

- 2026-12-08 (final code council round 2):
  - **Restore and replay:** delete-undo and create-redo refuse a live parent even when the log holds no contact rows, and competing restores of a parent without contact rows return the replay 409; person and company update-undo reset custom fields inside the undo transaction, so a failure rolls back the projection, contact rows and events.
  - **Transactions and versions:** a nested contact write inside an ambient transaction registers its events with the outer lifetime only after its savepoint commits; an update that changes no field is a no-op without a version, event, log entry or `x-om-operation`; the parent version is written natively after the flush, which the spec now states instead of relying on an assigned value surviving the ORM hook.
  - **Types and rollback:** type validation and type options derive the dictionary key the same way, so entries with a missing normalized value are accepted; the migration rollback drops the empty table with `RESTRICT`.
  - **UI:** after a late reconciliation, an open edit reloads its target and resubmits the kept values with the reloaded row version, or closes with the changed-row notice when the row is gone or changed; a missing row after a confirmed delete or promotion ends the action and reloads the list; only a primary change reopens a confirmation; a failed parent reload on either detail page still applies the dirty draft's notice or version advance.
  - **Query index:** the excluded-type registry moved to `@open-mercato/shared/lib/entities/query-index-exclusions` (re-exported from `query_index/lib/excluded-entity-types`), and the CLI rebuild-all, reindex and purge sweeps and onboarding provisioning leave excluded types out, so a full reindex reports no refusal for contact points; a request naming the type still gets the explicit refusal.
  - **Contracts and coverage:** the 423 schema admits `record_locked`; German and Spanish use one term for contact points; side-effect failure reporting never throws; the dependent-capability clause in the permissions spec requires the parent side effects and `cacheAliases`; coverage adds a real-flush version test, a dependent-view rollback, the encryption map, no-op updates, the full 51-tombstone ordering and every contact-points subpath in the all-organizations UI case.

- 2026-12-08 (final code council round 3):
  - **Restore and replay:** company update undo reads the profile again after the parent lock, so a delete that commits in between recreates both rows; an update undo onto a deleted parent returns the replay 409 when its log records bridged contact rows; person delete undo restores interaction and person custom fields inside its transaction, so a failure rolls back the person and its contacts and a retry succeeds.
  - **Writes:** resending an unchanged `legacy_unparsed` value keeps its state instead of failing validation; a target purged before the route binding gets the uniform 404 instead of a 409 that reports no newer version; when retention purges a row the same write deleted, the deletion event carries the tombstone version and the log omits the purged state.
  - **Types and transactions:** type validation re-reads the stored keys of an ancestor spelling, so a nearer organization's entry shadows it as in the options list; a nested parent contact write refuses a transaction that hands back the outer manager instead of a savepoint.
  - **UI:** after a reconciliation or write whose list refresh failed, the next submit or row action reloads the list before it writes, so a changed primary shows the review notice.
  - **Contracts and coverage:** `UPGRADE_NOTES.md` scopes audit atomicity to the routes and atomic replay; the all-organizations UI case runs with and without the record's organization in the grant; the index privacy case runs the CLI's all-entity reindex for the fixture scope; the UI helper states the expected `x-om-operation` per PUT.

- 2026-12-09 (final code council round 4):
  - **Authorization and locks:** commands lock the parent's access columns, authorize, and only then read its encrypted projections, so an unauthorized direct call or replay gets the uniform 404 even with an unavailable key; company update undo takes the hierarchy lock before the row lock whenever it restores a parent.
  - **Retention and replay:** a tombstone that retention purges in the same delete, delete redo or legacy primary clear is omitted from the log's after state, and undo of that write returns 409; the soft-deleted-row 409 reports the deletion version as current.
  - **Transactions and types:** a parent contact transaction registers its lifetime on the transactional manager it hands to the work callback, so a nested call through that manager joins as a savepoint; type validation reads the dictionary chain once with nearest-organization deduplication and no separate count; explicit reconciliation audits the plan it applied instead of reading the live rows twice; the parent version reads the clock after the flush.
  - **UI:** a parent reconciliation sent from an edit dialog drops the edited row's lock header; a primary change counts as reviewed only once its notice reaches the user; row actions confirm and write the refreshed row and stop with the changed-row notice when its value changed; the section's error state offers a retry and keeps the last list after a failed refresh.
  - **Contracts and coverage:** the remaining company and person command errors are translated; the permissions spec registers child events and parent side effects inside the owning transaction with its manager; the UI suite polls for write order; new and corrected cases cover the deletion-version 409, materialized defaults beside an inherited entry, nested savepoints at both levels and an arity-independent reserved-kind check.
- 2026-12-09 (final code council round 5): the API Contracts type-options bullet now states the shipped write-validation rule (whole chain read once, nearest-organization deduplication, defaults only for an empty chain); a company deleted between the update lookup and its projection lock returns the translated not-found; the mobile person detail keeps one person form mounted, hidden behind the activity zone, and a page test covers it.
- 2026-12-09 (final code council round 6): undo of a person edit that changed the company again returns the employment-changed 409 when the locked person row is soft-deleted; person not-found and profile-not-found errors on the update, create-redo and delete paths are translated; the list route looks up only non-empty type tokens; contact-point failure telemetry adds a bounded error name and database or system code and never the message; tombstone retention returns 409 and rolls back when its delete removes fewer rows than it selected. A test pins that the dictionary schema refuses create-only for contact-type kinds, so first-entry default seeding never meets it, and another that bulk event suppression alone still indexes the parent.
- 2026-12-09 (final code council round 7): request schemas cap the raw contact value at 1,024 characters (`CONTACT_POINT_VALUE_INPUT_MAX_LENGTH`), while the 320 and 50 limits stay command-side 422s; the contact-points section maps a `reconciliation-required` failure that reaches its error handler to the reconciliation message instead of the generic save error; a section test pins one reconciliation per confirmed row-action attempt.
- 2026-12-09 (PR #12033 review):
  - **Privacy export (merge of `main` with #11885):** the customers privacy declaration claims `customer_contact_points`. The subject count and export for a person include a `contact_points` section with every row, tombstones included because they still hold the value. Normalized values and hashes are left out. The subject lookup still matches primary fields only (decision 9); `2026-12-08-crm-contact-point-matching.md` lists it as a consumer.
  - **Record-lock UI:** CI enables the enterprise modules, where `record_locks` covers every resource by default and catches a stale contact-point edit before the write. The stale-row UI test now turns record locking off to check the shared banner, and a separate test covers the record-lock dialog. TC-CRM-5629 now opens the planned activity by its row button: its text locator could match the composer's week preview, which has no click handler.
  - **CI and routes:** the section's pagination forwards `totalIsCapped: false` (the count is exact); the contact-point routes use the auth the dispatcher already resolved and authenticate the request themselves when the context carries no auth (an in-process caller such as the AI API operation runner passes only `{ params }` and attaches a trusted auth context to the request); the route's parent-kind feature check uses the cached RBAC check, leaving the uncached check to the command under the lock, which removes one ACL load per request (statement counts in the PR description).
  - **Search tokens:** backfill, rekey and cutover skip query-index-excluded entity types, so `customers:customer_contact_point` gets no tokens, and refuse an explicit excluded `entityType`.
  - **Types:** stored contact-type labels in type options and `typeEntry.label` go through the dictionary translation overlay; write validation still compares stored values.
  - **Restore:** company create redo and delete undo lock the company row before the restorability check, after the hierarchy lock when the snapshot has a parent.
  - **UI:** the pages pass their parent version to the section, which reloads when it moves (no false 409 after a profile save); a row-action conflict marks the list stale and refreshes only the section; a dialog conflict reloads and re-targets the edited row and is no longer surfaced again by the section; the section logic moved into `useContactPointsController` so both files stay under 300 lines; the dialog's unused notice prop is gone.
  - **Dictionaries:** dictionary replay conflicts use their own translated message and the dictionary 403 is translated.
- 2026-12-09 (PR #12033 browser QA):
  - **Edit dialog Type:** in edit mode Type is the first field, so `CrudForm` autofocuses it, and the shared `ComboboxInput` deliberately does not open its list on autofocus; a click on the already-focused field fired no focus event, so the list never opened. `ComboboxInput` now opens on a click when its list is closed, sharing the focus path (`packages/ui`), which fixes every autofocused combobox.
  - **Duplicate value:** a duplicate is reported as a field error on Value, so it shows inline under the field instead of also as a toast. The "review and submit again" notice stays form-level and keeps the standard `CrudForm` surface for a rejected submit (inline plus toast), since it concerns no single field.
  - **Value column:** the Value column is up to 320px wide before it truncates (tooltip unchanged).
- 2026-12-15: Updated the inventory and generator paths after #12650 moved table discovery to Shared. Contact points retain deferred RLS enrollment.

## 📋 Implementation Plan

1. Entity, validators, migration and snapshot (including the encryption backfill SQL, the three indexes and the refusing `down()`), constants and canonicalization; unit tests. Run `yarn db:generate` again as a no-op check. The RLS inventory is regenerated by the host after `yarn build:packages`, never by a worker or by hand.
2. `lib/contactPoints` planner, lock, access, reconciliation, projection, versions, retention, serialization, value-free snapshots, errors and events; `commands/contactPoints.ts` (create, update, delete, reconcile) with trusted scope, authorization, the binding call, planning under the lock, `atomicReplay` undo/redo and `cacheAliases`; the optimistic-lock reader and both lock-coverage registries (no change to `optimistic-lock-command-coverage.test.ts`); unit tests.
3. Bridge for person/company create/update with classification under the lock and recorded projection deltas, and their undo/redo with sibling-set and plan checks; parent delete, delete-undo, delete-redo, create-undo and create-redo with the absent-parent restore; unit tests for both parent kinds.
4. Routes with OpenAPI, the guard pass, the route-owned transaction and the target binding; reconcile and type-options routes; dictionary kinds, ancestor resolution, settings sections, tag-dialog exclusion, first-entry materialization and its undo/redo in the dictionary-entry commands; unit tests.
5. Detail-tab UI with i18n in all five locales; component tests.
6. `UPGRADE_NOTES.md`; API, UI and record-lock integration tests; full validation gate.

- 2026-12-17 — Proposed optional translation search source. PostgreSQL coverage checks 1,200 candidates, inherited and shadowed labels, scope isolation, denied fields, blank fallback, exact totals and aggregate provider calls alongside the legacy overlay case.
