# Backward Compatibility Contract

Every listed surface is a **public contract**. Changes MUST follow the deprecation protocol or block merge as **breaking changes**.

[p2]: upgrade-notes/compatibility-records/0000-legacy-records.md#kms-unavailable-policy-phase-2-2026-12-04
[p3]: upgrade-notes/compatibility-records/0000-legacy-records.md#kms-unavailable-policy-phase-3-2026-12-06

## Deprecation Protocol

1. **Never remove or rename** a public contract surface in a single release.
2. **Deprecate first**: add `@deprecated` JSDoc with migration guidance and `earliest-removal=X.Y.Z`.
3. **Provide a bridge**: re-export the old name/path, accept the old signature, or keep the old behavior alongside the new one for at least one minor version.
4. **Document in `upgrade-notes/unreleased/`** (see [`UPGRADE_NOTES.md`](UPGRADE_NOTES.md)): every deprecation and every removal must be listed with migration instructions.
5. **Spec requirement**: any PR that modifies a contract surface MUST reference a spec (in `.ai/specs/`) that includes a "Migration & Backward Compatibility" section.

### Emergency Security Exception

**Only steps 1–3** are waived when the removed contract surface *is itself* the vulnerability: retaining it alongside its replacement leaves the flaw exploitable throughout deprecation. Merely enabling insecure usage does not qualify; continued acceptance of the old shape must **be** the exploit.

All conditions below MUST hold; otherwise use the ordinary protocol. Only a core team member (`.github/core-team.json`) can grant it, even on their own PR.

1. **The qualifying condition is argued, not asserted.** The PR names the surface, the vulnerability, and why a bridge release would keep it reachable.
2. **Remove only what closes the hole.** No unrelated tightening, and **no vulnerable branch retained** through a partial bridge, flag, config toggle or opt-in.
3. **Steps 4 and 5 still apply in full.** An `upgrade-notes/unreleased/` fragment with both client *and* operator migration instructions, and a spec under `.ai/specs/` or `.ai/specs/enterprise/` with a "Migration & Backward Compatibility" section.
4. **A dated record file is added under `upgrade-notes/security-exceptions/{YYYY-MM-DD}-{kebab-case-slug}.md`** (with YAML frontmatter `surface`, `classification`, and optional `pr`, `waiver_by`, `spec`), recording the surface, its classification, the qualifying argument, the migration path, and the named core-team sign-off.
5. **A core team member signs off by name.** The PR carries the `security` label and that member's own comment or review acknowledging the waiver; no agent or automated review can supply it.

The upgrade note MUST plainly state what stops working, for whom, and how to migrate, including stored credentials or data becoming unusable or newly suspect. Disclosure compensates downstream authors for the absent bridge.

### Pre-GA Modules Exemption

Modules listed below as **Pre-GA** are temporarily exempt from deprecation protocol steps 1–3 and 5, backward-compatibility bridges, and named human waivers until GA is explicitly announced. Step 4 still applies: every change or removal of a contract surface MUST ship an `upgrade-notes/unreleased/` fragment.

- **`agent_orchestrator`** (`packages/enterprise/src/modules/agent_orchestrator/`, gated behind `OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true`): shipped since 0.8.0. Maintainer decision of 2026-12-13: no backward-compatibility guarantee until GA. Every contract surface this module owns, including its `@open-mercato/enterprise/modules/agent_orchestrator/**` import paths, may be changed or removed directly, without `@deprecated` bridges or waivers, but each such change MUST be recorded in an `upgrade-notes/unreleased/` fragment.
- **Boundaries that still apply:** other `packages/enterprise/package.json` entry points and shared/core OSS contract surfaces touched outside `agent_orchestrator` remain governed by this contract.
- **Ending the exemption:** promoting a module to GA removes its entry here and subjects subsequent changes to the standard deprecation protocol.

---

## Contract Surface Categories

### 1. Auto-Discovery File Conventions (FROZEN)

Existing auto-discovery filenames, expected exports and roles are immutable. New convention files may be added.

|Convention File|Required Export|Contract|
|---|---|---|
|`index.ts`|`metadata: ModuleInfo`|MUST NOT rename export or change `ModuleInfo` shape in a breaking way|
|`acl.ts`|`features: Array<{id,title,module}>`|MUST NOT change array item shape; may add optional fields|
|`setup.ts`|`setup: ModuleSetupConfig`|MUST NOT remove hooks (`onTenantCreated`, `seedDefaults`, `seedExamples`, `defaultRoleFeatures`); may add optional hooks|
|`runtime.ts`|`runtime: ModuleRuntime` (or default export)|MUST NOT change `ModuleRuntime` required members (`start`) or the `ModuleRuntimeContext` / `ModuleRuntimeHandle` shape; may add optional fields and additional `ModuleRuntimeRole` values|
|`ce.ts`|`entities: CustomEntitySpec[]`|MUST NOT change `CustomEntitySpec` required fields; may add optional fields|
|`search.ts`|`searchConfig: SearchModuleConfig`|MUST NOT change `SearchEntityConfig` required fields; may add optional fields|
|`events.ts`|`eventsConfig` via `createModuleEvents()`|MUST NOT change `EventDefinition` required fields (`id`, `label`); may add optional fields|
|`extension-points.ts`|`extensionPoints: ModuleExtensionPoints`|New additive convention; declared exact/pattern host IDs, aliases, fallbacks, family/capability semantics, and bound call-site meaning MUST NOT change incompatibly|
|`form-sections.ts`|`crudFormSections`, `crudFormExtensions` (either or both)|Server-only. `*.client.ts(x)` exports `crudFormSectionRuntime` with matching `id` and `roundTripId`.|
|`translations.ts`|`translatableFields`|MUST NOT change record shape|
|`notifications.ts`|`notificationTypes: NotificationTypeDefinition[]`|MUST NOT change required fields; may add optional fields|
|`notifications.client.ts`|—|MUST NOT change renderer props contract|
|`ai-agents.ts`|`aiAgents: AiAgentDefinition[]`|MUST NOT change `AiAgentDefinition` required fields; optional sibling exports `aiAgentOverrides` and `aiAgentExtensions` are stable|
|`ai-tools.ts`|`aiTools: AiToolDefinition[]`|MUST NOT change `AiToolDefinition` / inherited `McpToolDefinition` required fields; optional sibling export `aiToolOverrides` is stable|
|`di.ts`|`register(container)`|MUST NOT change function signature|
|`cli.ts`|default export|MUST NOT change expected signature|
|`data/entities.ts`|Entity class exports|See Database Schema rules below|
|`data/validators.ts`|Zod schema exports|MUST NOT remove or narrow existing schemas|
|`data/extensions.ts`|`extensions: EntityExtension[]`|MUST NOT change required fields (`base`, `extension`, `join`); may add optional fields|
|`widgets/injection-table.ts`|`ModuleInjectionTable`|MUST NOT change table type or spot ID resolution|
|`widgets/injection/*/widget.ts`|`InjectionWidgetModule`|MUST NOT change module shape or component props|
|`widgets/dashboard/*/widget.ts`|`DashboardWidgetModule`|MUST NOT change module shape or component props|

