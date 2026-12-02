# Backward Compatibility Contract

Every listed surface is a **public contract**. Changes MUST follow the deprecation protocol or block merge as **breaking changes**.

[up]: UPGRADE_NOTES.md

## Deprecation Protocol

1. **Never remove or rename** a public contract surface in a single release.
2. **Deprecate first**: add `@deprecated` JSDoc with migration guidance and the target removal version.
3. **Provide a bridge**: re-export the old name/path, accept the old signature, or keep the old behavior alongside the new one for at least one minor version.
4. **Document in UPGRADE_NOTES.md**: every deprecation and every removal must be listed with migration instructions.
5. **Spec requirement**: any PR that modifies a contract surface MUST reference a spec (in `.ai/specs/`) that includes a "Migration & Backward Compatibility" section.

### Emergency Security Exception

**Only steps 1–3** are waived when the removed contract surface *is itself* the vulnerability: retaining it alongside its replacement leaves the flaw exploitable throughout deprecation. Merely enabling insecure usage does not qualify; continued acceptance of the old shape must **be** the exploit.

All conditions below MUST hold; otherwise use the ordinary protocol. Authors or reviewers cannot grant this exception.

1. **The qualifying condition is argued, not asserted.** The PR names the surface, the vulnerability, and why a bridge release would keep it reachable.
2. **Remove only what closes the hole.** No unrelated tightening, and **no vulnerable branch retained** through a partial bridge, flag, config toggle or opt-in.
3. **Steps 4 and 5 still apply in full.** An `UPGRADE_NOTES.md` entry with both client *and* operator migration instructions, and a spec under `.ai/specs/` or `.ai/specs/enterprise/` with a "Migration & Backward Compatibility" section.
4. **A dated entry is added at the end of this document**, recording the surface, its classification, the qualifying argument, and the migration path.
5. **A maintainer signs off on the exception by name.** The PR carries the `security` label and a human maintainer approval that acknowledges the waiver; an automated review cannot clear it.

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
- `SearchModuleConfig`: `entities` — MUST NOT remove; `SearchEntityConfig.entityId` — MUST NOT remove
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
|`onModulesRegistered(listener)`|`@open-mercato/shared/lib/modules/registry`|MUST keep accepting a single listener and returning an unsubscribe function; MUST keep notifying synchronously after `setGlobalModules()`; MUST stay fail-soft for a listener that throws or rejects. Full contract: [spec](.ai/specs/2026-08-12-module-registry-registration-listeners.md)|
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

### 4. Import Paths (STABLE)

All documented import paths in the "When You Need an Import" table and in package AGENTS.md files are public API. If a module is moved internally, the old import path MUST be re-exported for backward compatibility with a `@deprecated` annotation.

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

## Per-User Integration Credentials (2026-05-26)

`.ai/specs/2026-05-21-email-integration-foundation.md` adds optional per-user credential rows for separate Gmail/IMAP mailboxes in one tenant. All changes are additive and pass contract checks above:

|Surface|Change|Classification|
|---|---|---|
|Type interface (`IntegrationScope`)|New **optional** field `userId?: string \|null`|✓ ADDITIVE (Type interface, optional field)|
|Database schema|New nullable column `integration_credentials.user_id uuid` via additive migration `Migration20260526154136`, plus partial unique index `integration_credentials_user_lookup_idx` on `(integration_id, organization_id, tenant_id, user_id)` `WHERE user_id IS NOT NULL AND deleted_at IS NULL`|✓ ADDITIVE (NULL default; the partial index leaves existing tenant-wide rows untouched)|
|`createCredentialsService` API|`getRaw` / `resolve` / `save` / `saveField` signatures unchanged; when `scope.userId` is falsy the lookup filter pins `user_id = NULL`, reproducing the prior tenant-wide behaviour exactly|✓ Behaviour-preserving for existing callers|

**Migration path for existing tenants**: no action required. Existing integrations keep their single `user_id IS NULL` row and resolve exactly as before; only callers that pass `scope.userId` (the new per-user channels) read or write user-scoped rows.

---

## Spec C — Provider Push Delivery (2026-05-27)

