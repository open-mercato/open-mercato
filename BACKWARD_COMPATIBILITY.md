# Backward Compatibility Contract

Every listed surface is a **public contract**. Changes MUST follow the deprecation protocol or block merge as **breaking changes**.

[up]: UPGRADE_NOTES.md
[p2]: UPGRADE_NOTES.md#kms-unavailable-policy-phase-2-2026-12-04
[p3]: UPGRADE_NOTES.md#kms-unavailable-policy-phase-3-2026-12-06

## Deprecation Protocol

1. **Never remove or rename** a public contract surface in a single release.
2. **Deprecate first**: add `@deprecated` JSDoc with migration guidance and `earliest-removal=X.Y.Z`.
3. **Provide a bridge**: re-export the old name/path, accept the old signature, or keep the old behavior alongside the new one for at least one minor version.
4. **Document in UPGRADE_NOTES.md**: every deprecation and every removal must be listed with migration instructions.
5. **Spec requirement**: any PR that modifies a contract surface MUST reference a spec (in `.ai/specs/`) that includes a "Migration & Backward Compatibility" section.

### Emergency Security Exception

**Only steps 1–3** are waived when the removed contract surface *is itself* the vulnerability: retaining it alongside its replacement leaves the flaw exploitable throughout deprecation. Merely enabling insecure usage does not qualify; continued acceptance of the old shape must **be** the exploit.

All conditions below MUST hold; otherwise use the ordinary protocol. Only a core team member (`.github/core-team.json`) can grant it, even on their own PR.

1. **The qualifying condition is argued, not asserted.** The PR names the surface, the vulnerability, and why a bridge release would keep it reachable.
2. **Remove only what closes the hole.** No unrelated tightening, and **no vulnerable branch retained** through a partial bridge, flag, config toggle or opt-in.
3. **Steps 4 and 5 still apply in full.** An `UPGRADE_NOTES.md` entry with both client *and* operator migration instructions, and a spec under `.ai/specs/` or `.ai/specs/enterprise/` with a "Migration & Backward Compatibility" section.
4. **A dated entry is added at the end of this document**, recording the surface, its classification, the qualifying argument, and the migration path.
5. **A core team member signs off by name.** The PR carries the `security` label and that member's own comment or review acknowledging the waiver; no agent or automated review can supply it.

`UPGRADE_NOTES.md` MUST plainly state what stops working, for whom, and how to migrate, including stored credentials or data becoming unusable or newly suspect. Disclosure compensates downstream authors for the absent bridge.

---

## Contract Surface Categories

### 1. Auto-Discovery File Conventions (FROZEN)

The following file names, their expected export names, and their role in module auto-discovery MUST NOT change. New convention files may be added, but existing ones are immutable.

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
- `BackendChromePayload`: `groups`, `settingsSections`, `settingsPathPrefixes`, `profileSections`, `profilePathPrefixes`, `grantedFeatures`, `roles` — MUST NOT remove. `currentOrganization?` (`BackendChromeCurrentOrganization | null`) was added 2026-07-30 as an additive optional field (see [spec](.ai/specs/2026-07-30-backend-chrome-current-organization.md)); it is `null` under an all-organizations selection, when no organization is in scope, and when the lookup fails, so consumers MUST treat `null` as "unknown" rather than "no organization". `brand?` is **unchanged** and remains the branding channel — it populates only when the organization has a `logoUrl`, and `currentOrganization` does not supersede it.
- `KanbanView`/`DEALS_VIEWS` (deals `ViewTabsRow`): **ADDITIVE-ONLY union**; append only.
- `@open-mercato/queue/driver` v1 is additive.
- `DataSyncAdapter.supportsStartControl?` is optional. Only an explicit `false` hides a start control; a throwing predicate counts as *applies*. It governs what the dashboard offers, never what the run API accepts; that separation MUST hold for any future change. Run's `fullSync: true` and retry's `fromBeginning: true` MUST behave identically; tightening either endpoint needs §7 deprecation. `ResumePoint` `noCommittedBatch` means only "this run committed nothing", never a retry position (only a future additive `retryStartCursor` field could supply one).
- `CommandHandler.atomicReplay` is opt-in: handlers that omit it keep the prior replay flow. An opting-in handler MUST do all replay database work through `ctx.transactionalEm`.
- Money: every public `number` amount stays, filled with a float copy of its optional `<field>Exact` decimal string, except the built-in provider settings schemas (`sales/lib/providers/defaultProviders.ts`), which output decimal strings. Number-only calculation hooks keep working: when a hook changes only a float, `<field>Exact` is re-derived and rounded to the amount precision.
- `integration_logs` errors reported to telemetry never include `payload`.
- `KmsService.resolveTenantWriteDek?` never returns the env-derived key; throws on failure; `null` = no key. `VaultKmsErrorCode`: additive-only.
- `SearchTokenProvider` (contract version `1`) and `SearchTokenPostgresSupport` (`@open-mercato/shared/lib/search/tokenProvider`): additive STABLE logical server contract for runtime search-token operations; `SearchTokenProviderErrorCode` is additive-only. Existing `shared/lib/search/{tokenLookup,availability,dictionary,storageMode}` facades keep all required exports, `<DB = SearchTokenDictionaryDatabase>` generics, and `SearchTokenDictionaryOverflowError` identity.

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
|`_access` record rendering convention (`RecordAccessMeta`: `canEdit`, `fields` with `editable` / `read_only` / `masked` / `hidden`)|`@open-mercato/shared/lib/access/types`, rendered by `CrudForm` (`initialValues._access`) and `DataTable` (per-row `_access`)|ADDITIVE-ONLY: a record without `_access` renders unchanged; `read_only` disables the field with a lock, `masked` shows the server value read-only and is never submitted, `hidden` removes the field (and an emptied group), `canEdit: false` makes the form read-only with a notice and disables `edit`/`delete` row actions; `_access` itself is never submitted|
|`useRecordAccess(record)`, `withRecordAccessMeta(values, record)`|`@open-mercato/ui/backend/access/useRecordAccess`|STABLE signature and returned `{ hasAccessMeta, canEdit, levelOf, isHidden, isReadOnly, isMasked }`; MAY add fields|
|`RowActionItem.disabled`|`@open-mercato/ui/backend/RowActions`|ADDITIVE optional field|
|`section:backend.organization-switcher` component handle|app `src/components/BackendHeaderChrome.tsx` (`ORGANIZATION_SWITCHER_HANDLE`)|STABLE handle id; default is the app's `OrganizationSwitcher`; props `{ initialOrganizationId?, initialTenantId? }` are ADDITIVE-ONLY|
|`parseBooleanToken` / `parseBooleanWithDefault`|`@open-mercato/shared/lib/boolean`|MUST NOT change|