**Auto-discovery directory conventions** (FROZEN):

|Directory Pattern|Route Mapping|Contract|
|---|---|---|
|`frontend/<path>.tsx`|`/<path>`|MUST NOT change routing algorithm|
|`backend/<path>.tsx`|`/backend/<path>`|MUST NOT change routing algorithm|
|`api/<method>/<path>.ts`|`/api/<path>` by HTTP method|MUST NOT change dispatch logic|
|`subscribers/*.ts`|Event handler auto-registered|MUST NOT change metadata shape `{event, persistent?, id?}`|
|`workers/*.ts`|Queue worker auto-registered|MUST NOT change metadata shape `{queue, id?, concurrency?}`|

### 2. Type Definitions & Interfaces (STABLE)

Required fields MUST NOT be removed or narrowed. Optional fields may be added freely.

**Immutable required fields** (removing or renaming any is a breaking change):

- `Module`: `id`, `info`, `backendRoutes`, `frontendRoutes`, `apis`, `subscribers`, `workers`, `setup`
- `ModuleInfo`: `name` (all fields are optional today — keep them optional)
- `PageMetadata`: all fields remain optional; MUST NOT remove any existing field
- `ModuleSetupConfig`: `onTenantCreated`, `seedDefaults`, `seedExamples`, `defaultRoleFeatures` — MUST NOT remove
- `EventDefinition`: `id`, `label` — MUST NOT remove; `category`, `module`, `entity`, `description` — MUST NOT remove
- `EventPayload`: `id`, `tenantId`, `organizationId` — MUST NOT remove
- `EntityExtension`: `base`, `extension`, `join` — MUST NOT remove
- `ModuleExtensionPoints`: `moduleId`, `hosts` — MUST NOT remove; host declaration discriminants and exact/pattern address semantics are STABLE, and new optional metadata/capabilities may be added
- `ModuleExtensionSurfaceFacts`: `hosts`, `contributions`, `unresolved` — MUST NOT remove; host IDs/patterns, contribution identities/targets, resolution classes, activation/phases/operations, scope contracts, round-trip IDs, override identities, and sanitized unresolved provenance MUST retain their meaning
- `CustomFieldDefinition`: `key`, `kind` — MUST NOT remove; all other fields remain optional
- `CustomEntitySpec`: `id` — MUST NOT remove
- `InjectionWidgetMetadata`: `id`, `title` — MUST NOT remove
- `InjectionWidgetComponentProps`: `context`, `data`, `onDataChange`, `disabled` — MUST NOT remove
- `WidgetInjectionEventHandlers`: all existing handler names (`onLoad`, `onBeforeSave`, `onSave`, `onAfterSave`, `onBeforeDelete`, `onDelete`, `onAfterDelete`, `onDeleteError`) — MUST NOT remove or change signatures
- `SearchModuleConfig.entities` and `SearchEntityConfig.entityId` stay required. Optional, fail-closed `filterResults`, `SearchOptions.viewer`, and `aclFeaturesMode` (`all` default, `any` requires `filterResults`) are additive.
- `NotificationTypeDefinition`: `type`, `module`, `titleKey`, `icon`, `severity`, `actions` — MUST NOT remove
- `DashboardWidgetMetadata`: `id`, `title` — MUST NOT remove
- `DashboardWidgetComponentProps`: `mode`, `layout`, `settings`, `context`, `onSettingsChange`, `refreshToken` — MUST NOT remove
- `OpenApiRouteDoc`: `methods` — MUST NOT remove
- `McpToolDefinition`: `name`, `description`, `inputSchema`, `handler` — MUST NOT remove
- `AiToolDefinition`: inherited `McpToolDefinition` fields (`name`, `description`, `inputSchema`, `handler`) — MUST NOT remove; `requiredFeatures` remains optional for legacy/plain-object compatibility; `isMutation`, `isBulk`, `isDestructive`, `loadBeforeRecord`, `loadBeforeRecords`, `maxCallsPerTurn`, and `supportsAttachments` remain optional
- `AiAgentDefinition`: `id`, `moduleId`, `label`, `description`, `systemPrompt`, `allowedTools` — MUST NOT remove; optional fields (`suggestions`, `executionMode`, `defaultModel`, `acceptedMediaTypes`, `requiredFeatures`, `uiParts`, `readOnly`, `mutationPolicy`, `maxSteps`, `output`, `resolvePageContext`, `keywords`, `domain`, `dataCapabilities`) MAY be extended but MUST NOT be narrowed
- `AiAgentPageContextInput` (the `resolvePageContext` argument): `entityType`, `recordId`, `container`, `tenantId`, `organizationId` — MUST NOT remove. `userId?` was added 2026-08-06 as an additive optional field carrying the authenticated caller (see [issue #5049](https://github.com/open-mercato/open-mercato/issues/5049)); it MUST stay optional so existing resolvers and construction sites keep compiling, and it MUST be sourced from the server-side auth context, never from the browser-supplied page context. `composeSystemPrompt`'s `userId` parameter is likewise trailing and optional — existing five-argument callers keep working and receive `userId: null`.
- `AiAgentExtension`: `targetAgentId` — MUST NOT remove; patch fields (`replaceAllowedTools`, `deleteAllowedTools`, `appendAllowedTools`, `replaceSystemPrompt`, `appendSystemPrompt`, `replaceSuggestions`, `deleteSuggestions`, `appendSuggestions`) MUST keep their existing meaning; deprecated `suggestions` remains an append alias until removed through the deprecation protocol
- `AiAgentOverridesMap` / `AiToolOverridesMap`: `Record<string, AiAgentDefinition | null>` and `Record<string, AiToolDefinition | null>` semantics are STABLE; `null` means disable
- `ModuleOverrides`: `overrides.ai.agents`, `overrides.ai.tools`, and `overrides.ai.extensions` shapes are STABLE; other domain keys are reserved by the unified override contract and may be wired additively. `nav` was wired 2026-07-30 under that clause (see [spec](.ai/specs/2026-07-30-nav-group-order-override-domain.md)): `overrides.nav.groupOrder` **prepends** sidebar nav group ids ahead of the built-in `defaultGroupOrder`, and ids it does not name keep their existing position. It is a default applied *beneath* role and per-user sidebar preferences, so an operator's own arrangement still wins. With no override configured, group ordering is byte-identical to before — that guarantee MUST hold for any future change to this domain.
- `CrudFormProps` keeps optional `formVariant`, `formOperation`, `resourceId`, `sectionDescriptors`, `compositionValidator`, `sectionCustomFieldDefinitionSets`. `CrudFormSubmitContext` can expose `sectionPayload` and `mutation`. `CrudFormDeleteContext` can expose bound `mutation`. Groups/widgets can expose `runSectionMutation`. Unconfigured forms keep values, validation, routes and widgets.
- Ambient command completion requires owned `transactionalEm` and `transactionLifetime`. Preserve context and `beforeTransactionalWrite` signatures, ordinary commands, and atomic replay.
- `ModulesRegisteredListener` (`@open-mercato/shared/lib/modules/registry`): added 2026-08-12 as `(modules: Module[]) => void | PromiseLike<void>` (see [spec](.ai/specs/2026-08-12-module-registry-registration-listeners.md)). The listener MUST keep receiving the reconciled module list, and the return type MUST NOT be narrowed back to `void` — a subscriber returning a promise is supported and its rejection is observed and logged rather than escaping into bootstrap.
- `WorkerMeta.queue` STABLE; coalescing OPTIONAL/active-no-drop; BullMQ ≥5.72.
- `TelemetryProvider` (`@open-mercato/telemetry`): `name`, `supports`, `start`, `shutdown`, `runInSpan`, `activeSpan`, `activeTraceContext`, `inject`, `runInRemoteSpan`, `emitLog`, `recordMetric` — MUST NOT remove. `reportError?()` was added 2026-09-08 as an additive OPTIONAL method (see [spec](.ai/specs/2026-09-08-error-reporting-policy.md)); it **MUST stay optional** — third parties implement this interface and a required method would break every existing provider. The facade calls it as `provider.reportError?.(…)` *in addition to* the span/log/metric path, so a provider that omits it loses nothing.
- `ReportErrorContext` (`@open-mercato/telemetry`) and the `reportError` context of `TelemetryRuntime` (`@open-mercato/shared/lib/telemetry/runtime`): `module?` and `attributes?` — MUST NOT remove. `code?: string` was added 2026-09-08 as an additive optional field carrying the enumerated `module.reason` fingerprint the backend groups on; it MUST stay optional so existing callers (the API dispatcher, the CRUD factory) keep compiling and keep emitting exactly what they emit today. `om.errors` gains an `error.code` label only when a caller supplies one — the same attribute name the span and the log record use, so one query works against all three.
- `RefreshCredentialsInput` (communication_channels hub): `channelId`, `credentials`, `scope` — MUST NOT remove. `oauthClient?` was added 2026-05-27 as an additive optional field (see [Spec A](.ai/specs/implemented/2026-05-27-email-integration-inbound-reliability-and-threading.md)). The legacy `credentials._client` read path in the Gmail adapter was **removed** (see #3828 / UPGRADE_NOTES) — OAuth client config MUST be passed via `RefreshCredentialsInput.oauthClient`.
- `OAuthClientConfig` (communication_channels hub): added 2026-05-27 with `clientId` required; optional `clientSecret`, `tenantId`, `scopes`. New optional fields may be added; required `clientId` MUST NOT be removed.
- `BackendChromePayload`: `groups`, `settingsSections`, `settingsPathPrefixes`, `profileSections`, `profilePathPrefixes`, `grantedFeatures`, `roles` — MUST NOT remove. `currentOrganization?` (`BackendChromeCurrentOrganization | null`) was added 2026-07-30 as an additive optional field (see [spec](.ai/specs/2026-07-30-backend-chrome-current-organization.md)); it is `null` under an all-organizations selection, when no organization is in scope, and when the lookup fails, so consumers MUST treat `null` as "unknown" rather than "no organization". `canAccessInstallationAdmin?` (`boolean`) was added 2026-12-11 as an additive optional boolean (see [spec](.ai/specs/2026-12-07-scheduler-trigger-providers.md)) populated server-side from `canAccessInstallationAdmin()` so superadmin-only UI panels avoid `403` requests; it is omitted or `false` for non-superadmins. `brand?` is **unchanged** and remains the branding channel — it populates only when the organization has a `logoUrl`, and `currentOrganization` does not supersede it.
- `KanbanView`/`DEALS_VIEWS` (deals `ViewTabsRow`): **ADDITIVE-ONLY union**; append only.
- `@open-mercato/queue/driver` v1 is additive.
- `DataSyncAdapter.supportsStartControl?` is optional. Only an explicit `false` hides a start control; a throwing predicate counts as *applies*. It governs what the dashboard offers, never what the run API accepts; that separation MUST hold for any future change. Run's `fullSync: true` and retry's `fromBeginning: true` MUST behave identically; tightening either endpoint needs §7 deprecation. `ResumePoint` `noCommittedBatch` means only "this run committed nothing", never a retry position (only a future additive `retryStartCursor` field could supply one).
- `CommandHandler.atomicReplay` is opt-in: handlers that omit it keep the prior replay flow. An opting-in handler MUST do all replay database work through `ctx.transactionalEm`.
- Money: every public `number` amount stays, filled with a float copy of its optional `<field>Exact` decimal string, except the built-in provider settings schemas (`sales/lib/providers/defaultProviders.ts`), which output decimal strings. Number-only calculation hooks keep working: when a hook changes only a float, `<field>Exact` is re-derived and rounded to the amount precision.
- `integration_logs` errors reported to telemetry never include `payload`.
- `KmsService.resolveTenantWriteDek?` never returns the env-derived key; throws on failure; `null` = no key. `VaultKmsErrorCode`: additive-only.
- `SearchTokenProvider` (contract version `1`) and `SearchTokenPostgresSupport` (`@open-mercato/shared/lib/search/tokenProvider`): additive STABLE logical server contract for runtime search-token operations; `SearchTokenProviderErrorCode` is additive-only. Existing `shared/lib/search/{tokenLookup,availability,dictionary,storageMode}` facades keep all required exports, `<DB = SearchTokenDictionaryDatabase>` generics, and `SearchTokenDictionaryOverflowError` identity.
- `SchedulerTriggerProvider` (contract version `1`, `@open-mercato/scheduler/trigger-provider`), `src/providers/scheduler.ts` (`schedulerProviders` → `.mercato/generated/scheduler-providers.generated.ts`), `OM_SCHEDULER_TRIGGER_PROVIDER`, and `InstallationSuperAdminChecker` / `INSTALLATION_SUPER_ADMIN_CHECKER_DI_KEY` (`@open-mercato/shared/lib/auth/installationSuperAdmin`): additive STABLE contracts (see [spec](.ai/specs/2026-12-07-scheduler-trigger-providers.md)). `SchedulerTriggerProviderErrorCode` is additive-only. Existing `schedulerService`, `bullmqSchedulerService`, and `localSchedulerService` DI registration keys and public exports (including `@open-mercato/scheduler/modules/scheduler/services/bullmqSchedulerService`) remain preserved; unset `OM_SCHEDULER_TRIGGER_PROVIDER` keeps stock BullMQ/local scheduling semantics.
- `EventTransportDefinition` / `EventTransportRuntime` (contract version `1`, `@open-mercato/events/transport`), `package.json` `openMercato.eventTransport`, `src/providers/event-transport.ts` (`eventTransportProviders` → `.mercato/generated/event-transport-providers.generated.ts`), `OM_BROWSER_EVENT_TRANSPORT`, `OM_EVENT_TRANSPORT_NAMESPACE`, and `registerCrossProcessEventListener(listener, { lane? })`: additive STABLE contracts (see [spec](.ai/specs/2026-12-07-cross-process-event-transport-providers.md)). `EventTransportErrorCode` is additive-only. `@open-mercato/event-transport-provider-postgres` (`open-mercato/postgres`) is enabled by default when `OM_BROWSER_EVENT_TRANSPORT` is unset or set to `open-mercato/postgres`; `@open-mercato/event-transport-provider-nats` (`open-mercato/nats`) is optional. Existing `publishCrossProcessEvent`, `registerCrossProcessEventListener`, `CROSS_PROCESS_EVENT_INSTANCE_ID`, SSE paths, and private PostgreSQL coordination (`crossProcessBroadcast`) remain preserved.
- `FulltextProviderDefinition` / `FulltextProviderRegistration` (contract version `1`, `@open-mercato/search/fulltext/provider` and `@open-mercato/shared/lib/search/fulltext-provider`), `package.json` `openMercato.fulltextDriver`, `src/providers/fulltext.ts` (`fulltextProviders` → `.mercato/generated/fulltext-providers.generated.ts`), `FULLTEXT_DRIVER`, and optional `FullTextSearchDriver.listDocumentIdsPage?`: additive STABLE contracts (see [spec](.ai/specs/2026-12-07-fulltext-search-providers.md)). `FulltextProviderErrorCode` is additive-only. Stock Meilisearch is extracted to `@open-mercato/fulltext-meilisearch` (`open-mercato/meilisearch`, legacy alias `meilisearch`) behind a full compatibility bridge in `@open-mercato/search`; existing `createFulltextDriver`, `createMeilisearchDriver`, `MEILISEARCH_*` env vars, index layout, and keyless-host behavior remain preserved. Commercial Enterprise adapters (`@open-mercato/enterprise-search-*`) require `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true`.

**STABLE field shape, changed value semantics in 0.6.8:** each entry in `BackendChromePayload.settingsSections` keeps its `id`, `label`, `labelKey`, `order`, and `items` fields, but `id` is now the section's **untranslated group id** (the page's `pageGroupKey`, e.g. `settings.sections.moduleConfigs`) instead of a slug of the rendered group label. The old value was locale-dependent, so it could not be targeted reliably (see [#4843](https://github.com/open-mercato/open-mercato/issues/4843)). Consumers matching a settings section — notably injected `menuItems[].groupId` — MUST use the group id, which is the form the widget-injection documentation already prescribes. `buildSettingsSections`' `sectionOrder` parameter keeps a deprecated fallback lookup on the old label slug for at least one minor release.

**STABLE field shape, changed value semantics:** `BackendChromePayload.profileSections` keeps the same entry shape but is no longer the hard-coded single-entry list. It is now the static baseline (the `navHidden` pages route discovery cannot see, currently `/backend/profile/change-password`) merged with every page declaring `pageContext: 'profile'`, so a module contributing a per-user page reaches the profile sidebar the same way it already reaches the profile dropdown (see [#5594](https://github.com/open-mercato/open-mercato/issues/5594)). Two consequences for consumers: the built-in account section `id` changed from the label slug `account` to the untranslated group id `profile.sections.account`, matching the settings convention above — an injected `menuItems[].groupId` targeting `account` MUST be updated, and the one in-repo consumer (`security.injection.profile-sidebar-security-item` in `@open-mercato/enterprise`) was updated in the same change; and `profilePathPrefixes` now also carries each resolved section item's own `href`, which is additive and stays a prefix list. The `profileSections` constant exported from `@open-mercato/core/modules/auth/lib/profile-sections` keeps its import path, its export name and its runtime value, but its declared type narrows from `SectionNavGroup[]` to `SettingsSection[]` (`order` required rather than optional). Reading it — including assigning it to a `SectionNavGroup[]` — is unaffected; only code that pushes an order-less section onto the exported array would need to add `order`.

### 3. Function Signatures (STABLE)

Signatures MUST NOT change incompatibly. New optional parameters may be added.

|Function|Package|Contract|
|---|---|---|
|`createModuleEvents(options)`|`@open-mercato/shared/modules/events`|MUST NOT change `options` required shape or return type|
|`makeCrudRoute(opts)`|`@open-mercato/shared/lib/crud/factory`|MUST NOT remove existing `opts` fields; MUST NOT change return shape|
|`findWithDecryption(em, entityName, where, options?, scope?)`|`@open-mercato/shared/lib/encryption/find`|MUST NOT change parameter order or required params|
|`findOneWithDecryption(...)`|`@open-mercato/shared/lib/encryption/find`|Same as above|
|`findAndCountWithDecryption(...)`|`@open-mercato/shared/lib/encryption/find`|Same as above|
|`entityId(moduleId, entity)`|`@open-mercato/shared/modules/dsl`|MUST NOT change|
|`defineLink(base, extension, opts)`|`@open-mercato/shared/modules/dsl`|MUST NOT change|
|`defineModuleExtensionPoints(declaration)`|`@open-mercato/shared/modules/widgets/extension-points`|MUST preserve immutable data-only declaration semantics and exact module/host values|
|`injectionExtensionHost`, `dataTableExtensionHost`, `crudFormExtensionHost`, `componentExtensionHost`|`@open-mercato/shared/modules/widgets/extension-points`|MUST preserve family discrimination, exact/pattern validation, and returned IDs|
|`defineFields(entity, fields, source?)`|`@open-mercato/shared/modules/dsl`|MUST NOT change|
|`cf.text`, `cf.multiline`, `cf.integer`, `cf.float`, `cf.boolean`, `cf.select`, `cf.currency`, `cf.dictionary`|`@open-mercato/shared/modules/dsl`|MUST NOT remove any helper or change required params|
|`lazyDashboardWidget(loader)`|`@open-mercato/shared/modules/dashboard/widgets`|MUST NOT change|
|`registerMcpTool(tool, options?)`|`@open-mercato/ai-assistant`|MUST NOT change|
|`defineAiAgent(definition)`|`@open-mercato/ai-assistant`|MUST NOT change parameter or return shape|
|`defineAiAgentExtension(extension)`|`@open-mercato/ai-assistant`|MUST NOT change parameter or return shape|
|`defineAiTool(definition)`|`@open-mercato/ai-assistant`|MUST NOT change parameter or return shape|
|`applyAiAgentOverrides(overrides)`|`@open-mercato/ai-assistant`|MUST preserve map semantics and precedence|
|`applyAiToolOverrides(overrides)`|`@open-mercato/ai-assistant`|MUST preserve map semantics and precedence|
|`applyAiAgentExtensions(extensions)`|`@open-mercato/ai-assistant`|MUST preserve append/patch semantics|
|`applyAiOverridesFromEnabledModules(modules)`|`@open-mercato/ai-assistant`|MUST keep accepting the `overrides.ai` module-entry shape|
|`prepareMutation(input, context)`|`@open-mercato/ai-assistant`|MUST NOT bypass pending-action approval semantics or change required params|
|`runAiAgentText(input)` / `runAiAgentObject(input)`|`@open-mercato/ai-assistant`|MUST NOT remove existing input fields or narrow output shape|
|`applyModuleOverridesFromEnabledModules(modules)`|`@open-mercato/shared/modules/overrides`|MUST keep dispatching `entry.overrides.<domain>` by module-load order|
|`registerModuleOverrideApplier(domain, applier)`|`@open-mercato/shared/modules/overrides`|MUST NOT change registration semantics|
|`onModulesRegistered(listener)`|`@open-mercato/shared/lib/modules/registry`|MUST keep accepting a single listener and returning an unsubscribe function; MUST keep notifying synchronously after `setGlobalModules()`; MUST stay fail-soft for a listener that throws or rejects; notifies only when the registered set changed, and change detection MAY become more sensitive without deprecation but MUST NOT become less sensitive. Tests calling `registerModules()` MUST clear `__openMercatoModulesRegistrySnapshot__` with the other registry globals. Full contract: [spec](.ai/specs/2026-08-12-module-registry-registration-listeners.md)|
|`apiCall` / `apiCallOrThrow` / `readApiResultOrThrow`|`@open-mercato/ui/backend/utils/apiCall`|MUST NOT change|
|`useT()`|`@open-mercato/shared/lib/i18n/context`|MUST NOT change return type|
|`resolveTranslations()`|`@open-mercato/shared/lib/i18n/server`|MUST NOT change|
|`createCrudOpenApiFactory(config)`|`@open-mercato/shared/lib/openapi/crud`|MUST NOT change|
|`collectCustomFieldValues()`|`@open-mercato/ui/backend/utils/customFieldValues`|MUST NOT change|
|`flash()`|`@open-mercato/ui`|MUST NOT change|
|`CrudForm` component props|`@open-mercato/ui/backend/crud`|MUST NOT remove existing props|
|`defineCrudFormSections`, `lazyCrudFormSectionRuntime`, `defineCrudFormSectionSink`|`@open-mercato/shared/modules/form-sections`|STABLE declarations, lazy loader, sink callbacks|
|`defineCrudFormSectionRuntime`|`@open-mercato/ui/backend/injection/crud-form-section-runtime`|STABLE identity, ownership, validator/projector pairing|
|`defineCrudFormExtension`, `hide`, `replace`, `modify`, `add`, `field.*`, `store.*`|`@open-mercato/ui/backend/crud-form-extensions`|STABLE authoring builders|
|`defineCrudFormFieldGranularSection`|`@open-mercato/ui/backend/crud-form-field-granular`|STABLE field ownership and refinements|
|`crudFormSectionScope(address)`, `ComponentReplacementHandles.section(scope, sectionId)`|`@open-mercato/shared/modules/widgets/component-registry`|STABLE scope encoding and signature|
|`defineCrudRouteSectionHost`|`@open-mercato/shared/lib/crud/form-sections/derived-route-host`|STABLE opt-in conventional CRUD binding and guarded sibling route|
|`runCrudFormSectionMutation`|`@open-mercato/shared/lib/crud/form-sections/mutation-facade`|STABLE façade host/target bindings|
|`defineCrudFormSectionOutboxSink`, `outboxColumns`|`@open-mercato/shared/lib/crud/form-sections/outbox`, `@open-mercato/shared/lib/crud/form-sections/outbox-columns`|STABLE revision, columns, fencing facts, and versioned delivery|
|Built-in `CrudFormGroup.id` values|any module's form-group builder (e.g. `createCompanyFormGroups`)|MUST NOT rename or remove an id a shipped form declares — `CrudForm`'s `hiddenGroupIds` addresses groups by id, and an unmatched id is ignored, so a rename makes a card the host hid silently reappear in production. Renames follow the deprecation protocol; pin a builder's ids with a guard test (pattern: `packages/core/src/modules/customers/components/__tests__/companyFormHiddenGroups.test.tsx`). MAY add new groups freely|
|`DataTable` component props|`@open-mercato/ui/backend`|MUST NOT remove existing props|
|`parseBooleanToken` / `parseBooleanWithDefault`|`@open-mercato/shared/lib/boolean`|MUST NOT change|

Payment gateway `CaptureAmounts`, `resolveCaptureAmounts`, `assertCaptureWithinRemaining`, `reserveCaptureAmount`, `settleCapturedAmount`, `releaseCaptureAmount`, `parseAmountUnits` and `formatAmountUnits` keep their four-decimal bigint contracts as deprecated bridges until no earlier than 0.11.0.

`createKmsService()`: a non-empty `VAULT_ADDR` is Vault mode, token or not; writes then never use the env-derived key ([p3]).

`isEncryptedPayloadShape` is a structural check, not an "is this encrypted" oracle: when the encrypt path runs with a DEK, a forged envelope in a mapped field is encrypted or rejected, never stored verbatim.

### 4. Import Paths (STABLE)

All documented import paths in the "When You Need an Import" table and in package AGENTS.md files are public API. If a module is moved internally, the old import path MUST be re-exported for backward compatibility with a `@deprecated` annotation.

- `@open-mercato/shared/lib/search/tokenProvider` and `@open-mercato/search-token-provider-postgres` are STABLE additive server-only import paths (`@open-mercato/shared/lib/search/config` remains browser-safe and `@open-mercato/shared/src/index.ts` remains empty).
- `@open-mercato/search/fulltext/provider`, `@open-mercato/shared/lib/search/fulltext-provider`, and `@open-mercato/fulltext-meilisearch` are STABLE additive server-only import paths. Existing `@open-mercato/search`, `@open-mercato/search/fulltext`, `@open-mercato/search/fulltext/drivers`, and `@open-mercato/search/fulltext/drivers/meilisearch` exports stay compatible via re-export bridge.

### 5. Event IDs (FROZEN)

Published event IDs (declared in any module's `events.ts`) are consumed by subscribers in other modules and by workflow triggers. Changing an event ID is a **breaking change**.

- MUST NOT rename an existing event ID
- MUST NOT remove an existing event ID
- MUST NOT change an event's payload shape in a way that removes existing fields
- MAY add new optional fields to event payloads
- MAY add new event IDs freely
- To retire an event: deprecate it, emit both old and new IDs during the bridge period, then remove after one minor version

### 6. Widget Injection Spot IDs (FROZEN)

Spot IDs are the addresses where external modules inject UI. Renaming or removing a spot ID silently breaks all modules targeting it.

- MUST NOT rename an existing spot ID (e.g., `crud-form:catalog.product`, `sales.document.detail.order:tabs`, `backend:record:current`)
- MUST NOT remove an existing spot ID from a page
- MUST NOT change the context/data type passed to widgets at existing spots
- MAY add new spot IDs to new or existing pages
- MAY add new optional context fields to existing spots
- Wildcard spots (`crud-form:*`, `data-table:*`) MUST continue to match as documented
- The sales quick-create dialogs keep bridging `crud-form:customers.customer_entity` through `legacyInjectionSpotId` for at least one minor version. That window does not allow removing the `CrudForm` prop, which follows §3

### 7. API Route URLs (STABLE)

- MUST NOT rename or remove an existing API route URL
- MUST NOT change the HTTP method for an existing operation
- MUST NOT remove fields from existing response schemas
- MAY add new optional fields to request/response schemas
- MAY add new API routes freely
- To retire a route: deprecate with `deprecated: true` in `openApi`, keep it functional for at least one minor version, then remove
- Keep `POST /api/extensions/crud-form-sections/resolve`, strict ready/failed envelopes, `crud_form_section_policy_invalid`, and `resolveCrudFormSectionsRequestSchema` / `resolveCrudFormSectionsResponseSchema` in `@open-mercato/shared/lib/crud/form-sections/protocol`.
- Opt-in `/api/<route>/section-policy` keeps declared methods and legacy routes. Keep `crudFormSectionPolicyHeaderNames` bindings in `@open-mercato/shared/lib/crud/form-sections/policy-headers`. Host and target IDs differ. Lock on the target version.
- Request `extensions` and response `_extensions` / `extensionWarnings` are additive. Preserve `409 extension_policy_mismatch`, `422 mutation_guard_rejected` with `details.fieldErrors`, and `crud_form_section_hidden_field_invalid`, `crud_form_section_external_unavailable`, and `validation_failed` envelopes. [API contracts](.ai/specs/2026-10-22-crudform-section-overrides-framework.md#api-contracts).

### 8. Database Schema (ADDITIVE-ONLY)

Module developers create entities and run migrations. Core schema changes can break their data.

- MUST NOT rename existing tables or columns
- MUST NOT remove existing columns (use soft-deprecation: stop writing, keep column)
- MUST NOT change column types in a narrowing way (e.g., `text` → `varchar(50)`)
- MUST NOT remove or rename indexes that modules may depend on
- MUST NOT change the standard column contract (`id`, `created_at`, `updated_at`, `deleted_at`, `is_active`, `organization_id`, `tenant_id`)
- MAY add new columns with defaults (non-breaking)
- MAY add new tables freely
- MAY add new indexes freely
- MAY widen column types (e.g., `varchar(100)` → `text`)
- Foreign key column names on core entities (e.g., `organization_id`, `tenant_id`) are frozen

### 9. DI Service Names (STABLE)

Module code resolves services by name from the Awilix container. Renaming a DI registration breaks all resolvers.

- MUST NOT rename existing DI service registration keys
- MUST NOT change the interface of a resolved service in a breaking way
- MAY add new DI registrations freely
- MAY add optional methods to existing service interfaces
- `calendarEventTypeRegistry` (Customers): the registration key and the `upsert`, `replace`, `patch`, `remove`, `removeSource`, and `snapshot` operations are STABLE additive contracts. Contributor modules may resolve it softly when Customers is optional.
- `databaseUsageRetentionProvider:<moduleId>` (`shared/lib/db/retentionProvider`): STABLE, additive.
- `tenantEncryptionService` ([record][p2]): with encryption on and no usable key, encrypt/decrypt throw `EncryptionUnavailableError` (503), never write plaintext or return ciphertext, unless `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` allows the write. A `getDek`/`createDek`- or `getWriteDek`-only replacement, or a `getDek` override, keeps legacy key selection via the `serviceKeys.ts` bridge until `getDek` is removed; callers MUST use it, not require Phase 2 methods.

**OAuth2 grant core** ([full record](upgrade-notes/compatibility-records/0000-legacy-records.md#oauth2-grant-lifecycle-core-2026-10-12)):

- Binding: every surface in the record's table, with the class given there — import paths, types, functions, response and widget context fields, and DI `integrationOAuthGrantService` (DI overrides of `integrationCredentialsService` don't apply to grant rows).
- Reserved: third-party modules MUST NOT register an integration or bundle id ending in `__oauth_grant`.
- FROZEN for every existing Grant Owner: the lock key `oauth_grant:<integrationId>:<tenantId>:<organizationId>:<userId or ->`, its `pg_try_advisory_xact_lock(hashtextextended(key, 0))` mapping and the `Symbol.for` brand keys. Other persisted formats are ADDITIVE-ONLY.
- Log codes `integrations.oauth_*` and `OAUTH_HEALTH_CODES` are STABLE once released, additive-only. OAuth closed unions and `OAuthStateError.code` are additive-only, so consumers keep a default branch.
- `IntegrationOAuthGrantService` is a type to call, not to implement: adding a method is additive.
- STABLE from `communication_channels/lib/oauth-state`: `createOAuthState`, `verifyOAuthState`, `consumeOAuthStateOnce`, `OAuthStatePayload`, `OAuthStateConsumeStore`, `OAuthStateError`. Its other exports are not covered.
- STABLE testing contract: with `OM_ENABLE_TEST_OAUTH_GRANTS` on (or outside production) a descriptor may use `http:` loopback endpoints; otherwise `https:` only. The flag enables nothing else for providers.
- Not contracts: everything the record lists as not covered (`@internal` exports and the named parameters and options), and the test-only route, helper, integration and flag (apart from the testing contract).

### 10. ACL Feature IDs (FROZEN)

Feature IDs are stored in database role configurations. Renaming a feature ID orphans existing role assignments.

- MUST NOT rename an existing feature ID
- MUST NOT remove an existing feature ID without a data migration that updates all stored role configs
- MAY add new feature IDs freely
- App-level `entry.overrides.acl.features[id] = null` is the supported reversible exception: stored grants are preserved but runtime-inert while the override is effective.

**STABLE capability-field shape, changed value semantics in 0.6.6:** `BackendChromePayload.grantedFeatures` and customer portal `resolvedFeatures` remain `string[]`, but now contain concrete effective feature IDs. They no longer expose `*` or namespace wildcard strings. Consumers MUST check concrete IDs and MUST NOT infer staff/portal admin status from a wildcard; use the explicit admin boolean where exposed.

### 11. Notification Type IDs (FROZEN)

Notification types are referenced by subscribers, stored in database records, and rendered by client-side renderers.

- MUST NOT rename a `type` string on `NotificationTypeDefinition`
- MUST NOT remove an existing notification type
- MAY add new notification types freely

### 12. AI Agent, Tool, UI Part, and Override IDs (FROZEN / STABLE)

AI framework registries are public extension points. Published IDs are referenced by module code, generated registries, app-level overrides, tenant prompt/policy overrides, launcher UI, and `allowedTools` arrays.

**FROZEN IDs:**

- MUST NOT rename an existing `AiAgentDefinition.id`
- MUST NOT rename an existing `AiToolDefinition.name`
- MUST NOT rename an existing AI UI part `componentId`
- MUST NOT rename reserved AI UI part IDs (`mutation-preview-card`, `field-diff-card`, `confirmation-card`, `mutation-result-card`)
- MUST NOT change the meaning of `null` in `AiAgentOverridesMap` / `AiToolOverridesMap`; it always means "disable this agent/tool"
- MUST NOT change the meaning of `AiAgentDefinition.allowedTools`; entries are tool names and missing/disabled tools are omitted by the runtime with a warning

**STABLE override surfaces:**

- Per-module override exports MUST remain co-located in module-root `ai-agents.ts` / `ai-tools.ts`: `aiAgentOverrides`, `aiAgentExtensions`, `aiToolOverrides`
- App-level overrides MUST remain under `ModuleEntry.overrides.ai.agents`, `ModuleEntry.overrides.ai.tools`, and `ModuleEntry.overrides.ai.extensions`
- Programmatic overrides MUST keep highest precedence: `applyAiAgentOverrides`, `applyAiToolOverrides`, and `applyAiAgentExtensions`
- Resolution order MUST remain: programmatic → `modules.ts` inline → file-based override exports → base registrations
- `AiAgentExtension` patch order MUST remain: `replace*` first, `delete*` second, `append*` last
- Override value validation MUST keep key/value matching semantics: a non-null agent override's `id` must equal the map key; a non-null tool override's `name` must equal the map key
- `overrides.forms.sections` keys are `<hostId>/<formVariant>/<formOperation>/<sectionId>`. Precedence descends from programmatic overrides to inline `modules.ts` to defaults. `null` masks lower entries. Host, variant, operation, section, descriptor, contribution, capability, mutation-surface, and round-trip IDs are stable. Sink event, notification, and retry contracts apply.

**Mutation approval contract:**

- AI write tools MUST keep using `isMutation: true` and the `prepareMutation(...)` pending-action flow
- `AiAgentMutationPolicy` values (`read-only`, `confirm-required`, `destructive-confirm-required`) MUST NOT be renamed or repurposed
- Tenant prompt and mutation-policy override tables/API contracts are STABLE; fields may be added, but existing policy values and agent IDs must continue to resolve

To retire an AI agent or tool: deprecate it, keep the old ID available or bridged for at least one minor version, update any shipped `allowedTools` references, and document migration instructions in the referenced spec and release notes.

### 13. CLI Commands (STABLE)

- MUST NOT rename or remove existing CLI commands or their required flags
- MAY add new commands or optional flags freely
- `mercato init` exits 78 before any write when no encryption key is usable, and on a fresh non-production install with an empty `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` line it fills a generated key into the app `.env` ([record][p2])

### 14. Generated File Contracts (STABLE)

Files in `apps/mercato/.mercato/generated/` are produced by the CLI generators. The generator output shape MUST remain compatible with the bootstrap consumer.

- MUST NOT change the export names of generated files
- MUST NOT change the `BootstrapData` type's required fields
- MUST NOT remove AI generated registry exports: `aiAgentConfigEntries`, `allAiAgents`, `aiAgentOverrideEntries`, `aiAgentExtensionEntries`, `allAiAgentExtensions`, `aiToolConfigEntries`, `allAiTools`, `aiToolOverrideEntries`
- MUST NOT change generated AI entry shapes: agent entries keep `{ moduleId, agents, overrides, extensions }`; tool entries keep `{ moduleId, tools, overrides }`
- MAY add new generated files and new optional fields to `BootstrapData`
- MAY add new generated AI registry exports additively
- `crud-form-section-facts.generated.ts` exports `crudFormSectionFactEntries` and `crudFormSectionServerModules`. `crud-form-section-runtime.generated.ts` exports `crudFormSectionClientHostFacts`, `crudFormSectionContributedOverrides`, `crudFormSectionRuntimeEntries`, and `getCrudFormSectionRuntime`. Pair descriptor/round-trip IDs. Include enabled modules in dependency order. Browser output uses serialized facts and literal lazy imports.
- Module-root `form-sections.runtime-revisions.json` tracks descriptor ID, `roundTripId`, and `sourceHash`. Commit updates with paired facts/runtime. Advance `<descriptor-id>@v<n>` for semantic changes. Bridge older revisions with matching facts/runtime.
- `form-sections.revisions.json` tracks wrapper revisions (`n`, `baseRoundTripId`, `patchHash`). [Wrapper recipe](apps/docs/docs/framework/admin-ui/crud-form.mdx#extend-a-published-host).
- Generated `.ai/guides/module-facts.json` is the v1 compatibility projection. It keeps its existing top-level module record and legacy sections; optional per-module `extensionSurfaces` is ADDITIVE. Its `hosts`, `contributions`, and `unresolved` arrays, correlation-resolution values, exact public IDs, and published classification modes are STABLE.
- Generated `.ai/guides/module-facts.v2.json` is the additive corrected projection and keeps the same `Record<moduleId, ModuleFactsJsonEntry>` top-level shape. New harness consumers prefer v2 and fall back to v1. Once published, v2 values follow the same generated-facts stability rules; future incompatible corrections require another explicit version boundary.
- Generated `.ai/guides/framework-extension-points.md` is a sibling framework-owned catalog, not a synthetic module-facts key. Existing module Markdown headings, including `Host extension points`, MUST remain available; additive `UMES hosts`/`UMES contributions` sections may not redefine existing IDs.
- Generated `.mercato/generated/search-token-providers.generated.ts` exports `searchTokenProviders: ReadonlyArray<SearchTokenProviderRegistration>` from optional `<app root>/src/providers/search-token.ts` (or `[]` when absent); export name and registration shape are STABLE.
- Generated `.mercato/generated/fulltext-providers.generated.ts` exports `fulltextProviders: ReadonlyArray<FulltextProviderRegistration>` from optional `<app root>/src/providers/fulltext.ts` (or `[]` when absent); export name and registration shape are STABLE.

---

## Allowed vs Breaking Changes — Quick Reference

|Surface|Add new|Add optional field|Remove field|Rename|Change type|
|---|---|---|---|---|---|
|Convention files|OK|OK|BREAKING|BREAKING|BREAKING|
|Type interfaces|OK|OK|BREAKING|BREAKING|BREAKING (narrowing)|
|Function params|OK (optional)|OK|BREAKING|BREAKING|BREAKING|
|Event IDs|OK|OK (payload)|BREAKING|BREAKING|n/a|
|Spot IDs|OK|OK (context)|BREAKING|BREAKING|BREAKING (context)|
|API routes|OK|OK (req/res fields)|BREAKING (res fields)|BREAKING|BREAKING|
|DB columns|OK (with default)|n/a|BREAKING|BREAKING|BREAKING (narrowing)|
|DI names|OK|OK|BREAKING|BREAKING|BREAKING|
|Feature IDs|OK|n/a|BREAKING*|BREAKING|n/a|
|AI agent/tool IDs|OK|OK|BREAKING|BREAKING|BREAKING|
|AI override surfaces|OK|OK|BREAKING|BREAKING|BREAKING|
|Import paths|OK|n/a|BREAKING|BREAKING|n/a|
|Generated registry exports|OK|OK|BREAKING|BREAKING|BREAKING|

\* Feature ID removal requires a data migration.

---

## Change Records

Do **not** append dated entries or manual index links to `BACKWARD_COMPATIBILITY.md` (CI rejects trailing dated/issue sections and enforces a byte ceiling). State lasting contract rules directly in the numbered Contract Surface Categories above, and add per-PR record files in:

- **`upgrade-notes/compatibility-records/{YYYY-MM-DD}-{kebab-case-slug}.md`** — permanent compatibility change records ([legacy archive](upgrade-notes/compatibility-records/0000-legacy-records.md#compatibility-change-records); [upstream records](https://github.com/open-mercato/open-mercato/tree/main/upgrade-notes/compatibility-records)).
- **`upgrade-notes/security-exceptions/{YYYY-MM-DD}-{kebab-case-slug}.md`** — dated Emergency Security Exception records ([legacy archive](upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md); [upstream records](https://github.com/open-mercato/open-mercato/tree/main/upgrade-notes/security-exceptions)).

All records in those directories remain binding.
