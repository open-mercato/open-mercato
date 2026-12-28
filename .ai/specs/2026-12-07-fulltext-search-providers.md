# App-owned npm providers for full-text search

Extends: `.ai/specs/2026-07-24-search-architecture-clarification-and-evolution.md` — § B.2
Extends: `.ai/specs/2026-09-15-fulltext-driver-list-document-ids.md`
Extends: `.ai/specs/2026-11-21-row-aware-search-authorization.md`

## 📝 TLDR

Deployment operators will be able to install and select a full-text backend through an explicit server-side npm registration (`src/providers/fulltext.ts`). Extract the stock Meilisearch implementation into its own MIT-licensed workspace package (`@open-mercato/fulltext-meilisearch`) behind a full backward-compatibility bridge in `@open-mercato/search`, preserve existing deployments and index contents, expose the effective provider in Search settings, and add static `edition` gating to the shared provider contract. This is the shared host contract for OSS adapters (such as the Elasticsearch package proposed in [PR #10987](https://github.com/open-mercato/open-mercato/pull/10987)) and the companion commercial Enterprise search packages defined in [`.ai/specs/enterprise/2026-12-09-enterprise-fulltext-search-providers.md`](enterprise/2026-12-09-enterprise-fulltext-search-providers.md).

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
| --- | --- | --- |
| What is the scope relative to Elasticsearch? | This spec owns app registration, the stock extraction, and the settings/CLI contract. Elasticsearch request translation, mappings, package and build coverage remain with #10987. | One host registry and one operator surface give adapter authors a single contract. |
| How does the stock extraction ship? | Keep synchronous public exports and carry the extracted Meilisearch package as a compatibility dependency during the bridge window. | Existing hosts and consumers upgrade with their current imports, environment and indexes. Dependency-footprint gains from removing the bridge require a later release. |
| What happens when explicit configuration is unusable? | Reject invalid explicit configuration in search-consuming process bootstrap. Report runtime reachability separately. | Prevent web and workers from silently selecting different stores during an outage. |
| Can tenants select an engine? | Selection belongs to the deployment. Tenants retain their existing strategy and reindex settings. | Engine credentials, physical namespace and rollout belong to the operator. |

## 📝 Overview

Full-text engines power the optional typo-tolerant search strategy and maintain derived indexes. Deployment staff install and select engines. Tenant settings keep their existing strategy and visibility responsibilities. This OSS specification owns the host provider contract, static `edition` gating seam, settings/CLI diagnostics, and extraction of the stock Meilisearch adapter into its own MIT-licensed package (`@open-mercato/fulltext-meilisearch`). Commercial managed-cloud and SaaS adapters (Algolia, Amazon OpenSearch Service, Azure AI Search, and Google Cloud Vertex AI Search) are specified separately in the [Enterprise full-text search providers companion spec](enterprise/2026-12-09-enterprise-fulltext-search-providers.md).

## 📝 Problem Statement

The serving strategy builds Meilisearch directly and its application package includes the SDK. The settings route requires a host and key when reporting `configured`, although the runtime stock factory is activated by a host alone. Queue workers and CLI reindex/status need the same selection as the web request path. Evidence lives in [`di.ts`](../../packages/search/src/di.ts), the [driver factory](../../packages/search/src/fulltext/drivers/index.ts), the [settings route](../../packages/search/src/modules/search/api/settings/fulltext/route.ts), and the [full-text worker](../../packages/search/src/modules/search/workers/fulltext-index.worker.ts).

## 📝 Prior spec drift

- B.2 proposed wider backends, but the live factory only creates Meilisearch. The existing generic strategy and the `listDocumentIds` seam are available. The PostgreSQL token index supports encrypted list filters through its own lifecycle.
- The pending Elasticsearch proposal currently includes its own module-DI registration, selection rules and full-text Settings UI. When this host contract lands first, its remaining work consumes `src/providers/fulltext.ts` and the existing status DTO. When #10987 lands first, preserve its public factory registration, deployed selector IDs such as `elasticsearch`, and response aliases through a forwarding shim into the same registry. Reconcile conflicting selection/deprecation behavior before enabling either implementation for external packages. This family owns the implementation of the selector, the reusable registration path, and the full-text diagnostics. If it lands first, the #10987 implementation consumes those surfaces and delivers the Elasticsearch-specific adapter. If #10987 ships any public registry behavior first, adapt it through a single compatibility shim and retain its shipped aliases. [PR #10987](https://github.com/open-mercato/open-mercato/pull/10987)

## 📝 Proposed Solution

Follow the [infrastructure provider convention](../../apps/docs/docs/architecture/infrastructure-providers.mdx) for app-owned registration. Backstage demonstrates an optional engine package installed and added to an app, while the host retains indexing orchestration. Meilisearch tracks many writes as asynchronous tasks, so a migration needs a completion check against the actual engine in addition to checking queue depth. [Backstage search engines](https://backstage.io/docs/features/search/search-engines/) · [Meilisearch tasks API](https://specs.meilisearch.dev/specifications/text/0060-tasks-api.html)

### Selection

| Condition | Behavior |
| --- | --- |
| `FULLTEXT_DRIVER` is unset and `MEILISEARCH_HOST` is set | Keep legacy Meilisearch activation and options, including the stock keyless-host behavior where supported. |
| Selector and legacy host are unset | Full-text search remains unconfigured. Other strategies continue. |
| Selector names `meilisearch` or a registered provider | Resolve that registration and its settings once before search-dependent calls. The stock ID retains its current spelling. |
| Explicit ID is unknown, duplicate, incompatible, edition-blocked or has invalid settings | Fail search-dependent startup with a sanitized `FulltextProviderError` (`not_registered`, `contract_mismatch`, `enterprise_required`, `invalid_settings`) before evaluating the adapter loader. Unrelated CLI commands continue to start. |
| Selected backend becomes unavailable | Health reports unavailable. Reads use the existing hybrid behavior, and index mutations and reindex report failure or retry through their existing handling. No mutations go to another full-text engine. |

## 📝 Delta

### Capability: fulltext-search-providers

#### ADDED Requirement: Explicit app-owned engine registration

A search-consuming process SHALL select only the configured built-in or registered npm provider and use one provider generation for search, indexing, reconciliation and diagnostics.

##### Scenario: Standalone app installs a qualified provider

- WHEN its web server, indexing worker and search CLI run with the same explicit registration and valid settings
- THEN all three report the same provider ID and perform full-text work in the same deployment namespace.

##### Scenario: Explicit settings or provider health fail

- WHEN settings fail validation or the selected backend loses availability
- THEN startup reports invalid configuration or runtime reports unavailable, and queued writes never switch engines.

#### ADDED Requirement: Separate stock Meilisearch package with full backward compatibility

Open Mercato SHALL extract the stock Meilisearch implementation into an independently published MIT package (`@open-mercato/fulltext-meilisearch`) while keeping `@open-mercato/search`'s synchronous factories, public import paths, `MEILISEARCH_*` configuration, index layout, and existing deployments working without rebuilding indexes or rewriting call sites.

##### Scenario: Existing deployment upgrades without adding `src/providers/fulltext.ts`

- WHEN an existing app or direct consumer upgrades `@open-mercato/search` with `MEILISEARCH_HOST` set and `FULLTEXT_DRIVER` unset (or calls `createFulltextDriver` / `createMeilisearchDriver` directly)
- THEN `@open-mercato/search` delegates synchronously through the compatibility dependency `@open-mercato/fulltext-meilisearch`, preserving existing index names (`${indexPrefix}_${sanitizedTenantId}`), `_id` primary keys, payload layout, and keyless-host behavior with zero index rebuild.

##### Scenario: Explicit selection of an edition-gated package without Enterprise activation

- WHEN a deployment registers a provider whose static `openMercato.fulltextDriver.edition` is `'enterprise'` and selects it without Enterprise activation enabled
- THEN the host rejects selection with a sanitized `enterprise_required` error before invoking `load()`, `settings()`, or any vendor SDK, and never falls back to Meilisearch.

#### ADDED Requirement: Provider-aware operator status

The Search settings and CLI SHALL report the actual configured provider, status and available maintenance capabilities from the serving resolution.

##### Scenario: Provider is configured but unreachable

- WHEN the active provider cannot be reached
- THEN the settings page identifies it, shows a distinct unavailable state, and explains why index mutations cannot currently proceed without revealing credentials or internal endpoints.

## 📝 Architecture

### Provider contract, registration, and edition gating

- Place the dependency-light provider contract primitives (`defineFulltextProvider`, `FulltextProviderError`, `FullTextSearchDriver`, capability descriptors, and field-policy helpers) in `@open-mercato/shared/lib/search/fulltext-provider` so stock and external adapters never create a circular runtime dependency on `@open-mercato/search`. Re-export them from the canonical server-only entrypoint `@open-mercato/search/fulltext/provider`, which also owns host-side `defineFulltextProviderRegistration` and runtime registry resolution.
- `FulltextProviderError` carries `{ code, retryable, message }` with stable codes `not_registered`, `contract_mismatch`, `enterprise_required`, `invalid_settings`, `unavailable`, `timeout`, `auth_failed`, `partial_failure`, and `unsupported_operation`, and scrubs URL credentials, API keys, and bearer/SigV4 tokens before logging or returning diagnostics.
- Add an additive optional cursor-pagination method to `FullTextSearchDriver` (`packages/search/src/fulltext/types.ts` / `@open-mercato/shared/lib/search/fulltext-provider`):
  ```typescript
  listDocumentIdsPage?(
    entityId: EntityId,
    tenantId: string,
    options?: { cursor?: string | null; limit?: number; organizationId?: string | null },
  ): Promise<{ ids: string[]; nextCursor: string | null }>
  ```
  `FullTextSearchStrategy.listAllDocumentIds` prefers `listDocumentIdsPage` when implemented by the active driver (supporting cursor/PIT/keyset backends without O(N²) re-scans) and falls back to the existing offset-based `listDocumentIds` for backward compatibility.
- Every provider package exposes its `package.json` through `"./package.json": "./package.json"` with static manifest metadata:
  ```json
  "openMercato": {
    "fulltextDriver": {
      "contractVersion": 1,
      "id": "<scope>/<name>",
      "edition": "oss" | "enterprise",
      "legacyAliases": ["meilisearch"]
    }
  }
  ```
- Registrations in `<app-root>/src/providers/fulltext.ts` export `fulltextProviders` built with `defineFulltextProviderRegistration({ packageMetadata, load, settings })` pairing static package metadata, a literal lazy `load` import, and a settings callback. `defineFulltextProvider` binds `contractVersion: 1`, `packageVersion`, `id`, `edition`, a strict Zod settings schema, safe label and allowlisted field descriptors, lifecycle hooks (`create`, `close`), declared capabilities (`supportsPurge`, `supportsClearIndex`, `supportsRecreateIndex`, `supportsListDocumentIds`, `supportsListDocumentIdsPage`, `supportsGetDocuments`, `supportsIndexStats`, `supportsEntityCounts`, `tenancyModes`), and the operational `FullTextSearchDriver` shape.
- A generated manifest (`.mercato/generated/fulltext-providers.generated.ts` via `yarn generate`) imports `src/providers/fulltext.ts` from the web app and standalone template without scanning `node_modules` or executing loaders at generation time. The web server, queue workers, and search CLI initialize the same manifest before `createSearchServices`, covering both process-root and legacy DI.
- Before calling `settings()` or `load()`, the host validates static `packageMetadata` (`contractVersion === 1`, valid `scope/name` ID syntax, no duplicate registrations, no unauthorized reserved-name collisions) and checks `edition`:
  - `edition: 'oss'` packages activate freely in OSS and Enterprise deployments.
  - `edition: 'enterprise'` packages require Enterprise modules enabled (`OM_ENABLE_ENTERPRISE_MODULES`) in the OSS host pre-load check before `load()` is evaluated (throwing `FulltextProviderError('enterprise_required', { retryable: false })`); commercial packages may enforce additional commercial feature gates inside their own registration helper and factory.
- After `load()`, the host verifies the loaded definition's `contractVersion`, `packageVersion`, `id`, and `edition` match static `packageMetadata`, instantiates one selected adapter per process generation, and closes its resources during disposal. App settings pass secrets in memory only. Server errors and DTOs expose stable reason codes and setting names only.
- Registered IDs use `scope/name`, with built-in `'meilisearch'` resolving to `open-mercato/meilisearch` and any compatibility aliases already shipped by #10987. For optional maintenance features, the host exposes capability availability and declines unsupported destructive operations (`409`) before queueing work. Make read/write/health methods independently observable. Package tests import packed artifacts in a fresh standalone fixture.

### Stock Meilisearch package (`@open-mercato/fulltext-meilisearch`)

Extract the stock Meilisearch driver into a standalone MIT-licensed workspace package while keeping a zero-breaking-change compatibility bridge in `@open-mercato/search`:

| Attribute | Specification |
| --- | --- |
| Workspace & npm name | `packages/fulltext-meilisearch` · `@open-mercato/fulltext-meilisearch` |
| License & publishing | `MIT`, `"publishConfig": { "access": "public" }` |
| Manifest metadata | `"openMercato": { "fulltextDriver": { "contractVersion": 1, "id": "open-mercato/meilisearch", "edition": "oss", "legacyAliases": ["meilisearch"] } }` |
| Exports | `.` (`fulltextProvider`, `createMeilisearchDriver`, `testMeilisearchConnection`, `MeilisearchDriverOptions`), `./package.json` |
| Runtime dependencies | `meilisearch`, `@open-mercato/shared`, `zod` (owns the `meilisearch` SDK; ZERO runtime dependency on `@open-mercato/search`) |
| Compatibility dependency | `@open-mercato/search` depends on `@open-mercato/fulltext-meilisearch` during the bridge window so existing deployments and direct consumers upgrade without installing an extra package |
| Default app registration | Registered by default in `apps/mercato/src/providers/fulltext.ts` and `packages/create-app/template/src/providers/fulltext.ts`, with a built-in fallback registration in `@open-mercato/search` for upgraded apps lacking `src/providers/fulltext.ts` |

- **Dependency-cycle avoidance & CLI delegation:** Move `FullTextSearchDriver` types and `extractSearchableFields`, `extractHashOnlyFields`, `classifyFields`, `EncryptionMapEntry`, and `FieldExtractionConfig` to dependency-light subpaths under `@open-mercato/shared` with forwarding re-exports from `@open-mercato/search`, `@open-mercato/search/lib`, `@open-mercato/search/lib/field-policy`, `@open-mercato/search/fulltext/types`, and `@open-mercato/search/strategies`. Migrate `packages/search/src/modules/search/cli.ts` (`testMeilisearchCommand`) to call `testMeilisearchConnection` from `@open-mercato/fulltext-meilisearch` so `@open-mercato/search` contains zero direct `meilisearch` imports (preserving strict Yarn PnP / isolated `node_modules` compatibility).
- **Preserved public exports (BC bridge):** Keep every existing synchronous export at its exact subpath by delegating to `@open-mercato/fulltext-meilisearch`:
  - `@open-mercato/search` and `@open-mercato/search/strategies` and `@open-mercato/search/fulltext`: `createFulltextDriver`, `createMeilisearchDriver`, `MeilisearchDriverOptions`, and `FullTextSearchDriver*` types.
  - `@open-mercato/search/fulltext/drivers`: `createFulltextDriver`, `FulltextDriverFactoryOptions`, `createMeilisearchDriver`, `MeilisearchDriverOptions`.
  - `@open-mercato/search/fulltext/drivers/meilisearch`: `createMeilisearchDriver`, `MeilisearchDriverOptions`.
- **Byte-compatible index & payload contract:** The extracted package keeps identical index names (`${indexPrefix}_${sanitizedTenantId}`, default prefix `om`), `_id` primary key, `filterableAttributes` (`['_entityId', '_organizationId']`), `sortableAttributes` (`['_indexedAt']`), typo-tolerance settings, request timeout (`MEILISEARCH_REQUEST_TIMEOUT_MS`, default `30_000`), keyless-host activation, and serialized document fields (`_id`, `_entityId`, `_organizationId`, `_presenter`, `_url`, `_links`, `_indexedAt`).
- **Default app registration example (`apps/mercato/src/providers/fulltext.ts`):**
  ```typescript
  import { defineFulltextProviderRegistration } from '@open-mercato/search/fulltext/provider'
  import meilisearchMetadata from '@open-mercato/fulltext-meilisearch/package.json' with { type: 'json' }

  export const fulltextProviders = [
    defineFulltextProviderRegistration({
      packageMetadata: meilisearchMetadata,
      load: () =>
        import('@open-mercato/fulltext-meilisearch').then(({ fulltextProvider }) => fulltextProvider),
      settings: () => ({
        host: process.env.MEILISEARCH_HOST,
        apiKey: process.env.MEILISEARCH_API_KEY,
        indexPrefix: process.env.MEILISEARCH_INDEX_PREFIX,
        timeoutMs: process.env.MEILISEARCH_REQUEST_TIMEOUT_MS,
      }),
    }),
  ]
  ```
- **Post-bridge footprint reduction:** Removing `@open-mercato/fulltext-meilisearch` from `@open-mercato/search`'s default dependencies (for deployments that want zero Meilisearch SDK footprint) MUST follow `BACKWARD_COMPATIBILITY.md`: mark legacy direct re-exports `@deprecated` with `earliest-removal=X.Y.Z`, maintain the bridge for at least one minor version, and publish migration instructions in `UPGRADE_NOTES.md`.

### Host scoping and authorization invariants

- **Host-side projection and redaction (preserving process-singleton adapters):** Move `encryptionMapResolver`, `fieldPolicyResolver`, `fieldPolicy.excluded`, `fieldPolicy.hashOnly`, and `SEARCH_EXCLUDE_ENCRYPTED_FIELDS` presenter/link redaction out of driver constructors into the host indexing layer (`FullTextSearchStrategy` / request-scoped `SearchIndexer` call path) BEFORE invoking the process-generation singleton adapter's `index()`/`bulkIndex()`. This guarantees adapters stay process-scoped singletons (reusing HTTP/gRPC connection pools cleanly even when `SEARCH_EXCLUDE_ENCRYPTED_FIELDS=true`) without capturing per-request Kysely database handles, and ensures `fieldPolicy.excluded` and `fieldPolicy.hashOnly` PII fields never leave PostgreSQL for any external full-text service. Keep optional `encryptionMapResolver`/`fieldPolicyResolver` parameters on legacy `createMeilisearchDriver` strictly for direct standalone callers (idempotent when already redacted by the host).
- The adapter applies tenant/org/entity filters before ranking. One per-tenant index namespace (or mandatory tenant filter where a provider declares shared-index tenancy) and explicit org scope protect lifecycle operations. `SearchService` keeps authoritative row visibility checks on all hits and enrichment before returning content, including absent, forged or stale metadata. Direct ID enumeration remains scoped and independent of ranked-result ceilings. No PostgreSQL token-schema, search config, weighting, embedding provider or event-ID changes.

## 📝 Data Model

No Mercato database schema change. Full-text indexes are derived. Record identity, tenant namespace and organization semantics stay stable on the stock path. Other adapters use separate backend prefixes and build from existing search projections. A change to the selected backend does not migrate or delete the previous index.

## 📝 API Contracts

- **`GET /api/search/settings/fulltext`:** Retains `driver`, `configured`, `envVars`, and `optionalEnvVars` (keeping the existing Meilisearch env-var keys for legacy compatibility) and widens `driver` additively from `'meilisearch' | null` to `string | null` in OpenAPI (`fulltextSettingsResponseSchema`). Adds `activeDriver` (`{ id, label, status, reasonCode, capabilities } | null`), `selection` (`{ source: 'legacy' | 'explicit' | 'none' }`), and `drivers[]` (selected registration's safe label and allowlisted setting names and presence flags). `status` distinguishes `ready`, `unavailable`, and `checking`; probe deadlines are bounded and cached, and `reasonCode` reflects runtime health (`unavailable`, `timeout`, `auth_failed`, or `null` when ready — invalid startup configuration fails process bootstrap closed before this route serves requests). Reuse the same descriptor in `mercato search status`.

  | Deployment state | `driver` | `configured` | `activeDriver.id` | `selection.source` |
  | --- | --- | --- | --- | --- |
  | Neither `FULLTEXT_DRIVER` nor `MEILISEARCH_HOST` set | `null` | `false` | `null` | `'none'` |
  | Legacy keyless Meilisearch (`MEILISEARCH_HOST` set, `MEILISEARCH_API_KEY` unset) | `'meilisearch'` | `true` | `'open-mercato/meilisearch'` | `'legacy'` |
  | Legacy keyed Meilisearch (`MEILISEARCH_HOST` + `MEILISEARCH_API_KEY` set) | `'meilisearch'` | `true` | `'open-mercato/meilisearch'` | `'legacy'` |
  | Explicit registered provider (`FULLTEXT_DRIVER=<id>`, valid settings) | `'<id>'` (or `'meilisearch'` for stock) | `true` | `'<id>'` | `'explicit'` |

- **`GET /api/search/settings` and Global Search toggles:** Use the same provider resolution for full-text configuration. Keep existing response fields and their stock semantics. Full-text owns the full-text resolver, availability contribution, Settings leaf, and CLI status section only. Preserve the vector resolver and its availability, UI and CLI sections. Full-text can ship by itself. Test the aggregate settings and CLI with only full-text enabled, and with both provider families enabled when the sibling arrives.
- **Capability-gated `POST /api/search/reindex` and maintenance dispatch:** Resolve the active full-text strategy by strategy ID (`'fulltext'`) plus declared `capabilities` (not `typeof s.clearIndex === 'function'`):
  - `action: 'recreate'` requires `capabilities.supportsRecreateIndex === true`; otherwise return `409` with a stable capability reason before acquiring a lock or queueing work.
  - `action: 'clear'` requires `capabilities.supportsClearIndex === true`; otherwise return `409` before acquiring a lock.
  - `action: 'reindex'` (tenant-wide) selects its reset step via capability fallback — `supportsRecreateIndex` → `supportsClearIndex` → per-entity `supportsPurge` — returning `409` only when none of those clear paths is supported (never silently succeeding on a no-op).
  - A selected but unavailable provider returns `503` before creating a destructive reindex job. Existing query/global search, cancel methods, ACLs, payloads, and progress tracking remain in place. Process rollout quiesces queued indexing when changing providers, so old payloads need no new mandatory field.

## 📝 UI/UX

Settings → Search → Full-Text Search keeps its Configuration, Index Management and Activity tabs. Show the effective provider and the source of selection, with a `StatusBadge`, `LoadingMessage` or status `Alert` as appropriate. Display only safe setting labels and presence flags for the current provider. Gate Index Management controls (Reindex, Clear, Recreate) on `activeDriver.capabilities` rather than `Boolean(fulltextStats)` so providers with `supportsIndexStats: false` remain operable while unsupported destructive actions stay clearly disabled. When the configured store is unavailable or rebuilding is unsupported, explain the blocked action next to its existing control. Keep the settings display read-only for provider choice. [Proposed interactive prototype](assets/fulltext-search-providers/mockup-01-fulltext-provider.html)

**Frontend architecture contract.** The server-rendered `/backend/config/search` page delegates to the existing settings client. The server settings route resolves and sanitizes provider diagnostics. The existing `SearchSettingsPageClient` fetches through `apiCall` and passes a serializable descriptor to `FulltextSearchSection`, which remains the same client island for tab selection and index operations. Both are existing `"use client"` files. Add no client boundary, context or provider SDK to the browser. Reuse existing tab, badge, alert and progress components, locale labels and guard wiring. The content fits the current responsive layout at 390 px and supports native keyboard tab/focus order. Compare app route bundle and server/client boot against the current Search settings route, allowing only the first-party presentation delta. Budget zero new client page roots, heavy libraries or provider SDKs. Keep additions to existing large islands to prop wiring and state projection, with presentation in a small leaf. Record `yarn check:client-boundaries`, the route bundle delta and one boot/RSS comparison. Exercise hydrated loading, ready, unavailable, unsupported and error states with keyboard navigation and a scoped reindex request.

Visual evidence from the disposable Open Mercato test app and the proposal. [Current screen](assets/fulltext-search-providers/current-01-fulltext-settings.png) · [Proposed default state](assets/fulltext-search-providers/mockup-01-fulltext-provider.png) · [Proposed unavailable state](assets/fulltext-search-providers/mockup-02-unavailable.png)

## 📝 Migration & Backward Compatibility

- **Encrypted fields (#10175):** Starting with the next minor, an unset, blank or unrecognized `SEARCH_EXCLUDE_ENCRYPTED_FIELDS` inherits `isTenantDataEncryptionEnabled()`. Explicit `false` preserves legacy behavior. Explicit `true` forces exclusion. Both host and compatibility paths use this policy. `GET /api/search/settings/fulltext` reports the inherited default and effective value. Restart all writers and rebuild full-text documents via `POST /api/search/reindex` in each affected scope. Review older snapshots separately. `TC-SEARCH-10175` checks the stored person document and authorized name lookup through `GET /api/search/search` with tokens enabled.

- **Meilisearch package extraction (`@open-mercato/fulltext-meilisearch`):** Keep all existing `MEILISEARCH_*` environment variables (`MEILISEARCH_HOST`, `MEILISEARCH_API_KEY`, `MEILISEARCH_INDEX_PREFIX`, `MEILISEARCH_REQUEST_TIMEOUT_MS`), index names, `_id` primary keys, payload fields, DI keys (`searchService`, `searchIndexer`, `searchStrategies`, `fulltextIndexQueue`), CLI commands (`mercato search test-meilisearch`, `mercato search status`), and synchronous public imports (`createMeilisearchDriver`, `createFulltextDriver`, `MeilisearchDriverOptions`, `FulltextDriverFactoryOptions`) via the compatibility dependency in `@open-mercato/search`. Operators keep their existing index and require no rebuild or code edit for a package-only upgrade. Characterize parity with previously serialized documents and same-index reads and updates before switching the implementation. Record `@open-mercato/search/fulltext/provider`, `openMercato.fulltextDriver`, `src/providers/fulltext.ts`, and `FULLTEXT_DRIVER` as STABLE surfaces in `BACKWARD_COMPATIBILITY.md` upon implementation; any future removal of the `@open-mercato/fulltext-meilisearch` bridge dependency from `@open-mercato/search` follows the full deprecation protocol (`@deprecated` JSDoc + `earliest-removal=X.Y.Z` + ≥ 1 minor version + `UPGRADE_NOTES.md`).
- **Switching full-text providers:** Pick a fresh namespaced target, establish a recovery point for the old store, and stop write-producing app traffic and all full-text workers while draining outstanding index work. Change selection uniformly, restart the web/CLI/worker processes, run the existing scoped reindex for every affected tenant, wait for backend tasks and verify document counts plus relevance/scope probes before resuming normal traffic. The cutover runbook must account for source mutations after the previous target was last updated. Preserve the old target for rollback. To roll back, quiesce again, reselect the old provider across processes, and reconcile or rebuild from source before removing maintenance restrictions. No dual write or zero-downtime guarantee in this phase.

## 📝 Risks & Impact Review

| Failure | Severity & affected area | Mitigation | Residual risk |
| --- | --- | --- | --- |
| Provider omits org/entity filtering or receives a secret/PII field | High · search isolation & data protection (`FullTextSearchStrategy`, `SearchService`) | Enforce host-side `fieldPolicy.excluded`/`hashOnly` and `SEARCH_EXCLUDE_ENCRYPTED_FIELDS` redaction before forwarding to singleton adapters, plus authoritative `SearchService` row visibility checks. Conformance verifies ranked, lookup, and tenant/org purge isolation. | An installed provider is trusted server code and must be qualified before deployment. |
| Old and new worker generations overlap | High · web/worker/CLI indexing consistency | Require coordinated process replacement and drain. Validate in a worker/web standalone integration and surface generation identity in safe diagnostics. | Cutover consumes an operator maintenance window. |
| Backend accepts writes that later fail or truncates result enumeration | Medium · index completeness & reconciliation | Test bounded task polling, explicit reindex failure, and uncapped `listDocumentIdsPage` / `listDocumentIds`. Keep eventual availability distinct from accepted work. | Backends can differ in relevance, repair time and query cost. |
| Provider lacks maintenance support | Medium · Settings UI & `POST /api/search/reindex` | Expose `supports*` capabilities centrally, fall back tenant-wide `reindex` across supported clear paths, and reject unsupported single mutations (`409`) without reporting a no-op as success. | Operational coverage differs by provider. |

## 📋 Phasing

1. Characterize stock behavior and add registration with one consumer path, retaining legacy creation.
2. Extract Meilisearch and connect neutral settings, CLI and authoring documentation. Coordinate #10987 against the same registry before either design is implemented.

## 📋 Implementation Plan

1. **Stock characterization.** Cover host-only activation, fields/IDs and settings response in `packages/search/src/modules/search/api/__tests__/settings-diagnostics.routes.test.ts` and existing driver tests. Check `TC-SEARCH-5183-row-authorization` against two organizations and a cross-tenant fixture before changes.
2. **Registration and runtime.** Add a packed standalone fixture with a test-only provider and assert one ID through web, worker and CLI, loader inactivity when unselected, typed errors, outage retry and shutdown under both DI modes. Keep the existing Meilisearch path as the default in this step.
3. **Stock extraction and maintainer contracts.** Test both original public import paths and the packed provider against a real Meilisearch container. Verify updates and deletion of legacy index documents, scoped reindex/purge, pagination beyond backend search cap, task completion and error handling. Bind the read-only diagnostics in Settings and `search status` and update docs/template.
4. **End-to-end integration.** Add `packages/search/src/modules/search/__integration__/TC-SEARCH-fulltext-provider.spec.ts` with self-contained tenant and row fixtures. Cover `GET /api/search/settings`, `GET /api/search/settings/fulltext`, `GET /api/search/search` and `/api/search/search/global`, `POST /api/search/reindex` and `/api/search/reindex/cancel`, and the Full-Text Search Configuration and Index Management workflows. Use the existing per-tenant fixtures and clean up records and test index namespaces. Include missing scope, unauthorized row and outage cases in service/route tests if they require control over provider responses.
5. **Global Search settings integration.** Extend the same suite with a qualified non-Meilisearch provider and leave `MEILISEARCH_HOST` unset. In the Global Search tab, verify that the selected provider is recognized as configured, toggle and save the tenant strategy through `/api/search/settings/global-search`, then reload and confirm persistence while a second tenant retains its original strategy. Verify that a configured but unreachable provider shows outage feedback rather than a missing-configuration warning. Submit a stale edit from a second session and assert that the existing optimistic-lock conflict is surfaced and the saved strategy survives reload.
6. **Archive the Delta** in `.ai/specs/capabilities/fulltext-search-providers.md` with the behavior implemented in the implementation PR.

## Final Compliance Report

Design retains the search DI boundary, tenant-scoped authorization, stable route/CLI contracts and the existing token index. The UI proposal stays in the Search settings and uses its current client boundary. New driver qualification, parity, browser behavior and live cutover remain implementation verification gates.

## Changelog

- 2026-12-07 — Proposed one app-owned provider contract, stock Meilisearch extraction and provider-aware Search settings.
- 2026-12-09 — Detailed the standalone `@open-mercato/fulltext-meilisearch` OSS package boundary, zero-cycle shared primitives, backward-compatibility bridge, static `edition: 'oss' | 'enterprise'` pre-load activation gating, and cross-reference to the Enterprise full-text search providers companion spec (`.ai/specs/enterprise/2026-12-09-enterprise-fulltext-search-providers.md`).
- 2026-12-19 — Default full-text exclusion to tenant data encryption and document the legacy opt-out and rebuild for #10175.
