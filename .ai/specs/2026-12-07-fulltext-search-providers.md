# App-owned npm providers for full-text search

Extends: `.ai/specs/2026-07-24-search-architecture-clarification-and-evolution.md` — § B.2
Extends: `.ai/specs/2026-09-15-fulltext-driver-list-document-ids.md`
Extends: `.ai/specs/2026-11-21-row-aware-search-authorization.md`

## 📝 TLDR

Deployment operators will be able to install and select a full-text backend through an explicit server-side npm registration. Move the stock Meilisearch implementation to its own package, preserve existing deployments and index contents, and expose the effective provider in the existing Search settings. This is the shared provider contract for adapters such as the Elasticsearch package proposed in [PR #10987](https://github.com/open-mercato/open-mercato/pull/10987).

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
| --- | --- | --- |
| What is the scope relative to Elasticsearch? | This spec owns app registration, the stock extraction, and the settings/CLI contract. Elasticsearch request translation, mappings, package and build coverage remain with #10987. | One host registry and one operator surface give adapter authors a single contract. |
| How does the stock extraction ship? | Keep synchronous public exports and carry the extracted Meilisearch package as a compatibility dependency during the bridge window. | Existing hosts and consumers upgrade with their current imports, environment and indexes. Dependency-footprint gains from removing the bridge require a later release. |
| What happens when explicit configuration is unusable? | Reject invalid explicit configuration in search-consuming process bootstrap. Report runtime reachability separately. | Prevent web and workers from silently selecting different stores during an outage. |
| Can tenants select an engine? | Selection belongs to the deployment. Tenants retain their existing strategy and reindex settings. | Engine credentials, physical namespace and rollout belong to the operator. |

## 📝 Overview

Full-text engines power the optional typo-tolerant search strategy and maintain derived indexes. Deployment staff install and select engines. Tenant settings keep their existing strategy and visibility responsibilities.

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
| Explicit ID is unknown, duplicate, incompatible or has invalid settings | Fail search-dependent startup with a sanitized configuration error. Unrelated CLI commands continue to start. |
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

#### ADDED Requirement: Provider-aware operator status

The Search settings and CLI SHALL report the actual configured provider, status and available maintenance capabilities from the serving resolution.

##### Scenario: Provider is configured but unreachable

- WHEN the active provider cannot be reached
- THEN the settings page identifies it, shows a distinct unavailable state, and explains why index mutations cannot currently proceed without revealing credentials or internal endpoints.

## 📝 Architecture

- Add a versioned server-only provider definition to `@open-mercato/search/fulltext/provider`. Registrations expose an `id`, package metadata, a literal `load` and a settings callback. `defineFulltextProvider` binds a settings schema, safe label and field descriptors, lifecycle and the operational `FullTextSearchDriver` shape. A generated manifest imports `src/providers/fulltext.ts` from the web app and standalone template without scanning npm or executing loaders at generation time. The web, queue CLI and search CLI initialize the same manifest before `createSearchServices`, including both process-root and legacy DI. App settings pass secrets in memory. Server errors and DTOs contain stable reason codes and setting names only.
- Registered IDs use `scope/name`, with a built-in `meilisearch` alias and any compatibility aliases already shipped by #10987. Validate the package and definition agree, reject collisions with reserved names, instantiate one selected adapter per process generation, and close its resources during disposal. Providers declare tenant-index namespace and scoped list/purge/rebuild support. For optional features, the host exposes capability availability and declines unsupported destructive operations before queueing work. Make read/write/health methods independently observable. Package tests import packed artifacts in a fresh standalone fixture.
- Split `@open-mercato/fulltext-meilisearch` into a vendor client adapter and its stock definition. Keep the compatible synchronous factories and options at their current public paths. Move policy primitives needed by the compatibility entrypoint to a dependency-light shared module with forwarding exports so the stock package never requires the `search` host at runtime. The app-selected path uses host-normalized documents and a host-owned index namespace. Give the stock adapter the same document ID, index names, filter settings and payload layout it uses today. A post-bridge package-footprint change follows the normal deprecation protocol.
- The host validates tenant and entity scope, resolves field policies and encrypted-field/custom-field omissions before forwarding data, and populates an authoritative record projection. The adapter applies tenant/org/entity filters before ranking. One per-tenant index namespace and explicit org scope protect lifecycle operations. `SearchService` keeps authoritative row visibility checks on all hits and enrichment before returning content, including absent, forged or stale metadata. Direct ID enumeration remains scoped and independent of ranked-result ceilings. No PostgreSQL token-schema, search config, weighting, embedding provider or event-ID changes.

## 📝 Data Model

No Mercato database schema change. Full-text indexes are derived. Record identity, tenant namespace and organization semantics stay stable on the stock path. Other adapters use separate backend prefixes and build from existing search projections. A change to the selected backend does not migrate or delete the previous index.

## 📝 API Contracts

- `GET /api/search/settings/fulltext` retains `driver`, `configured`, `envVars`, and `optionalEnvVars` with existing Meilisearch meaning. Add `activeDriver` with `{ id, label, status, reasonCode, capabilities }`, nullable when unconfigured, plus `selection` with `source: 'legacy' | 'explicit' | 'none'`. Add `drivers[]` with the selected registration's safe label and allowlisted setting names and presence flags. `status` distinguishes `ready`, `unavailable` and `checking`; probe deadlines are bounded and cached. Update the existing OpenAPI response additively. Reuse the same descriptor in `mercato search status`, including legacy Meilisearch status when no provider is selected.
- `GET /api/search/settings` and the Global Search toggle guards use the same provider resolution for full-text configuration. Keep existing response fields and their stock semantics. Full-text owns the full-text resolver, availability contribution, Settings leaf, and CLI status section only. Preserve the vector resolver and its availability, UI and CLI sections. Full-text can ship by itself. Test the aggregate settings and CLI with only full-text enabled, and with both provider families enabled when the sibling arrives. Existing query/global search, reindex and cancel methods, ACLs and payloads stay usable. On a selected provider without a required capability, a reindex mode that requires it returns `409` with a stable reason. A selected but unavailable provider returns `503` before creating a destructive reindex job. Existing successful response fields and cancellation/progress mechanisms remain in place. Process rollout quiesces queued indexing when changing providers, so old payloads need no new mandatory field.

## 📝 UI/UX

Settings → Search → Full-Text Search keeps its Configuration, Index Management and Activity tabs. Show the effective provider and the source of selection, with a `StatusBadge`, `LoadingMessage` or status `Alert` as appropriate. Display only safe setting labels and presence flags for the current provider. Use the existing Index Management actions and progress. When the configured store is unavailable or rebuilding is unsupported, explain the blocked action next to its existing control. Keep the settings display read-only for provider choice. [Proposed interactive prototype](assets/fulltext-search-providers/mockup-01-fulltext-provider.html)

**Frontend architecture contract.** The server-rendered `/backend/config/search` page delegates to the existing settings client. The server settings route resolves and sanitizes provider diagnostics. The existing `SearchSettingsPageClient` fetches through `apiCall` and passes a serializable descriptor to `FulltextSearchSection`, which remains the same client island for tab selection and index operations. Both are existing `"use client"` files. Add no client boundary, context or provider SDK to the browser. Reuse existing tab, badge, alert and progress components, locale labels and guard wiring. The content fits the current responsive layout at 390 px and supports native keyboard tab/focus order. Compare app route bundle and server/client boot against the current Search settings route, allowing only the first-party presentation delta. Budget zero new client page roots, heavy libraries or provider SDKs. Keep additions to existing large islands to prop wiring and state projection, with presentation in a small leaf. Record `yarn check:client-boundaries`, the route bundle delta and one boot/RSS comparison. Exercise hydrated loading, ready, unavailable, unsupported and error states with keyboard navigation and a scoped reindex request.

Visual evidence from the disposable Open Mercato test app and the proposal. [Current screen](assets/fulltext-search-providers/current-01-fulltext-settings.png) · [Proposed default state](assets/fulltext-search-providers/mockup-01-fulltext-provider.png) · [Proposed unavailable state](assets/fulltext-search-providers/mockup-02-unavailable.png)

## 📝 Migration & Backward Compatibility

- For the Meilisearch extraction, keep `MEILISEARCH_*` configuration, store names, document IDs, DI keys, CLI commands and public imports. Operators keep their existing index and require no rebuild for a package-only upgrade. Characterize parity with previously serialized documents and same-index reads and updates before switching the implementation.
- For a provider change, pick a fresh namespaced target, establish a recovery point for the old store, and stop write-producing app traffic and all full-text workers while draining outstanding index work. Change selection uniformly, restart the web/CLI/worker processes, run the existing scoped reindex for every affected tenant, wait for backend tasks and verify document counts plus relevance/scope probes before resuming normal traffic. The cutover runbook must account for source mutations after the previous target was last updated. Preserve the old target for rollback. To roll back, quiesce again, reselect the old provider across processes, and reconcile or rebuild from source before removing maintenance restrictions. No dual write or zero-downtime guarantee in this phase.

## 📝 Risks & Impact Review

| Failure | Impact and mitigation | Residual risk |
| --- | --- | --- |
| Provider omits org/entity filtering or receives a secret field | High. Enforce host-side data projection, scoped operation envelopes and authoritative visibility. Conformance verifies ranked and lookup paths plus tenant/org purge isolation. | An installed provider is trusted code and must be qualified before deployment. |
| Old and new worker generations overlap | High. Require coordinated process replacement and drain. Validate in a worker/web standalone integration and surface generation identity in safe diagnostics. | Cutover consumes an operator maintenance window. |
| Backend accepts writes that later fail or truncates result enumeration | Medium. Test bounded task polling and explicit reindex failure plus uncapped `listDocumentIds`. Keep eventual availability distinct from accepted work. | Backends can differ in relevance, repair time and query cost. |
| Provider lacks maintenance support | Medium. Expose capabilities centrally and reject single unsupported mutations without reporting an empty index as success. | Operational coverage differs by provider. |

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