Payment gateway `CaptureAmounts`, `resolveCaptureAmounts`, `assertCaptureWithinRemaining`, `reserveCaptureAmount`, `settleCapturedAmount`, `releaseCaptureAmount`, `parseAmountUnits` and `formatAmountUnits` keep their four-decimal bigint contracts as deprecated bridges until no earlier than 0.11.0.

`createKmsService()`: a non-empty `VAULT_ADDR` is Vault mode, token or not; writes then never use the env-derived key ([p3]).

`isEncryptedPayloadShape` is a structural check, not an "is this encrypted" oracle: when the encrypt path runs with a DEK, a forged envelope in a mapped field is encrypted or rejected, never stored verbatim.

### 4. Import Paths (STABLE)

All documented import paths in the "When You Need an Import" table and in package AGENTS.md files are public API. If a module is moved internally, the old import path MUST be re-exported for backward compatibility with a `@deprecated` annotation.

- `@open-mercato/shared/lib/search/tokenProvider` and `@open-mercato/search-token-provider-postgres` are STABLE additive server-only import paths (`@open-mercato/shared/lib/search/config` remains browser-safe and `@open-mercato/shared/src/index.ts` remains empty).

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
- `accessScopeQueryHook`, `accessScopeFieldHook` (`@open-mercato/shared/lib/access`): STABLE, additive, optional. Resolved softly; with neither registered every read path is unchanged. Their interfaces `AccessScopeQueryHook` and `AccessScopeFieldHook`, plus `AccessSubject`, `RowAccessDecision`, `RowAccessTerm`, `FieldUse`, `FieldAccessLevel` and `RecordAccessMeta` (§2), are STABLE: unions are additive-only and new interface members stay optional. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md).
- `rbacService.resolveEffectiveOrganization?(input)` (types `ResolveEffectiveOrganizationInput`, `EffectiveOrganizationResolution` in `@open-mercato/shared/lib/access`): STABLE, additive, optional method; OSS `RbacService` does not implement it. When present, `resolveFeatureCheckContext` delegates to it (input `{ auth, tenantId, cookieOrganizationId, headerOrganizationId, requiredFeatures, method }`, output `{ organizationId, allowedOrganizationIds, adjusted, outsideScope? }`); when absent the decision is unchanged. `FeatureCheckContext` gains optional `adjusted` / `outsideScope`, and `resolveFeatureCheckContext` accepts an optional `method`. Request header `x-om-effective-organization` (uuid, invalid values ignored) and response header `x-om-organization-adjusted: 1` (reads only) are additive and appear only when an override acts; error codes 409 `ORGANIZATION_SELECTION_ADJUSTED` (writes) and 403 `ORGANIZATION_OUTSIDE_SCOPE` are returned only on the override's decision. `bindRouteFeatureContext` / `getRouteFeatureContext` (`RouteFeatureContext`), `InterceptorContext.effectiveOrganizationId` (optional, request-scope interceptors), `registerApiRequestHeaderProvider` (`@open-mercato/ui/backend/utils/api`) and `PageAccessProvider` / `usePageAccessContext` (`@open-mercato/ui/backend/access/PageAccessContext`) are STABLE, additive. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S3, §S4.
- `QueryOptions.accessSubject?: AccessSubject` (`@open-mercato/shared/lib/query/types`): STABLE, additive, optional. Ignored unless an `accessScopeQueryHook` is registered; then both query engines require it for governed entities (`AccessSubjectRequiredError`), reject `omitAutomaticTenantOrgScope` on a governed entity for a non-system subject, and AND the decision's terms into every scoping site (root, joined aliases, count). UMES `reapplyScopeGuards` gains an optional fourth `original` argument and keeps the original subject. `BasicQueryEngine` and `HybridQueryEngine` constructors gain an optional trailing `accessScopeQueryHook` resolver. `makeCrudRoute` passes the subject on list/export and appends an `access:` cache-key segment only for restricted decisions. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S1.
- Field access (`accessScopeFieldHook`): `AccessScopeFieldHook.maskValue?(entityId, field)` is STABLE, additive, optional; `projectRows` must be idempotent. When a field hook is registered, both query engines call `validateQuery` for callers that pass `accessSubject` (filter, search and sort fields; `collectQueryFieldUse` / `validateQueryFieldAccess` in `@open-mercato/shared/lib/query/field-access`), and `makeCrudRoute` validates the ORM fallback branch and projects list, detail and export responses after enrichers, `afterList` and `after` interceptors. A denied query answers 403 `{ error, code: 'ACCESS_FIELD_QUERY_DENIED' }` (new, additive error code; i18n key `api.errors.fieldQueryDenied`). On PUT, a top-level body field whose value equals the hook's `maskValue` is dropped before the write. `BasicQueryEngine` and `HybridQueryEngine` constructors gain an optional trailing `accessScopeFieldHook` resolver. With no field hook registered, responses and SQL are unchanged. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S5.
- Search record access (`@open-mercato/shared/modules/search`): `SearchOptions.accessSubject?`, `SearchOptions.accessRestrictions?` (type `SearchAccessRestriction`), `SearchStrategy.supportsAccessTerms?`, `SearchServiceOptions.resolveAccessHooks?` / `resolveEntityTable?` / `resolveSearchableEntityTypes?` (type `SearchAccessHooks`), an optional fourth `PresenterEnricherFn` argument (`PresenterEnricherContext`), `VectorDriver.supportsAccessTerms?` with `VectorDriverQuery.filter.accessRestrictions?`, `SearchIndexerOptions.resolveExcludedIndexFields?`, and `LogicalRankedSearchInput.buildAccessPredicate?` (token provider contract) are STABLE, additive, optional. With no `accessScopeQueryHook` registered, or an `unrestricted` decision, `SearchService` passes options through unchanged and the token/pgvector SQL is identical. With a hook, the subject comes from `accessSubject` or is derived from `viewer.auth`; without either, governed entity types return no results. Strategies without `supportsAccessTerms` (Meilisearch fulltext, chromadb, qdrant) never receive restricted or denied types. Changing a provider's `excludedIndexFields` requires reindexing the entity type through the existing reindex job. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S2.
- Request-scope `after` interceptors: the API dispatcher now runs `after` hooks of `scope: 'request'` interceptors (same matching and ordering as `before`) on 2xx responses only. JSON object bodies may be rewritten (`merge`/`replace`) or replaced with a new status via the additive `InterceptorAfterResult.statusCode?` (200-599; request scope only, route-scope runners ignore it; a non-2xx status ends the chain). Streaming and other non-JSON responses pass through untouched; hooks are told via the additive `InterceptorContext.responseKind?: 'json' | 'stream' | 'other'` and their result is ignored. Response headers and cookies are preserved. `runApiInterceptorsAfter` gains an optional `scope` argument and `runRequestScopeAfterInterceptors` (`@open-mercato/shared/lib/crud/request-after-interceptors`) is new; both STABLE, additive. Without a request-scope `after` hook the dispatcher never reads the response body. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S7.
- Background access subject and activation: the job payload key `accessSubject` with `withAccessSubject` / `readAccessSubject` / `accessSubjectSchema` (`@open-mercato/shared/lib/access/job`), `StreamExportInput.accessSubject?`, `StartDataSyncRunInput.accessSubject?`, `SyncEngine.runExport`'s optional fourth `options` argument, `accessSubject?` on the bulk deal job payloads, and `GeneratorPlugin.required?` (`@open-mercato/shared/modules/generators`) are STABLE, additive, optional. Workers without a carried subject fall back to the job owner or a named system subject; with no `accessScopeQueryHook` registered reads are unchanged. A `generators.ts` that fails to load now logs a warning instead of being skipped silently; one whose source contains `required: true` fails `yarn generate`. `yarn mercato db migrate` grants default role features of newly enabled modules once per tenant through the `module_configs` ledger `auth` / `default_role_features_applied` (opt out with `OM_AUTO_GRANT_MODULE_ROLE_FEATURES=false`); `sync-role-acls` is unchanged. Spec: [record access extension seams](.ai/specs/2026-12-10-record-access-extension-seams.md) §S9, §Activation.
- `tenantEncryptionService` ([record][p2]): with encryption on and no usable key, encrypt/decrypt throw `EncryptionUnavailableError` (503), never write plaintext or return ciphertext, unless `OM_ENCRYPTION_UNAVAILABLE_POLICY=plaintext` allows the write. A `getDek`/`createDek`- or `getWriteDek`-only replacement, or a `getDek` override, keeps legacy key selection via the `serviceKeys.ts` bridge until `getDek` is removed; callers MUST use it, not require Phase 2 methods.

