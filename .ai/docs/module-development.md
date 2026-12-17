# Module Development Quick Reference

> Linked from the root `AGENTS.md` (Task Router → Module Development). All paths use `src/modules/<module>/` as shorthand. See `packages/core/AGENTS.md` for full details.

## Auto-Discovery Paths

- Frontend pages: `frontend/<path>.tsx` → `/<path>`
- Backend pages: `backend/<path>.tsx` → `/backend/<path>` (special: `backend/page.tsx` → `/backend/<module>`)
- API routes: `api/<method>/<path>.ts` → `/api/<path>` (dispatched by method)
- Subscribers: `subscribers/*.ts` — export default handler + `metadata` with `{ event, persistent?, id? }`
- Workers: `workers/*.ts` — export default handler + `metadata` with `{ queue, id?, concurrency? }`

## Optional Module Files

| File | Export | Purpose |
|------|--------|---------|
| `index.ts` | `metadata` | Module metadata |
| `cli.ts` | default | CLI commands |
| `di.ts` | `register(container)` | DI registrar (Awilix) |
| `acl.ts` | `features` | Feature-based permissions |
| `setup.ts` | `setup: ModuleSetupConfig` | Tenant initialization, role features, customer role features |
| `runtime.ts` | `runtime: ModuleRuntime` | Process-wide runtime started once per process (worker loop, broker subscription, poller) — SPEC-072 |
| `ce.ts` | `entities` | Custom entities / custom field sets |
| `search.ts` | `searchConfig` | Search indexing configuration |
| `events.ts` | `eventsConfig` | Typed event declarations |
| `extension-points.ts` | `extensionPoints` | Canonical serializable UI host declarations for generated UMES facts |
| `form-sections.ts` | `crudFormExtensions`, `crudFormSections` | CrudForm section extension declarations and optional hand-written host facts and adapters |
| `translations.ts` | `translatableFields` | Translatable field declarations per entity |
| `notifications.ts` | `notificationTypes` | Notification type definitions |
| `notifications.client.ts` | — | Client-side notification renderers |
| `generators.ts` | `generatorPlugins` | Generator plugin declarations for additional aggregated output files |
| `ai-tools.ts` | `aiTools` | MCP AI tool definitions |
| `ai-agents.ts` | `aiAgents` | AI agent definitions (chat/object runtimes, tool allowlists, mutation policy) |
| `api/interceptors.ts` | `interceptors` | API route interception hooks (before/after) |
| `encryption.ts` | `defaultEncryptionMaps` | Field-level encryption maps per entity |
| `data-exit.ts` | `dataExit` / default | Tenant export and explicit GDPR tenant-return policy |
| `privacy.ts` | `privacy` / default | GDPR privacy data classes (`dataClasses`) and reasoned `exemptTables` |
| `data/entities.ts` | — | MikroORM entities |
| `data/validators.ts` | — | Zod validation schemas |
| `data/extensions.ts` | `extensions` | Entity extensions (module links) |
| `widgets/injection/` | — | Injected UI widgets |
| `widgets/injection-table.ts` | — | Widget-to-slot mappings |
| `widgets/components.ts` | `componentOverrides` | Component replacement/wrapper/props override definitions |
| `data/enrichers.ts` | `enrichers` | Response enrichers for data federation |

## CrudForm section policies

1. Find the published `crud-form:<hostId>` and its supported variant and operation. Add one `defineCrudFormExtension` for that host to the module-root `form-sections.ts` export `crudFormExtensions`. Import the builders from `@open-mercato/ui/backend/crud-form-extensions`.
2. Use `add`, `hide`, `replace`, or `modify` for sections. Use `field.add`, `field.patch`, and `field.remove` on field-granular sections. Keep labels and validation messages as i18n keys. Leave a field's store omitted to inherit its section store or the default custom-field store.
3. Run `yarn generate` with the same enabled modules on server and browser. Review the compiled summary and commit `form-sections.revisions.json`. Resolve competing contributions with an exact `overrides.forms.sections` selector in `modules.ts`, or mask the address with `null`.
4. Verify the configured form, its guarded write, and the behavior when its overrides are masked. Use `crudFormSections` with `defineCrudFormSections` for hand-written capabilities, custom host adapters, and independent mutation surfaces. Conventional single-resource CRUD factories can publish a `derivedHosts` entry with `defineCrudRouteSectionHost`.

The [Todo showcase](../../apps/mercato/src/modules/example/form-sections.ts) demonstrates the supported operations. See the [required leaf coverage reference](../../apps/mercato/src/modules/example/references/crud-form-extensions/required-coverage.md) for blocked forms and the [typed configuration example](../../apps/mercato/src/modules/example/references/module-overrides.reference.ts) for masking one section.