`.ai/specs/implemented/2026-05-27-email-integration-inbound-reliability-and-threading.md` adds provider push delivery to communication channels. All changes are additive and pass contract checks above:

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

---

## Command Interceptor HTTP Status (2026-08-06)

`.ai/specs/2026-08-06-command-interceptor-http-status.md` lets a command interceptor's deliberate rejection carry an HTTP status and body, so a business block surfaces as (for example) `422` instead of a generic `500`. **All changes are additive** and pass the contract-surface checks above:

|Surface|Change|Classification|
|---|---|---|
|Type interface (`CommandInterceptorBeforeResult`)|Two new **optional** fields: `status?: number`, `body?: Record<string, unknown>`|✓ ADDITIVE (Type interface, optional fields)|
|Function signature (`CommandInterceptorError` constructor)|New **optional** second parameter `options?: { status?, body?, cause? }`|✓ ADDITIVE (optional parameter appended; every `new CommandInterceptorError(message)` call site compiles and behaves identically)|
|Function return types (`runCommandInterceptorsBefore`, `runCommandInterceptorsBeforeUndo`)|Returned `error` widens from `{ message: string }` to `{ message: string; status?: number; body?: Record<string, unknown> }`|✓ ADDITIVE (a widened return type is safe for readers; callers reading `.message` are unaffected)|
|Import path / exports (`@open-mercato/shared/lib/commands`)|New exports: `isCommandInterceptorError`, `getCommandInterceptorHttpRejection`, `CommandInterceptorErrorOptions`, `CommandInterceptorHttpRejection`. `CommandInterceptorError` keeps its existing export|✓ ADDITIVE (new exports, nothing removed or renamed)|
|HTTP response shapes (`makeCrudRoute` handlers, `POST /api/audit_logs/audit-logs/actions/undo`) — the two transports that shipped with the original spec|A rejection **that sets a status** answers with it; a rejection that sets none keeps the byte-identical generic `500` (CRUD) / `400 Undo failed` (undo)|✓ Behaviour-preserving for existing interceptors (regression-tested in `crud-factory.test.ts` and `undo.route.test.ts`)|
|HTTP response shapes (direct `commandBus.execute` routes) — the transport rollout in [#5181](https://github.com/open-mercato/open-mercato/pull/5181) (issue [#5097](https://github.com/open-mercato/open-mercato/issues/5097))|The same mapping now reaches every first-party transport that owns its `try/catch`: 80 branches across 67 `packages/core` route files, one inline branch in `packages/enterprise/.../security/api/profile/password`, one inline branch in `packages/channel-discord/.../api/channels/[id]/ai-auto-reply`, and six module-level error mappers (`handleCheckoutRouteError`, `handleDocumentsRouteError`, `mapSudoError`, `mapMfaError`, `mapEnforcementError`, `mapSecurityUsersError`) covering 14 further bus-calling routes in `checkout`, `enterprise`-security and `documents`. A rejection that sets **no** status keeps each route's byte-identical historical answer, as do `CrudHttpError`, `ZodError` and optimistic-lock conflicts|✓ Behaviour-preserving for existing interceptors (pinned per response shape by behavioural tests in each affected package, and held against regression by the static guard `packages/core/src/__tests__/command-interceptor-http-coverage.test.ts`)|
|HTTP response shapes — deliberately **not** covered|17 routes call the bus where no `catch` can receive the rejection (tracked in [#5435](https://github.com/open-mercato/open-mercato/issues/5435)), and the two `eudr` batch routes (`plots/import`, `product-mappings/suggestions/apply`) keep their published `HTTP 200` + `failed[]` contract because every bus call there sits behind a per-item `catch`|✓ No change (both exemption lists are asserted in both directions by the static guard, so neither can rot silently)|
|Database schema, event IDs, ACL features, DI names, CLI commands|No change|✓ n/a|

**Migration**: no action required. The capability is opt-in per rejection — an interceptor that never sets `status` produces exactly the responses it produced before. Interceptors that want a deliberate status add `status` (and optionally `body`) to the `{ ok: false, message }` verdict they already return. First-party transports that call `commandBus.execute` inside their own `try/catch` **now do** honour the contract as of [#5181](https://github.com/open-mercato/open-mercato/pull/5181): every such route consults `getCommandInterceptorHttpRejection(err)` — directly, or through the module-level error mapper it already delegates to — immediately after its `isCrudHttpError` branch, or first in the `catch` where there is none, and the static coverage guard fails when a new bus-calling route ships without it. Third-party transports honour the same contract in the same two lines via `getCommandInterceptorHttpRejection(err)`, which validates the status is an integer in 400-599 before returning it.

---

## Canonical API Interceptor Route Identity (2026-10-04)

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

---

## CRUD Foreign-Key Violations Answer 409 (2026-09-07)

Deleting a user who had customised their sidebar failed on the `user_sidebar_preferences` / `sidebar_variants` foreign keys and surfaced as a generic `500`. The fix clears those rows in `auth.users.delete`, gives both FKs `ON DELETE CASCADE`, and teaches `makeCrudRoute` to recognise a Postgres foreign-key violation (SQLSTATE 23503). **All changes are additive** and pass the contract-surface checks above:

|Surface|Change|Classification|
|---|---|---|
|Import path / exports (`@open-mercato/shared/lib/db/pg-errors`)|New exports `isForeignKeyViolation(err)` and `getForeignKeyViolationConstraint(err)`|✓ ADDITIVE (new exports, nothing removed or renamed)|
|HTTP response shapes (`makeCrudRoute` handlers)|A handler that throws a Postgres foreign-key violation now answers `409 { error, code: 'FOREIGN_KEY_VIOLATION', requestId }` with an `x-request-id` header, where it previously answered the generic `500 { error, message, requestId }`. The constraint name is logged and reported to telemetry but never returned to the client. Every other error class keeps its byte-identical historical answer|⚠️ Behaviour change for one error class only. No retained response loses a field, but a client that treated the old `500` as retryable now receives a non-retryable `409`. Regression-tested in `crud-factory.test.ts`|
|Database schema (`user_sidebar_preferences_user_id_foreign`, `sidebar_variants_user_id_foreign`)|Both constraints are dropped and recreated with `on update cascade on delete cascade` (`Migration20260907120000_auth`). No table or column is added, renamed, removed or retyped, and `down()` restores each constraint to its original definition|✓ ADDITIVE-ONLY compatible (delete behaviour widened, nothing narrowed)|
|Command behaviour (`auth.users.delete`, `auth.users.create` undo)|The dependent-row cascade also clears `user_sidebar_preferences` and `sidebar_variants`. Those rows are not captured by `UserUndoSnapshot`, so undoing a user delete restores the user, roles, ACLs and custom fields but not the sidebar customisation. `user_consents` is deliberately left untouched|✓ Behaviour-preserving for every delete that succeeded before; deletes that previously failed with `500` now succeed|
|Event IDs, ACL features, DI names, CLI commands|No change|✓ n/a|

**Migration**: no action required. A client that branched on `5xx` for foreign-key failures should treat `409` with `code: 'FOREIGN_KEY_VIOLATION'` as the same condition; it was never retryable.

---

## CRUD Unique-Constraint Violations Answer 409 (2026-09-26)

Relinking an email interaction (`PUT /api/customers/interactions`) onto a CRM record that already had the same `external_message_id` hit the partial unique index `customer_interactions_email_dedupe_uq` and surfaced as a generic `500` ([#6467](https://github.com/open-mercato/open-mercato/issues/6467)). `makeCrudRoute` already mapped foreign-key violations (SQLSTATE 23503) to `409`; this extends the same mapping to unique violations (SQLSTATE 23505). **All changes are additive** and pass the contract-surface checks above:

| Surface | Change | Classification |
|---------|--------|----------------|
| Import path / exports (`@open-mercato/shared/lib/db/pg-errors`) | `isUniqueViolation(err)` is hardened to walk the MikroORM `cause`/`previous` chain (previously checked only the top-level error). New export `getUniqueViolationConstraint(err)` | ✓ ADDITIVE (widened detection, new export; nothing removed or renamed) |
| HTTP response shapes (`makeCrudRoute` handlers) | A handler that throws a Postgres unique-constraint violation now answers `409 { error, code: 'UNIQUE_VIOLATION', requestId }` with an `x-request-id` header, where it previously answered the generic `500 { error, message, requestId }`. The constraint name is logged and reported to telemetry but never returned to the client. The `error` message is now routed through `translate('errors.unique_violation', ...)` instead of a hardcoded string. Every other error class keeps its byte-identical historical answer | ⚠️ Behaviour change for one error class only. No retained response loses a field, but a client that treated the old `500` as retryable now receives a non-retryable `409`. Regression-tested in `crud-factory.test.ts` and `pg-errors.test.ts` |
| Database schema, event IDs, ACL features, DI names, CLI commands | No change | ✓ n/a |

**Migration path for existing modules**: no action required. A client that branched on `5xx` for unique-constraint failures should treat `409` with `code: 'UNIQUE_VIOLATION'` as the same condition; it was never retryable. The widened `isUniqueViolation`/`getUniqueViolationConstraint` exports are also consumed by `communication_channels` and `query_index`, which get the same chain-walking detection for free.

---

## Encrypt Path Rejects Wrong-Key Ciphertext (2026-09-11)

`TenantDataEncryptionService.encryptFields` treats "already encrypted" as "decrypts under the current DEK" — a deliberate anti-forgery choice ([#2720](https://github.com/open-mercato/open-mercato/issues/2720)). Real ciphertext sealed under a *different* key failed that check too and was encrypted a second time, producing a nested envelope that no read path can undo, plus a lookup hash computed over ciphertext ([#5951](https://github.com/open-mercato/open-mercato/issues/5951)). That write is now rejected:

|Surface|Change|Classification|
|---|---|---|
|Import path / exports (`@open-mercato/shared/lib/encryption/aes`)|New export `isEncryptedPayloadShape(value)` — a key-free structural check (`<iv>:<ct>:<tag>:v1` with a 12-byte IV, 16-byte tag and non-empty ciphertext). Explicitly NOT an "is this encrypted" oracle; the shape is forgeable|✓ ADDITIVE (new export, nothing removed or renamed)|
|Function behaviour (`encryptEntityPayload` / `encryptFields`)|A field holding a structurally well-formed envelope that does not decrypt under the current DEK now raises `TenantDataEncryptionError` with code `WRONG_KEY`, where it previously returned a payload containing a nested envelope. Signature, return type and every other input keep their byte-identical historical behaviour|⚠️ Behaviour change on one previously-corrupting path. `WRONG_KEY` was already declared in `TenantDataEncryptionErrorCode` and emitted nowhere, so no existing handler changes meaning. Regression-tested in `tenantDataEncryptionService.test.ts`|
|Encryption-at-rest guarantee (#2720)|Unchanged. Nothing is ever stored verbatim: a forgery whose shape is not length-valid (the check is length-based, not content-based) still fails the structural check and is encrypted as ordinary plaintext, and a length-valid one is rejected rather than persisted|✓ Preserved (pinned by the retained `#2720` test cases)|
|CLI behaviour (`mercato entities rotate-encryption-key`, `… backfill-system-encryption`)|A row whose ciphertext opens under neither `--old-key` nor the current tenant key is reported and skipped instead of rewritten; the backfill no longer passes already-encrypted columns to the encrypt path. Rows that rotated or backfilled successfully before are unaffected|✓ Behaviour-preserving for every row that succeeded before; a row that was previously corrupted is now skipped instead — `rotate-encryption-key --old-key` reports it in the run summary, while `backfill-system-encryption` and `rotate-encryption-key` without `--old-key` skip it silently (see UPGRADE_NOTES.md)|
|DB schema, API routes, event IDs, ACL features, DI names|No change|✓ n/a|

**Migration**: no action required. Operationally, a write touching a record whose encrypted field is sealed under a stale key now fails loudly until the rotation is finished (`mercato entities rotate-encryption-key --old-key …`) or the sealing DEK is restored — a deliberate trade of availability for integrity, since the previous outcome was silent, undetectable corruption. This change does not repair envelopes that were already nested before the upgrade.

---

## Module Registry Registration Listeners (2026-08-12)

[Registry listener spec](.ai/specs/2026-08-12-module-registry-registration-listeners.md) adds a public subscription to the module registry so a cache derived from the module list can drop what it built from an incomplete one ([#5103](https://github.com/open-mercato/open-mercato/issues/5103)). **All changes are additive** and pass the contract-surface checks above:

|Surface|Change|Classification|
|---|---|---|
|Function signatures|New export `onModulesRegistered(listener)` on `@open-mercato/shared/lib/modules/registry`|✓ ADDITIVE (new function)|
|Type definitions|New export `ModulesRegisteredListener = (modules: Module[]) => void \|PromiseLike<void>`|✓ ADDITIVE (new type, no rename)|
|`registerModules(modules)`|Signature, return type, and synchronous behavior unchanged; it now also notifies listeners after the reconciliation it already performed|✓ Behaviour-preserving for existing callers|
|Import paths|None — both exports ship from the existing registry path|✓ No change|
|Event IDs, API routes, DB schema, DI names, ACL features, notification IDs, CLI commands, generated files|No change|✓ n/a|

**Contract commitments**: listeners are notified synchronously after `setGlobalModules()` (so `getModules()` is readable inside a listener) and only when the registered set actually changed, as decided by an immutable per-registration snapshot of module ids, top-level contract keys and array-valued contract elements. Accessor-declared contracts are never invoked by that snapshot and always count as changed. The contract is fail-soft on both paths: a synchronous throw and an asynchronous rejection are each observed and logged, and neither can fail `registerModules()`. Change detection MAY become more sensitive without a deprecation cycle (over-invalidation only drops a warm cache); it MUST NOT become less sensitive, since that direction serves a stale registry.

**Migration**: no action required. Nothing subscribes unless a module opts in, and with no subscribers the notification iterates an empty set. Test suites that call `registerModules()` MUST clear `__openMercatoModulesRegistrySnapshot__` alongside the two pre-existing registry globals, because all three survive `jest.resetModules()`.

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

## Data Sync Start Control Applicability (2026-09-02)

[Start-control spec](.ai/specs/2026-09-02-data-sync-adapter-start-controls.md) lets a `DataSyncAdapter` declare, per entity type, which of the Data Sync dashboard's manual-start controls apply, so the dashboard stops offering controls that cannot mean anything for the selected entity type. **All changes are additive** and pass the contract-surface checks above:

|Surface|Change|Classification|
|---|---|---|
|Type definitions (§2)|New optional method `DataSyncAdapter.supportsStartControl?(control, entityType)`; new exported type `DataSyncStartControl = 'fullSync' \|'batchSize'`|✓ ADDITIVE (optional member, new type — same shape as the `persistsSharedCursor` and `runParameters` additions before it)|
|Import paths (§4)|New module `data_sync/lib/start-controls.ts` exporting `resolveStartControlMap`, `applicableStartControls`, `StartControlMap`, `StartControlApplicability`, `DATA_SYNC_START_CONTROLS`|✓ ADDITIVE (new path; nothing moved or re-exported)|
|API route URLs (§7)|`GET /api/data_sync/options` items gain a `startControls` object; `POST /api/data_sync/run` is unchanged and keeps honouring `fullSync` and `batchSize` whatever an adapter declares|✓ ADDITIVE (new optional response field, no request-shape change)|
|Auto-discovery, function signatures, event IDs, widget spot IDs, DB schema, DI names, ACL features, notification IDs, CLI commands, generated files|No change|✓ n/a|

**Contract commitments**: only an explicit `false` removes a control, so an adapter that declares nothing — or whose predicate returns anything else — renders the same form and sends the same request body as before. A predicate that throws is treated as *applies*, because `api/options.ts` resolves every registered adapter in one response and one broken predicate must not take the dashboard down for the rest. The `startControls` map is sparse and keyed only by the adapter's own `supportedEntities`; a missing entry means every control applies, so a client that ignores the field behaves exactly as today. The declaration governs what the dashboard **offers**, never what the run API **accepts** — that separation MUST hold for any future change here, or an API client posting `fullSync: true` would silently stop getting a full run.

**Migration path for existing adapters**: none. The method is optional and defaults to prior behaviour.

## Error Reporting Policy (2026-09-08)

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

## Data Sync Retry, Resume and Run Again (2026-09-16)

[Retry/resume spec](.ai/specs/2026-09-16-data-sync-retry-resume-actions.md) splits the Data Sync dashboard's single overloaded "Retry" button into three named operator actions — **Retry** (labelled **Resume** on a cancelled run), **Retry from the beginning**, and **Run again** — and states, on the run detail page, where a retry would resume. **All changes are additive** and pass the contract-surface checks above:

ADDITIVE (§2/§4): `data_sync/lib/resume-point.ts` exports `resolveResumePoint`, `isRetryableRunStatus`, `ResumePoint` (`none` / `noCommittedBatch` / `resumes`) and `ResumePointRun`. Nothing is renamed, moved or re-exported. All other contract categories are unchanged, including database schema, snapshots and the vestigial `paused` status.

API (§7): `POST /api/data_sync/runs/[id]/retry` and `POST /api/data_sync/run` retain their fields, statuses and errors. The UI now sends the already-supported `fromBeginning: true` and reads existing `cursor` / `initialCursor` / `batchesCompleted` fields, returned by list/detail GET routes since 2026-08-12.

**Contract commitments:** `supportsStartControl('fullSync', entityType)` governs dashboard offers, never API acceptance ([existing contract](#data-sync-start-control-applicability-2026-09-02)). Retry's `fromBeginning: true` and run's `fullSync: true` both request a null start cursor and MUST behave identically. Adapter restrictions only hide the UI action; API clients retain the escape hatch. Tightening either endpoint requires §7 deprecation.

`ResumePoint` deliberately has no `fromBeginning` variant: retry resolves `previous.cursor ?? resolveStartCursor(...)`, whose fallback reads shared `sync_cursors` state absent from the run row. Even a run without committed batches may resume from an earlier run's cursor. `noCommittedBatch` MUST mean only "this run committed nothing", never a retry position. Only a future additive `retryStartCursor` field could supply that position; it remains out of scope.

**Migration path for existing adapters and clients**: none. The module is new, every endpoint is unchanged, and an adapter or API client that ignores all of this behaves exactly as before.

## Customers Quick-Create Injection Spot Bridge (2026-09-16)

[Quick-create spec](.ai/specs/2026-09-16-customers-quick-create-injection-spot-bridge.md) binds the sales document form's Person/Company quick-create dialogs to the customers module's declared `crud-form:customers.person` / `…company` hosts. The dialogs previously had no `injectionSpotId`, so `CrudForm` auto-derived `crud-form:customers.customer_entity` (§6, FROZEN) there instead.

|Surface|Change|Classification|
|---|---|---|
|Widget Injection Spot IDs (§6)|`CrudForm` gains an additive `legacyInjectionSpotId?: string` prop. When set, its header/body/field widgets are dual-published alongside the primary `injectionSpotId`'s — `crud-form:customers.customer_entity` stays live on these two dialogs via the bridge, so nothing that already targets it stops rendering|✓ ADDITIVE (bridge, not a removal — see Deprecation Protocol steps 1–3)|
|Widget Injection Spot IDs (§6)|The two dialogs now also publish `crud-form:customers.person` / `…company` (previously published only by the person/company detail pages)|✓ ADDITIVE ("MAY add new spot IDs to new or existing pages")|
|Context passed to widgets at `crud-form:customers.person` / `…company`|These hosts' widgets now also mount with `operation: 'create'` and no `recordId` on the two quick-create dialogs, for the first time — previously always `operation: 'update'` with a concrete `recordId`|Disclosed in [`UPGRADE_NOTES.md`][up] "Action for module authors"; not itself a contract surface change (§6 permits "new optional context fields", and `operation`/`recordId` were always part of the injection context shape)|
|Type definitions (§2)|New optional `CrudForm` prop `legacyInjectionSpotId?: string`|✓ ADDITIVE|

**Deprecation window.** `legacyInjectionSpotId` is scoped to these two call sites and intended for removal after at least one minor version (Deprecation Protocol step 1), tracked in the spec's Changelog and in `UPGRADE_NOTES.md`. No maintainer waiver was needed — nothing is removed by this change.

### 2026-10-01 — Passkey enrollment (#6800)

STABLE `PUT /api/security/mfa/provider/passkey`: unverified keys bypass verification; a bridge preserves the exploit. [@haxiorz approved waiver/migration](https://github.com/open-mercato/open-mercato/pull/6824#issuecomment-6505351158).

Clients use WebAuthn; operators audit key provenance, re-enroll with recovery. [Spec](.ai/specs/enterprise/2026-10-01-passkey-enrollment-require-webauthn-attestation.md); [migration](UPGRADE_NOTES.md#090--091-unreleased).

## Atomic Auth Command Replay (2026-10-04)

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

---

## Organization Update Preserves Omitted Hierarchy Fields (2026-10-01)

`directory.organizations.update` treated an omitted `parentId` as `null` and an omitted `childIds` as `[]`, so a partial update — notably `PUT /api/directory/organization-branding`, which sends only logo fields — detached the organization from its parent and orphaned its children. Omitted hierarchy fields are now preserved:

|Surface|Change|Classification|
|---|---|---|
|Command behaviour (`directory.organizations.update`)|`parentId` is written and validated only when present in the input; children are reconciled only when `childIds` is present. Explicit `parentId: null` and `childIds: []` still clear. With `childIds` present and `parentId` omitted, listing the current parent answers `400 Child cannot equal parent` (it answered `400 Cannot assign ancestor as child`)|⚠️ Behaviour change on a previously-corrupting path. A caller that omitted the fields to clear the hierarchy must send the explicit values. Regression-tested in `updateOrganization.partial-hierarchy.test.ts` and `TC-DIR-018`|
|API routes (`PUT /api/directory/organizations`, `PUT /api/directory/organization-branding`)|Same URLs, request schema (`organizationUpdateSchema` already declares both fields optional) and response shapes|✓ No shape change|
|Database schema, event IDs, ACL features, DI names, CLI commands|No change|✓ n/a|

**Migration**: send `parentId: null` / `childIds: []` where clearing is intended. Trees flattened before the upgrade are not repaired (see UPGRADE_NOTES.md).

---

## Arbitrary-Precision Money and FX Rates (2026-10-08)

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

---

## Staff Logout Runs Without A Valid Access Token (2026-10-13)

`POST /api/auth/logout` answered `401` before its handler ran once the access token expired, so the remember-me session was never revoked ([#7225](https://github.com/open-mercato/open-mercato/issues/7225)). It now declares `requireAuth: false`, like the portal logout:

|Surface|Change|Classification|
|---|---|---|
|API route gating|`requireAuth` `true` → `false`; the handler revokes only the sessions its own cookies identify|⚠️ Narrow relaxation: missing/unverifiable token or no cookie got `401`, now `307` (UPGRADE_NOTES.md)|
|URL, method, response shape|Unchanged|✓ n/a|
|`auth.logout` event|Emitted only for a verified staff `auth_token` (now incl. MFA-pending); `session_token`-only revocation emits none|✓ No ID or payload change|
|Database schema, ACL features, DI names, CLI commands|No change|✓ n/a|

**Migration**: none. A client that read a logout `401` as "already signed out" gets the redirect instead.

## Discord AI Proposals (2026-10-13)

[Waiver](UPGRADE_NOTES.md#discord-proposals)

---

## OAuth2 Grant Lifecycle Core (2026-10-12)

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

## Staff Logout Uses Post/Redirect/Get (2026-11-05)

`POST /api/auth/logout` returns 303 instead of 307, even without cookies ([#7383](https://github.com/open-mercato/open-mercato/issues/7383)). It supersedes the October entry. The shared helper defaults to 307.

**Migration:** Accept 303 and follow `Location: /login` with GET. Revocation, cookie expiry, route URL/method, auth events and schema are unchanged. [Spec](.ai/specs/2026-11-05-logout-post-redirect.md#migration--backward-compatibility) · UPGRADE_NOTES.md.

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

STABLE `PUT /api/auth/profile`: a sensitive change (real email change or new password) by an account without a local password returns 403 with an identity-provider/administrator message instead of 400 "Current password is incorrect". A committed email change also sends a best-effort notice to the previous address. Request/response shapes and URLs are unchanged. [Migration](UPGRADE_NOTES.md#profile-email-change-notice-8678) · [Spec](.ai/specs/2026-11-04-profile-email-step-up.md#migration--backward-compatibility). Named waiver pending.
