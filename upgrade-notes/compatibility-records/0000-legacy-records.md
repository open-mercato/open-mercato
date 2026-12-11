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

[Command interceptor HTTP status](../../.ai/specs/2026-08-06-command-interceptor-http-status.md) lets a deliberate rejection carry its HTTP status and body.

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

[Registry listener spec](../../.ai/specs/2026-08-12-module-registry-registration-listeners.md) adds a public subscription to the module registry so a cache derived from the module list can drop what it built from an incomplete one ([#5103](https://github.com/open-mercato/open-mercato/issues/5103)). **All changes are additive** and pass the contract-surface checks in `BACKWARD_COMPATIBILITY.md`:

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

[Start-control spec](../../.ai/specs/2026-09-02-data-sync-adapter-start-controls.md) lets a `DataSyncAdapter` declare, per entity type, which of the Data Sync dashboard's manual-start controls apply, so the dashboard stops offering controls that cannot mean anything for the selected entity type. **All changes are additive** and pass the contract-surface checks in `BACKWARD_COMPATIBILITY.md`:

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

Spec: [Error-reporting spec](../../.ai/specs/2026-09-08-error-reporting-policy.md). Every change is additive; no existing path emits less than it did before.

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

[Retry/resume spec](../../.ai/specs/2026-09-16-data-sync-retry-resume-actions.md) splits the Data Sync dashboard's single overloaded "Retry" button into three named operator actions — **Retry** (labelled **Resume** on a cancelled run), **Retry from the beginning**, and **Run again** — and states, on the run detail page, where a retry would resume. **All changes are additive** and pass the contract-surface checks in `BACKWARD_COMPATIBILITY.md`:

ADDITIVE (§2/§4): `data_sync/lib/resume-point.ts` exports `resolveResumePoint`, `isRetryableRunStatus`, `ResumePoint` (`none` / `noCommittedBatch` / `resumes`) and `ResumePointRun`. Nothing is renamed, moved or re-exported. All other contract categories are unchanged, including database schema, snapshots and the vestigial `paused` status.

API (§7): `POST /api/data_sync/runs/[id]/retry` and `POST /api/data_sync/run` retain their fields, statuses and errors. The UI now sends the already-supported `fromBeginning: true` and reads existing `cursor` / `initialCursor` / `batchesCompleted` fields, returned by list/detail GET routes since 2026-08-12.

**Contract commitments:** `supportsStartControl('fullSync', entityType)` governs dashboard offers, never API acceptance ([existing contract](#data-sync-start-control-applicability-2026-09-02)). Retry's `fromBeginning: true` and run's `fullSync: true` both request a null start cursor and MUST behave identically. Adapter restrictions only hide the UI action; API clients retain the escape hatch. Tightening either endpoint requires §7 deprecation.

`ResumePoint` deliberately has no `fromBeginning` variant: retry resolves `previous.cursor ?? resolveStartCursor(...)`, whose fallback reads shared `sync_cursors` state absent from the run row. Even a run without committed batches may resume from an earlier run's cursor. `noCommittedBatch` MUST mean only "this run committed nothing", never a retry position. Only a future additive `retryStartCursor` field could supply that position; it remains out of scope.

**Migration path for existing adapters and clients**: none. The module is new, every endpoint is unchanged, and an adapter or API client that ignores all of this behaves exactly as before.

<a id="customers-quick-create-injection-spot-bridge-2026-09-16"></a>

### Customers Quick-Create Injection Spot Bridge (2026-09-16)

[Quick-create spec](../../.ai/specs/2026-09-16-customers-quick-create-injection-spot-bridge.md) binds the sales document form's Person/Company quick-create dialogs to the customers module's declared `crud-form:customers.person` / `…company` hosts. The dialogs previously had no `injectionSpotId`, so `CrudForm` auto-derived `crud-form:customers.customer_entity` (§6, FROZEN) there instead.

|Surface|Change|Classification|
|---|---|---|
|Widget Injection Spot IDs (§6)|`CrudForm` gains an additive `legacyInjectionSpotId?: string` prop. When set, its header/body/field widgets are dual-published alongside the primary `injectionSpotId`'s — `crud-form:customers.customer_entity` stays live on these two dialogs via the bridge, so nothing that already targets it stops rendering|✓ ADDITIVE (bridge, not a removal — see Deprecation Protocol steps 1–3)|
|Widget Injection Spot IDs (§6)|The two dialogs now also publish `crud-form:customers.person` / `…company` (previously published only by the person/company detail pages)|✓ ADDITIVE ("MAY add new spot IDs to new or existing pages")|
|Context passed to widgets at `crud-form:customers.person` / `…company`|These hosts' widgets now also mount with `operation: 'create'` and no `recordId` on the two quick-create dialogs, for the first time — previously always `operation: 'update'` with a concrete `recordId`|Disclosed in [the quick-create upgrade note](../versions/0.7.0-to-0.8.0.md#the-sales-document-quick-create-dialogs-publish-the-declared-customers-hosts-6017); not itself a contract surface change (§6 permits "new optional context fields", and `operation`/`recordId` were always part of the injection context shape)|
|Type definitions (§2)|New optional `CrudForm` prop `legacyInjectionSpotId?: string`|✓ ADDITIVE|

**Deprecation window.** `legacyInjectionSpotId` is scoped to these two call sites and intended for removal after at least one minor version (Deprecation Protocol step 1), tracked in the spec's Changelog and in `UPGRADE_NOTES.md`. No maintainer waiver was needed — nothing is removed by this change.

<a id="atomic-auth-command-replay-2026-10-04"></a>

### Atomic Auth Command Replay (2026-10-04)

[Auth replay spec](../../.ai/specs/2026-07-28-protected-roles-and-audit-seam.md) closes the auth undo/redo transaction, authorization, and membership-phantom gaps without changing existing command handlers by default.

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

[`.ai/specs/2026-10-08-arbitrary-precision-money-and-fx.md`](../../.ai/specs/2026-10-08-arbitrary-precision-money-and-fx.md) makes money and exchange-rate columns unconstrained `numeric` and moves money math to exact decimals (`@open-mercato/shared/lib/decimal`). Every `number` amount kept in a public contract stays and is filled with a float copy of a new `<field>Exact` decimal string.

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

[OAuth2 core spec](../../.ai/specs/2026-10-01-oauth2-grant-lifecycle-core.md) (parent: [OAuth2 app spec](../../.ai/specs/2026-09-27-app-spec-oauth2-grant-lifecycle.md) §10.1) adds a tenant-level OAuth2 grant core to `integrations` that no existing integration uses yet. **All changes are additive** except the reserved `__oauth_grant` suffix, an intentional security narrowing that no first-party integration or bundle id hits. Developer guide: `apps/docs/docs/framework/modules/integrations-oauth-grants.mdx`.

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

**Migration:** Accept 303 and follow `Location: /login` with GET. Revocation, cookie expiry, route URL/method, auth events and schema are unchanged. [Spec](../../.ai/specs/2026-11-05-logout-post-redirect.md#migration--backward-compatibility) · UPGRADE_NOTES.md.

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

**Action for enricher authors:** read the organization from `context.organizationId` per call, never cache it across `enrichMany` calls of one request, and treat `''` as "no organization" (`context.organizationId || null`). Do not assume one `enrichMany` call per request; keep per-call work batched so several organizations stay cheap. Enrichers that need the selected organization rather than the record's should take it from the record or from their own scope lookup. [Spec](../../.ai/specs/implemented/SPEC-041d-response-enrichers.md) · UPGRADE_NOTES.md.

<a id="kms-unavailable-policy-phase-2-2026-12-04"></a>

### KMS-Unavailable Policy Phase 2 (2026-12-04)

[#11616](https://github.com/open-mercato/open-mercato/pull/11616) implements Phase 2 of `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md`. It supersedes the classification of the 2026-11-25 "Encrypted custom field writes" entry in `BACKWARD_COMPATIBILITY.md`. Operator and module-author steps: [Tenant data encryption: no silent plaintext when no key is available](../unreleased/0000-bootstrap-from-0.10.0.md#kms-unavailable-phase2-policy).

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

**Migration**: follow the [guide](../unreleased/0000-bootstrap-from-0.10.0.md#kms-unavailable-phase2-policy). Installs that need the old write behaviour during the upgrade set `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` on every process.

<a id="kms-unavailable-policy-phase-3-2026-12-06"></a>

### KMS-Unavailable Policy Phase 3 (2026-12-06)

Phase 3 of `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md` ([#11800](https://github.com/open-mercato/open-mercato/pull/11800) Vault response classification, [#11799](https://github.com/open-mercato/open-mercato/pull/11799) raw writers through the encryption service, [#11803](https://github.com/open-mercato/open-mercato/pull/11803) strict write resolver, and the release PR). While Vault is configured (a non-empty `VAULT_ADDR`) no write is sealed with the env-derived key. Not an Emergency Security Exception: the bridge for the write default stays `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext`, which on Vault + fallback installs now stores plaintext during an outage instead of derived ciphertext (D63). Operator and module-author steps: [Tenant data encryption: no writes with the env fallback key while Vault is configured](../unreleased/0000-bootstrap-from-0.10.0.md#kms-unavailable-phase3-vault-writes).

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

**Migration**: follow the [guide](../unreleased/0000-bootstrap-from-0.10.0.md#kms-unavailable-phase3-vault-writes): check the token's `create` capability before upgrading, and choose `reject` or `plaintext` knowingly. Rollback restores derived writes; data written meanwhile stays readable and Vault keys created meanwhile stay preferred.