See the [wrapper and advanced recipes](../../apps/docs/docs/framework/admin-ui/crud-form.mdx#server-verified-section-policies), the [framework spec](../specs/2026-10-22-crudform-section-overrides-framework.md), and the [non-production parity fixture](../qa/fixtures/crudform-section-policy/README.md).

## Module Rules

- API routes MUST export `openApi` for documentation generation
- CRUD routes: use `makeCrudRoute` with `indexer: { entityType }` for query index coverage
- Write operations: implement via the Command pattern (see `packages/core/src/modules/customers/commands/*`)
- App modules: never import `commands/*` from `di.ts`, `cli.ts` or `setup.ts`; move shared code into `lib/`. CLI and worker processes bundle each generated registry separately, so such a command file is evaluated twice and its module-level state is duplicated (#8634). Outside development the command registry keeps the first handler and warns; `yarn generate` warns about the import. Process-wide app state belongs on `globalThis` under a `Symbol.for(...)` key.
- Feature naming convention: `<module>.<action>` (e.g., `example.view`, `example.create`).
- setup.ts: always declare `defaultRoleFeatures` when adding features to `acl.ts`; grant admin and any appropriate default roles automatically, then run `yarn mercato auth sync-role-acls` so existing tenants receive the new ACLs
- Every module with guarded routes or pages MUST declare features in `acl.ts` — never ship an empty `acl.ts` with `requireRoles` guards
- Custom fields: use `collectCustomFieldValues()` from `@open-mercato/ui/backend/utils/customFieldValues`
- Detail/read-model APIs that expose `customFields` MUST normalize response keys to bare field names via `normalizeCustomFieldResponse()` (for example `{ priority: 3 }`). Reserve `cf_` / `cf:` prefixes for request payloads, query-engine selectors, and form wiring.
- Events: use `createModuleEvents()` with `as const` for typed emit
- Translations: when adding entities with user-facing text fields (title, name, description, label), create `translations.ts` at module root declaring translatable fields. Run `yarn generate` after adding.
- Widget injection: declare in `widgets/injection/`, map via `injection-table.ts`
- UI extension hosts without an existing canonical event/entity/route/command/registry fact source belong in module-root `extension-points.ts`. Export `extensionPoints = defineModuleExtensionPoints({ moduleId, hosts })` and use `injectionExtensionHost`, `dataTableExtensionHost`, `crudFormExtensionHost`, or `componentExtensionHost` from `@open-mercato/shared/modules/widgets/extension-points`. The declaration must point to the binding call site and the call site must consume the declared ID; it is not a documentation-only inventory.
- Exact hosts declare the frozen ID; dynamic hosts declare a pattern with named parameters. Preserve aliases, fallbacks, context/data/scope contracts, activation, and byte-identical runtime IDs. Existing event/entity/API/command and specialized registry facts remain canonical and are referenced rather than copied into `extension-points.ts`.
- Generated module sheets expose correlated `UMES hosts` and `UMES contributions`; framework-owned shell/menu/dashboard/notification/integration targets live in the sibling framework extension catalog. Treat unresolved first-party target diagnostics as failures. DataTable base prefixes and helper-only/unbound CrudForm/DataTable IDs are not mountable extension points.
- Dashboard widget browser components MUST live in a `*.client.tsx` file loaded through a dynamic import (`lazyDashboardWidget(() => import('./widget.client'))`). The CLI bundler stubs local `*.client` **dynamic imports** out of its graph, so the owning `widget.ts` stays importable in Node while browser-only dependencies (charts, editors, anything reaching `next/dynamic`) never execute on CLI start. A static `import … from './widget.client'` in the server-side dashboard `widget.ts` is NOT stubbed and breaks every CLI entry point, including `yarn dev`. Injection widgets are excluded from the CLI registry and continue to follow their injection-specific `widget.ts` convention.
- Optional peer modules: resolve a non-required dependency inside `try/catch` (a per-module local `tryResolve` helper wrapping `container.resolve()`) and degrade when absent — never a hard `requires` on a module that should be optional. (Cross-module ORM relations and side-effect imports are already banned — see root `AGENTS.md` § Architecture.) Detail: `packages/core/AGENTS.md` → Cross-Module Coupling
- API interception: declare interceptors in `api/interceptors.ts`; keep hooks fail-closed and scoped by route + method
- Interceptors that narrow CRUD list results SHOULD prefer rewriting `query.ids` (comma-separated UUID list) instead of post-filtering response arrays
- Component replacement: use handle-based IDs (`page:*`, `data-table:*`, `crud-form:*`, `section:*`) for deterministic overrides
- Generated files split into two buckets — see [Generated Files: versioned vs ephemeral](#generated-files-versioned-vs-ephemeral):
  - **Ephemeral** (gitignored, regenerated on every `yarn generate`, wiped by `yarn clean-generated`): `apps/mercato/.mercato/generated/`, `packages/*/generated/`, `src/generated/`. Never edit manually and never depend on them being present in a fresh clone before `yarn generate` runs.
  - **Versioned** (committed `*.generated.ts` files living next to source — e.g. `apps/mercato/src/official-modules.generated.ts`, `packages/core/src/generated-shims/entities.ids.generated.ts`, `packages/ui/src/backend/fields/registry.generated.ts`): also never edit by hand, but they MUST stay in git because they encode source-of-truth state (module activation, frozen ID maps, registry shape) that must travel with the repo and survive `yarn clean-generated`.
- CLI, worker and scheduler processes compile the generated registries together with `src/modules.ts` and `src/di.ts` in one esbuild build with shared chunks (`.mercato/generated/chunks/`), so an app module reached from several registries is evaluated once per process, as in Next.js and Jest (#8634). Module-scope code in such a file runs once, when the first registry that reaches it is imported; never read registries (entity ids, modules, DI) at module scope, read them inside functions. If the shared build fails, the loader warns and compiles each registry separately, which duplicates module-level state again; `OM_DYNAMIC_LOADER_SHARED_CHUNKS=false` forces that legacy mode. Lazy imports (subscribers, workers, commands) become chunks loaded on first use; a rebuild prunes only chunks no process has loaded for 7 days, so restart long-lived workers after changing app code.
- New modules start strict on DS lint: the PR that scaffolds a module MUST add a full `error`-severity override block for the `om-ds/*` rules to the escalation section of `eslint.ds.config.mjs` (new code has no baseline debt — see `.ai/specs/2026-07-05-ds-lint-ci-escalation-and-alert-migration.md`, Workstream 2)
- Enable modules in your app’s `src/modules.ts` (e.g. `apps/mercato/src/modules.ts`)
- Run `yarn generate` after adding/modifying module files
- Agents MUST automatically run `yarn mercato configs cache structural --all-tenants` after enabling/disabling modules in `src/modules.ts`, adding/removing backend or frontend pages, or changing sidebar/navigation injection — stale `nav:*` cache and stale Turbopack module-graph fingerprints can both hide structural changes until they are purged. The structural command purges `nav:*` Redis keys and bumps mtimes on `.mercato/generated/*.generated.{ts,checksum}` so Turbopack re-evaluates the import graph without a dev-server restart. If Turbopack still serves a stale compiled chunk after that, run `yarn dev:reset` to clear `.mercato/next/dev` plus legacy `.next` caches and restart `yarn dev`.
- New integration providers MUST own their env-backed preconfiguration inside the provider package: implement preset reading/application in the provider module, apply it from `setup.ts`, expose a rerunnable provider CLI command when practical, and document the env variables. Do not add provider-specific preconfiguration logic to core modules.
- Privacy registry (`privacy.ts`): every new database table MUST be declared in the owning module's `privacy.ts` (`dataClasses` or `exemptTables` with a reason) so `privacy-table-coverage.test.ts` stays green and `privacy-coverage-baseline.json` never grows.
- AI agents: put definitions in `<module>/ai-agents.ts` and run `yarn generate`. Every agent declares `moduleId`, `label`, `executionMode`, `requiredFeatures`, `allowedTools`, `mutationPolicy`, and `defaultModel` (optional). See `packages/ai-assistant/AGENTS.md` and `/framework/ai-assistant/agents`.
- AI-driven mutations MUST go through `prepareMutation(...)` + pending-action approval; never write directly inside a mutation tool handler — the runtime fails closed if the approval contract is bypassed.
- AI provider keys: at least one of `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GOOGLE_GENERATIVE_AI_API_KEY` must be set. Per-module model overrides use `OM_AI_<MODULE>_MODEL` (uppercased module id).

## Generated Files: versioned vs ephemeral

The codebase has two categories of generated files. Both are auto-written by tooling and MUST NOT be hand-edited, but they live in different places for different reasons.

| Category | Where it lives | Tracked in git? | Survives `yarn clean-generated`? | Use it for |
|---|---|---|---|---|
| **Ephemeral** | `apps/mercato/.mercato/generated/`, `packages/*/generated/`, `src/generated/` (all matched by `.gitignore`) | No | No — wiped by the `generated`-directory sweep in `scripts/clean-generated.mjs` | Per-build artifacts that `yarn generate` re-emits deterministically from in-repo source (module registries, indexer barrels, OpenAPI types, etc.). Safe to delete; safe to re-run. |
| **Versioned** | Next to source as `<name>.generated.ts` / `<name>.generated.tsx` / `<name>-generated.d.ts` — e.g. `apps/mercato/src/official-modules.generated.ts`, `packages/core/src/generated-shims/entities.ids.generated.ts`, `packages/ui/src/backend/fields/registry.generated.ts`, `packages/ui/src/backend/icons/lucideRegistry.generated.tsx`, `packages/ai-assistant/src/modules/ai_assistant/lib/ai-{tools,agents}-generated.d.ts` | Yes | Yes — they are NOT inside any `generated/` folder and NOT inside `.mercato`, so the find-and-delete pattern doesn't match them | Source-of-truth state that must travel with the repo: module-activation config (`official-modules.json` → `official-modules.generated.ts`), frozen entity-id maps that protect against typos at type-check time, and registry shapes that other typed code imports. |

**Before moving a versioned generated file into a `generated/` folder:** read `.ai/specs/2026-05-19-official-modules-generated-location-decision.md` — `scripts/clean-generated.mjs` wipes every `generated/` folder, so a move requires coordinated changes to `.gitignore` and the clean script. Don't do it piecemeal.

## Privacy authoring (`privacy.ts` & DI drivers)

Every module, including tableless modules, MUST ship module-root `privacy.ts` and `data-exit.ts` with named and default exports typed as `PrivacyModuleDeclaration` and `DataExitModuleDeclaration`. Update both when extending a module. A tableless starter with no data or derived stores can declare `{ dataClasses: [] }` and `{}`. Classify new tables and register actual subject handlers in `di.ts` as data is added.

For retention, declare a `retentionSetting` with the `retention` capability or a reasoned `retentionPolicy` on every class. Link operational policies to module-owned `operationalRetention` schedules with unique `<moduleId>:<schedule>` keys and owned tables. Declare non-standard tenant-purge scope in `tenantPurge` on the module that owns the table. Use reasoned exemptions only after verifying table content and scope. Author tenant return separately in `data-exit.ts`, with explicit `gdprReturn` field and nested-path allowlists and scoped external-object enumerators where applicable.

For full authoring and verification guidance, see [the standalone module privacy guide](../../packages/create-app/agentic/guides/privacy.md).

1. **Declare every table or derived store.** Put tables holding personal data into `dataClasses` (`id: '<module>.<snake>'`, `subjectKinds`, `identifierKinds`, `tables`, `handler`, `eraseMode`, `erasePhase: 'dependant' | 'root' | 'post_erase'`, `eraseOrder`, `supportedEraseModes`, `capabilities`). Put configuration, catalog, statutory-ledger, or age-bounded operational tables into `exemptTables` with an explicit non-empty `reason`.
2. **Keep writes owner-scoped and idempotent.** Implement `countSubject`, `exportSubject`, and `eraseSubject` (or `postErase` for `post_erase` cleanup drivers) on the module's DI `PrivacyHandler`. Always read with `findWithDecryption`, filter by `scope.tenantId` (and `scope.organizationId` when set), never write on `opts.dryRun === true`, return `organizationId: row.organizationId ?? null` on every ref, and never import peer modules' ORM entities (use optional DI via `allowUnregistered: true`).
3. **Verify coverage and facts.** Run `yarn generate` and run `privacy-table-coverage.test.ts` (monorepo) or `src/__tests__/privacy-coverage.test.ts` (standalone app, zero baseline). The CLI generator publishes source-linked `privacy` metadata into module facts.
4. **Enterprise caller boundary.** OSS and app modules keep their `privacy.ts` declarations and DI handlers inert when Enterprise `data_exit` is absent or disabled. See `apps/mercato/src/modules/example/privacy.ts` and `apps/mercato/src/modules/example/lib/privacy.ts` for a worked reference.

## Audit payload redaction

For module-owned audit payloads that require masking or viewer authorization, follow the [audit redaction provider guide](../../apps/docs/docs/framework/commands/overview.mdx#audit-payload-redaction-providers). Start with `packages/core/src/modules/messages/di.ts` and `packages/core/src/modules/messages/lib/auditRedaction.ts` for scoped registration and batch authorization. Wire the protected prefix and DI key in `packages/core/src/modules/audit_logs/lib/actionLogRedaction.ts` so the absence of an optional module still suppresses its historical payloads. Cover list, export, custom history, and viewer-less lookups where applicable.