**OAuth2 grant core** ([full record](UPGRADE_NOTES.md#oauth2-grant-lifecycle-core-2026-10-12)):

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

These records remain part of this contract: their surfaces, classifications and commitments stay binding. Full text is in [UPGRADE_NOTES.md](UPGRADE_NOTES.md#compatibility-change-records). If you are reading this guide in a standalone app, see the [upstream compatibility change records](https://github.com/open-mercato/open-mercato/blob/main/UPGRADE_NOTES.md#compatibility-change-records). For a new record, add it there, add an index line here, and state every lasting rule in its category above. Emergency Security Exception entries still go at the end of this document.

- [Per-User Integration Credentials (2026-05-26)](UPGRADE_NOTES.md#per-user-integration-credentials-2026-05-26)
- [Spec C — Provider Push Delivery (2026-05-27)](UPGRADE_NOTES.md#spec-c--provider-push-delivery-2026-05-27)
- [Command Interceptor HTTP Status (2026-08-06)](UPGRADE_NOTES.md#command-interceptor-http-status-2026-08-06)
- [Canonical API Interceptor Route Identity (2026-10-04)](UPGRADE_NOTES.md#canonical-api-interceptor-route-identity-2026-10-04)
- [CRUD Foreign-Key Violations Answer 409 (2026-09-07)](UPGRADE_NOTES.md#crud-foreign-key-violations-answer-409-2026-09-07)
- [CRUD Unique-Constraint Violations Answer 409 (2026-09-26)](UPGRADE_NOTES.md#crud-unique-constraint-violations-answer-409-2026-09-26)
- [Encrypt Path Rejects Wrong-Key Ciphertext (2026-09-11)](UPGRADE_NOTES.md#encrypt-path-rejects-wrong-key-ciphertext-2026-09-11)
- [Module Registry Registration Listeners (2026-08-12)](UPGRADE_NOTES.md#module-registry-registration-listeners-2026-08-12)
- [Data Sync Start Control Applicability (2026-09-02)](UPGRADE_NOTES.md#data-sync-start-control-applicability-2026-09-02)
- [Error Reporting Policy (2026-09-08)](UPGRADE_NOTES.md#error-reporting-policy-2026-09-08)
- [Data Sync Retry, Resume and Run Again (2026-09-16)](UPGRADE_NOTES.md#data-sync-retry-resume-and-run-again-2026-09-16)
- [Customers Quick-Create Injection Spot Bridge (2026-09-16)](UPGRADE_NOTES.md#customers-quick-create-injection-spot-bridge-2026-09-16)
- [Atomic Auth Command Replay (2026-10-04)](UPGRADE_NOTES.md#atomic-auth-command-replay-2026-10-04)
- [Organization Update Preserves Omitted Hierarchy Fields (2026-10-01)](UPGRADE_NOTES.md#organization-update-preserves-omitted-hierarchy-fields-2026-10-01)
- [Arbitrary-Precision Money and FX Rates (2026-10-08)](UPGRADE_NOTES.md#arbitrary-precision-money-and-fx-rates-2026-10-08)
- [Staff Logout Runs Without A Valid Access Token (2026-10-13)](UPGRADE_NOTES.md#staff-logout-runs-without-a-valid-access-token-2026-10-13)
- [OAuth2 Grant Lifecycle Core (2026-10-12)](UPGRADE_NOTES.md#oauth2-grant-lifecycle-core-2026-10-12)
- [Staff Logout Uses Post/Redirect/Get (2026-11-05)](UPGRADE_NOTES.md#staff-logout-uses-postredirectget-2026-11-05)
- [CRUD Enrichers Receive the Record Organization (2026-12-04)](UPGRADE_NOTES.md#crud-enrichers-receive-the-record-organization-2026-12-04)
- [KMS-Unavailable Policy Phase 2 (2026-12-04)][p2]
- [KMS-Unavailable Policy Phase 3 (2026-12-06)][p3]
- [PostgreSQL Search-Token Provider (2026-12-09)](UPGRADE_NOTES.md#postgresql-search-token-provider-2026-12-09)

---

## Passkey MFA Verification Payload (2026-08-14)

#3852 removed the non-cryptographic `PasskeyProvider` verification shape from enterprise security. This STABLE category 7 break uses the [Emergency Security Exception](#emergency-security-exception).

**Classification.** This public `MfaProviderInterface.verifySchema` union shape was client-validatable and covered by an enterprise legacy-compatibility test. Its removal is a STABLE break authorized by the security exception.

**Exception requirements, as met by this change:**

|Requirement|How it is satisfied|
|---|---|
|1. Qualifying condition argued|See *Why the deprecation protocol does not apply* below — both values the removed shape compared are disclosed by the server, so accepting it *is* the bypass|
|2. Narrowest removal, no retained vulnerable branch|Only `verifyPayloadSchema` and the two non-cryptographic acceptance paths are deleted. The `{ response }` path, the challenge TTL check and the signature-counter update are untouched, and **no flag, config toggle or opt-in keeps the old shape reachable**|
|3. Steps 4 and 5|[`UPGRADE_NOTES.md`][up] `0.6.7 → 0.7.0` (client *and* operator actions); spec [`.ai/specs/enterprise/2026-08-14-passkey-mfa-require-webauthn-assertion.md`](.ai/specs/enterprise/2026-08-14-passkey-mfa-require-webauthn-assertion.md) § Migration & Backward Compatibility|
|4. Dated entry|This section|
|5. Maintainer sign-off|PR carries the `security` label; the waiver is called out in the PR body for explicit human approval|

|Surface|Change|Classification|
|---|---|---|
|API request shape (`POST /api/security/mfa/verify`, `POST /api/security/sudo/verify`, `methodType: 'passkey'`)|`payload` must be `{ response }` carrying a WebAuthn assertion. The `{ credentialId, challenge }` alternative is removed and now answers `401`|✗ BREAKING (deliberate — see rationale)|
|Provider contract (`MfaProviderInterface.verifySchema` for `passkey`)|`verifyPayloadSchema` narrows from a union to a single object requiring `response`|✗ BREAKING for a caller that validated against the exported schema|
|Verification behavior|A verified `verifyAuthenticationResponse` is the only route to a positive verdict; an absent verify context is a rejection rather than a `credentialId` comparison|✗ BREAKING for a client that skipped `/api/security/mfa/prepare`|
|Failure mode|A payload that fails the schema, and an assertion the verifier throws on, return `false` instead of throwing — so they answer the documented `401` and count toward the challenge attempt limit instead of logging a `500` that skipped lockout|✓ Strictly safer (no verdict flips from negative to positive)|
|API route URLs, HTTP methods, response schemas, database schema, event IDs, ACL features, DI names, CLI commands|No change|✓ n/a|

**Why the deprecation protocol does not apply.** The server discloses both fields compared by the removed request shape. A bridge would keep login MFA and sudo step-up bypassable for another minor release.

**Migration path.** Send `startAuthentication()` output as `payload.response`. The first-party `PasskeyChallengeVerify` component already does, so shipped UIs are unaffected. Credentials enrolled through the setup path's client-supplied `publicKey` shortcut are **not** reliably rendered unusable by this change — depending on what the client supplied, such a row holds either a key nobody can sign with or a keypair the enroller controls, and the second kind produces assertions this change accepts. That shortcut is a separate open surface (#5296); operator-facing remediation is in [`UPGRADE_NOTES.md`][up].

## Query-index scope (2026-08-28)

[Reindex/catalogue contracts and migration][up].

## 2026-10-01 — Passkey enrollment (#6800)

STABLE `PUT /api/security/mfa/provider/passkey`: unverified keys bypass verification; a bridge preserves the exploit. [@haxiorz approved waiver/migration](https://github.com/open-mercato/open-mercato/pull/6824#issuecomment-6505351158).

Clients use WebAuthn; operators audit key provenance, re-enroll with recovery. [Spec](.ai/specs/enterprise/2026-10-01-passkey-enrollment-require-webauthn-attestation.md); [migration](UPGRADE_NOTES.md#090--091-unreleased).

## Discord AI Proposals (2026-10-13)

[Waiver](UPGRADE_NOTES.md#discord-proposals)

---

## Attachment owner access (2026-10-01, #6726)

STABLE HTTP/service BREAK (403/404/504), Documents only: org-wide files bypass sharing; bridging would retain disclosure. Discovery/schema additive. [Migration](UPGRADE_NOTES.md#documents-attachments-enforce-owner-permissions-at-host-urls-6726); [spec](.ai/specs/2026-10-01-attachment-access-resolvers.md). [@haxiorz: steps 1–3 waived; migration acknowledged](https://github.com/open-mercato/open-mercato/pull/6829#issuecomment-6505350022).

## #7220

[Cache fix][up]

---

## Public pay links (2026-10-27, #7823)

STABLE API §7: `GET /api/checkout/pay/:slug` omits admin fields; retaining them preserves disclosure. Client/operator migration: [notes][up]. @haxiorz [approved](https://github.com/open-mercato/open-mercato/pull/8087#issuecomment-6505348826) on 2026-10-29: steps 1–3 waived for all 18 admin fields; client/operator migration acknowledged.

## #3805 2026-10-31

STABLE tools/execute writes bypass approval; no bridge. [Migrate](UPGRADE_NOTES.md#issue-3805)

## Workflow List Pagination Bounds (2026-10-29, #7534)

STABLE API (§7): supported `limit=101`/`offset=100001` now return 400. Unbounded reads/offsets amplify authenticated resource use; bridging retains it. Emergency Security Exception: named human maintainer approval required before merge; no automated waiver.

Migration: clients page/filter and handle 400; operators deploy, no DB/config changes. [Details](UPGRADE_NOTES.md#workflow-list-pagination-bounds-7534); [spec](.ai/specs/implemented/2026-04-14-code-based-workflow-definitions.md).

## SCIM rate limiting (2026-10-27)

SCIM adds 429/503 before credentials; honor Retry-After. Optional `beforeAuth: ApiRouteBeforeAuth` is additive. See [contract and migration](.ai/specs/enterprise/implemented/SPEC-ENT-004-2026-02-19-sso-directory-sync.md#migration--backward-compatibility).

## Encrypted search contexts (#7872)

STABLE: omit encrypted custom fields. Missing/failing resolver excludes all. A bridge leaks fields. Named waiver pending. [Migration](.ai/specs/2026-10-30-search-build-context-encrypted-custom-fields.md).

## Compose encryption (2026-11-01, #7231)

STABLE: unsafe keys/HTTP Vault rejected; bridges retain exposure. [Migration][up].
Named human waiver of steps 1–3 required.

## Encryption maintenance (2026-11-02 #6767; 2026-11-12)

Stop writers; restart replicas. Owner-approved Core unprotected rotation: `--acknowledge-unprotected-key-rotation`. [Flags, migration, stable formats][up].

## Attachment owner access on direct readers (2026-11-03, #6282)

STABLE behavior BREAK, protected owners only (e.g. Documents): the `attachments.*` AI tools, chat `attachmentIds`, the pending-action recheck, `catalog.draft_description_from_media` and Messages compose, reply and draft linking deny protected attachments the caller may not access, and CLI, worker and MCP processes whose generated bootstrap registrations are missing or fail to load deny every direct read and refuse attachment writes; without it they bypass the #6726 owner policy, and a bridge would keep that bypass. New exports and optional tool context and Messages link fields are additive; the spec lists them. [Migration](UPGRADE_NOTES.md#ai-attachment-tools-ai-chat-attachments-and-messages-linking-enforce-attachment-owner-policies-6282); [spec](.ai/specs/2026-11-03-attachment-direct-reader-owner-access.md). Human maintainer waiver: PENDING.

## #7809 2026-11-06

STABLE CLI: production defaults/policy bypass preserve exposure; steps 1–3 waived by @pkarw. [Migration and approval](.ai/specs/2026-11-06-production-bootstrap-credentials.md).

## File-agent attachment read authorization (2026-11-10, #9117)

STABLE: nonempty inputs require principal/owner read access; bridges retain disclosure. [Migration/spec](UPGRADE_NOTES.md#file-agent-attachment-inputs-enforce-read-permissions-9117). Steps 1–3 waived by @pkarw on 2026-11-13.

## 2026-11-07 — Private next-interaction subjects (#8888)

STABLE shared projections return NULL for private email subjects and unresolved historical linked names. Keys, types, scheduling, manual names and authorized readers stay. A bridge leaks subjects. Clients use unnamed fallbacks and authorized reads. Apply the idempotent repair and rebuild declared query indexes and configured search providers before reopening reads. See `.ai/specs/2026-11-07-private-next-interaction-projections.md` and UPGRADE_NOTES. [@pkarw waived steps 1–3](https://github.com/open-mercato/open-mercato/pull/8973#issuecomment-6852915966) on 2026-11-13.

## Credential writes (2026-11-13, #8582)

FROZEN schemas/STABLE CLI+service+API: policy bypass is the vulnerability; a bridge retains it. Piotr Karwatka (@pkarw) waived steps 1–3. [Scope, approval, migration](.ai/specs/2026-11-12-credential-policy-enforcement.md#migration--backward-compatibility).

## Comment authors (2026-11-12, #8759)

STABLE command/API: unrestricted attribution permits forgery; a bridge retains it. Piotr Karwatka (@pkarw) waived steps 1–3 for #8782. [Migration](UPGRADE_NOTES.md#customer-comment-update-attribution-8759).

## 2026-11 — CRUD security (#3827, #9154, #9106)

STABLE API limits sorts, deleted rows, labels and global reads. Relation options need owner policy (2026-11-24). Bridges leak data. Use Staff timesheets. Named waiver pending. [Upgrade][up].

## 2026-11-19 — Entity translation authorization (#9139)

STABLE translation API/localization require target permissions and registered text fields. A bridge leaks data. [Migration](UPGRADE_NOTES.md#entity-translation-authorization-and-field-registration-9139). [Piotr Karwatka (@pkarw) waived steps 1–3 on 2026-11-20](https://github.com/open-mercato/open-mercato/pull/9970#issuecomment-7042760775).

## MFA audit (2026-11-15, #9144)

STABLE `security.mfa.method.remove`: bridging retains seed disclosure and factor restoration.
Steps 1–3 waiver awaits named human approval. Clients re-enroll; operators purge
history and rotate factors: [migration](UPGRADE_NOTES.md#mfa-removal-audit-history-9144).

## SSO authority (2026-11-15, #9014)

STABLE SSO/SCIM APIs and `SsoConfigService`/`ScimTokenService` reject configs/tokens without a live authorized author (403). A bridge permits escalation. Pass `actorUserId` in direct calls, re-save configs, and reissue tokens. [Piotr Karwatka (@pkarw) waived steps 1–3 on 2026-11-20](https://github.com/open-mercato/open-mercato/pull/10070#issuecomment-7042761315). [Upgrade](UPGRADE_NOTES.md#sso-configuration-and-scim-authority-9014); [Spec](.ai/specs/enterprise/2026-11-15-sso-authority-ceiling.md).

## #9118 (2026-11-13)

STABLE settings PUT rejects masked keys on URL change; bridges leak keys. [Spec](.ai/specs/enterprise/2026-07-11-agent-web-search-tool.md). Steps 1–3 [waived by @kmrosiek](https://github.com/open-mercato/open-mercato/pull/9438#issuecomment-7583965661).

## 2026-11-22 — Attachment assignment label authorization (#10336)

STABLE attachment API/helper shapes stay. Optional labels/links need tenant/org scope to prevent disclosure. Pass verified auth or use assignment metadata. [Upgrade](UPGRADE_NOTES.md#attachment-assignment-label-authorization-10336) and [spec](.ai/specs/2026-07-05-attachment-metadata-assignment-layout.md#security-follow-up-10336).

## #10331 #10332 (2026-11-23)

STABLE UMES/SQL: bridge keeps flaws. [Fix][up].

## 2026-11-24 — Trace ingest

STABLE API: legacy signatures leave org unverified. Rotate scoped keys and reuse workflow run IDs. [Migration][up]. Named waiver pending.

## 2026-11-25 — Encrypted custom field writes

STABLE encrypted tenant custom-field writes return 503 without a data key to prevent plaintext storage. Restore key access, retry, and review historical values. [Migration](UPGRADE_NOTES.md#encrypted-tenant-custom-field-writes-require-a-usable-key) · [Spec](.ai/specs/2026-11-25-encrypted-custom-field-write-availability.md). Named waiver pending.

## MCP HTTP session token, no fallback (2026-11-14, #5173)

STABLE: remove header-only HTTP auth. An opt-in retains the bypass. Named waiver pending. [Migration](UPGRADE_NOTES.md#mcp-http-tool-calls-require-a-per-user-session-token-no-fallback-5173).

## Workflow events (2026-11-20, #9134)

STABLE configs: opt-in and instance scope. A bridge retains the bypass. [Upgrade][up].

## 2026-11-25 — MCP Code Mode

STABLE `execute`: set direct or use typed tools. A bridge preserves implicit writes. Named waiver pending.

## #9142 (2026-11-26)

STABLE task fields. A bridge retains bypass. Waiver due. [Guide](UPGRADE_NOTES.md#task-fields-9142).

## #8165 (2026-12-02)

STABLE `GET /api/workflows/work-inbox` adds optional `meta.sourceIssues` and page-scoped diagnostics; ADDITIVE-ONLY `WorkInboxSourceProvider.bounded`. List-only providers are reported and bridged through `list` for one minor; `list` is `@deprecated`. [Guide](UPGRADE_NOTES.md#bounded-work-inbox-pagination-8165).

## #10684 (2026-12-02)

STABLE SSO: initiate needs HRD `handoff`, HRD and activation need a verified domain, `SsoService.initiateLogin` needs a binding. Bridge: `OM_SSO_LEGACY_INITIATION` (off, one minor). Named waiver pending. [Guide](UPGRADE_NOTES.md#sso-domain-ownership-10684).

## #10599 (2026-12-02)

STABLE instigator audit route: 403 for others' chains without `audit_logs.view_tenant`. Bridge leaks. Named waiver pending. [Guide](UPGRADE_NOTES.md#instigator-audit-10599).

## #10604 (2026-12-02)

STABLE security: tenant-wide enforcement/sudo writes 403 for org-restricted admins; narrower scopes only tighten; ADDITIVE-ONLY scope fields. Bridge escalates. Named waiver pending. [Guide](UPGRADE_NOTES.md#security-scope-precedence-10604).

## #10605 (2026-12-02)

STABLE `actionRisk` only raises; ADDITIVE-ONLY server `risk` tiers, undeclared = `high`. Bridge trusts agents. Named waiver pending. [Guide](UPGRADE_NOTES.md#agent-auto-approval-risk-10605).

## #7530 (2026-12-02)

ADDITIVE-ONLY `handleOidcCallback` `options` and `mfaChallenge` result; STABLE callback sends enrolled users to MFA. No bridge. Named waiver pending. [Guide](UPGRADE_NOTES.md#sso-local-mfa-7530).

## #10609 (2026-12-02)

STABLE signal routes refuse reserved keys, internal names and engine-owned waits. A bridge retains forgery. Waiver due. [Guide](UPGRADE_NOTES.md#signal-payloads-10609).

## 2026-11-26 — Vector-index entity authorization (#10693)

STABLE `GET /api/search/index` needs entity view and org scope. A bridge leaks rows. [Migration](UPGRADE_NOTES.md#vector-index-entity-authorization-10693) · [Spec](.ai/specs/2026-11-26-vector-index-entity-authorization.md). Named waiver pending.

## Staff credential email (2026-11-27, #10594)

STABLE superadmin reset/invite email uses the instance provider. Tenant fallback retains exposure. Named waiver pending. [Migration](.ai/specs/2026-06-03-pluggable-email-providers.md).

## 2026-11-27 — Staff and organization boundaries (#10503, #10543)

STABLE APIs §7 require org grants (403 for explicitly empty scope). Grant scope and handle 403. Email changes via `PUT /api/auth/profile` need current-password proof and reauthentication. ADDITIVE-ONLY schema §8 uses owner-unique partition codes. Rehome incompatible references. A bridge retains unscoped access or unverified changes. [Migration and specs][up]. Named waiver pending.

## [System keys (2026-11-25)](UPGRADE_NOTES.md#system-dictionary-preservation-10341)

STABLE PATCH/DELETE. Backports need a named waiver.

## #10788 (2026-11-26)

STABLE audit scope. Bridge leaks. Waived by @kmrosiek. [Guide](UPGRADE_NOTES.md#audit-log-scope-10788).

## Staff/ACL grant ceilings (2026-11-26, #10687, #10598)

STABLE staff/ACL writes cap target grants. Bridging permits unauthorized writes. @kmrosiek cleared waiver. [Migration, spec and decision][up].

## Profile email change notice and passwordless policy (2026-12-02, #8678)

STABLE `PUT /api/auth/profile`: an email or password change by an account without a local password returns 403 (was 400); a committed email change notifies the old address. Shapes and URLs unchanged. [Migration](UPGRADE_NOTES.md#profile-email-change-notice-8678) · [Spec](.ai/specs/2026-11-04-profile-email-step-up.md#migration--backward-compatibility). Named waiver pending.

## 2026-11-05 — #8760

STABLE HTTP private bytes require `attachments.view`; a bridge preserves the bypass.
[Migration/spec](.ai/specs/2026-11-05-private-attachment-read-permission.md).
Steps 1–3 [waived by @pkarw](https://github.com/open-mercato/open-mercato/pull/8774#issuecomment-6829115158).

## Portal MFA (2026-12-02)

ADDITIVE sign-in and extension contracts. [Migration](UPGRADE_NOTES.md#customer-portal-second-factor-sign-in-branch).

## 2026-12-02 — #11545

STABLE: message attachments require participant access. A bridge leaks private files. [Migration][up]. Named waiver pending.

## 2026-12-03 — #11582

STABLE credentials service throws for a blob no key opens, not `{}`; a bridge would keep callers overwriting unreadable secrets. Steps 1–3 [waived by @kmrosiek (PR author)](https://github.com/open-mercato/open-mercato/pull/11582#issuecomment-7384840166). Not waived: a `getDek`-only `tenantEncryptionService` stays bridged (§9). [Guide](UPGRADE_NOTES.md#kms-unavailable-phase1-dual-key-read).

## 2026-12-03 — #11603

STABLE: empty audit-log access scope returns no rows. No waiver. [Migration][up].

## Workflow milestone browser event (2026-12-07, #11886)

FROZEN event payload (§5). The browser stream for `workflows.instance.milestone_reached` omits the `data` field. The field can carry private workflow output, and keeping it in the browser payload during a deprecation window would continue disclosing that output. Server subscribers retain the full event.

Browser clients should use the instance identifier and milestone metadata, then fetch any details they are authorized to read from the workflow API. Operators should update custom browser listeners before deploying and review any downstream handling of previously streamed workflow data. No database or configuration changes are required. See the [upgrade notes][up] and the [batch specification](.ai/specs/2026-12-07-server-side-security-boundaries.md#migration--backward-compatibility). Named core-team acknowledgment of the Emergency Security Exception is pending.

## Search reindex conflict progress (2026-12-07, #11886)

STABLE API response (§7). `POST /api/search/reindex` still returns `409` for an existing fulltext reindex job, but omits the formerly required `lock` object when that job is outside the caller's permitted organization scope. The object contains job action, start time, elapsed time and counts. Continuing to return that same object through a bridge would itself continue disclosing another organization's job progress; this is the narrow surface proposed for the Emergency Security Exception. Progress for a job the caller may see retains its previous shape. No other response field, status or endpoint is removed by this exception.

Clients must treat `lock` as optional and display the generic conflict error when it is absent instead of dereferencing `response.lock.startedAt` or other progress fields. Operators must deploy updated progress consumers first, audit any previously retained foreign-job progress and verify both hidden foreign progress and unchanged authorized progress. A rollback that restores foreign progress reintroduces the disclosure and is not a compatibility bridge. No database migration or configuration flag is required. See the [upgrade notes](UPGRADE_NOTES.md#server-side-authorization-and-execution-checks) and [batch specification](.ai/specs/2026-12-07-server-side-security-boundaries.md#migration--backward-compatibility). Named core-team acknowledgment of this specific API-response exception is pending; documentation and automatic review do not supply that acknowledgment.

## 2026-12-08 — #11831

ADDITIVE-ONLY database schema (§8) `search_tokens` compact keyed HMAC cutover & STABLE CLI (§13) key-less preflight/init exit 78 & server bootstrap fail-closed (`OM_SEARCH_ENABLED=true`). Bridge retains reversible PII hashes. Steps 1–3 [waived by @kmrosiek](https://github.com/open-mercato/open-mercato/pull/11916#issuecomment-7513004276). [Migration][up].
