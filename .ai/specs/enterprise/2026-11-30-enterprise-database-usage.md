# Enterprise Database Usage

Extends: .ai/specs/GDPR/2026-11-16-operational-retention-pruners.md

## TLDR

Installation operators need to see which enabled Open Mercato modules and entities consume PostgreSQL storage. The proposed Enterprise settings page ranks them in a treemap and table by allocated disk size or estimated live records. An entity detail view shows storage breakdown and, where available, the owning module's effective rotation or cleanup policy.

## Resolved assumptions (autonomous defaults)

| Question | Applied default | Why | Confirmation |
| --- | --- | --- | --- |
| Q1. Should usage and maintenance ship as separate capabilities? | One spec for observation and contextual policy guidance, delivered in two independently shippable phases. Any new cleanup engine gets its own spec. | Usage works without retention providers. The detail view is the natural place to find the policy for a large entity. | Reversible |
| Q2. Who can inspect installation-wide metrics? | Interactive installation superadmins only, subject to the Enterprise module gate. | Table-level aggregates span tenant and organization boundaries. | Reversible |
| Q3. Which retention actions belong in the first release? | Show effective existing policy and operational guidance. Keep existing rotation and cleanup semantics and configuration. | The brief supplies no approved new deletion rules or compliance window. | Reversible |
| Q4. What footprint should the page show? | Display database and tracked-relation totals separately. Attribute only relations owned by enabled entities, plus their physical partitions. | Installed owners are actionable and the database total gives operators the surrounding context. | Reversible |

The linked spec remains the design reference for owning-module policy. Its pruners are outside this implementation scope.

## Overview and problem statement

The Audit Logs screen lists records. The Enterprise backups module manages database recovery through CLI tooling. Neither gives an installation operator an entity-by-entity footprint tied to the modules in the running deployment. The likely largest relation depends on the installation and on the metric. The dashboard measures it instead of assuming it is an audit table.

[PgHero's Space controller](https://github.com/ankane/pghero/blob/master/app/controllers/pg_hero/home_controller.rb) exposes database size, relation rankings, timeouts and optional growth history. Adopt the separate headline total, ranked breakdown and graceful timeout behavior. Use Open Mercato's enabled-module ownership for attribution. Defer historical capture until operators need change-over-time data and retention for the measurements can be bounded.

### User stories and acceptance criteria

| ID | Story | Acceptance criteria |
| --- | --- | --- |
| US-1 | As an installation superadmin, I want to switch the same inventory between bytes and record estimates so I can distinguish large records and indexes from high row volume. | Size is the initial view. Changing metric reweights the treemap and reorders the table from the same snapshot. Search and module filter affect both. Zero and unknown values remain visible in the table. |
| US-2 | As an installation superadmin, I want to inspect a module and entity so I can identify the source of a large footprint. | Drill-down preserves metric and filters. Details show allocated table and index bytes, estimated live records, and the snapshot timestamp, with contextual policy status added in Phase 2. Keyboard users can reach every entity through the table. |
| US-3 | As an installation superadmin, I want to see which audit log and session policies apply so I can follow up with the correct team or existing tool. | Access and action logs have separate states. Portal expiry policy appears where supported. An unverified or absent staff-session policy is marked explicitly. This interaction performs no deletion or schedule change. |
| US-4 | As an installation operator, I want accurate access and failure states so I can distinguish permission, collection and coverage issues. | Tenant admins, portal users, API keys and impersonated sessions receive no metrics. Initial, no-enabled-relation, no-match, partial, stale and unavailable states have distinct copy. Available last-good data remains inspectable during retries. |

## Delta

### Capability: enterprise-database-usage

#### ADDED Requirement: Installation-wide storage and row estimates

The Enterprise module SHALL allow authorized installation operators to inspect enabled-module footprints using allocated bytes and estimated live records.

##### Scenario: Change the ranking metric

- WHEN the operator switches to Estimated records with a module filter active
- THEN the treemap and table use the same filtered inventory, row weights and sort order, and the estimated label remains visible

##### Scenario: Installed ownership changes

- WHEN a custom module is enabled and its migrations are applied
- THEN its managed relations become eligible for attribution without a dashboard code change, while disabled modules disappear from the attribution list

##### Scenario: Tenant credentials request aggregate metrics

- WHEN a tenant admin or service credential requests the page, a refresh or an entity detail
- THEN authorization denies access before querying or reading the installation snapshot

#### ADDED Requirement: Module-owned retention guidance

The Enterprise module SHALL expose verified rotation and expiry policy details contributed by enabled owning modules.

##### Scenario: Inspect an audit or session entity

- WHEN the operator selects an entity with an available policy provider
- THEN the detail view shows its effective policy status, window and source, and offers only applicable guidance or links to existing tools

##### Scenario: A policy is unavailable

- WHEN a provider is absent, disabled or fails
- THEN the UI distinguishes unsupported, disabled and temporarily unavailable and keeps the footprint view available

## Architecture

### Discovery and attribution

Create the commercial `database_usage` module in `packages/enterprise/src/modules/database_usage/`, following the existing Enterprise module enablement conventions. Register the settings route under System with the same server-side authorization as its API. Mirror module activation and environment declarations into the create-app template as applicable. Use module discovery for DI, routes and localization. No feature is granted to tenant roles.

1. Read the enabled runtime modules and ORM metadata on the server. The [entity generator](../../../packages/cli/src/lib/generators/module-entities.ts) already annotates exported classes with a namespaced `entityName`. Combine verified provenance from that discovery with actual ORM identity and resolved schema/table metadata. Do not infer ownership from a table-name prefix, class name alone or enabled package list. Validate the provenance on standalone and app-override paths. If the existing metadata loses provenance (for example a class supplies its own name or an export aliases an entity), expose an additive generated ownership inventory through the existing bootstrap contract. Preserve existing outputs and support a rolling mismatch through partial coverage. Do not create or require an inventory file per module.
2. Join these schema/relation pairs to `pg_catalog` using bound values and resolve to PostgreSQL OIDs. Use the same schema metadata as the active ORM connection, with no assumption that all entities are in `public`. Include stored managed tables, excluding views, virtual and abstract entities, and foreign or temporary tables. Fold a partitioned relation's local physical leaves into its parent once. Deduplicate single-table inheritance and aliases by OID, exposing shared labels where helpful. For conflicting module ownership, allocate bytes and rows once under Shared / unattributed and retain both claims. Missing relations and ambiguous resolution are coverage gaps. Migration-only relations, implicit join tables without ownership metadata, disabled modules and nonapplication tables contribute to the database total but have no entity attribution.
3. Collect metrics for eligible OIDs in a bounded read-only transaction against the authoritative application database. Use `pg_database_size(current_database())` for the current database, `pg_table_size` for allocated table bytes including TOAST and auxiliary forks, `pg_indexes_size` for attached indexes and `pg_total_relation_size` for the ranking metric. Use `pg_stat_all_tables.n_live_tup` as a live-row estimate, with a `pg_class.reltuples` fallback where collection is disabled, statistics are missing or the live-row estimate is unavailable, provided the catalog estimate is valid. Unknown shard estimates make a rollup partial. A PostgreSQL estimate of zero does not prove an empty relation. Avoid `COUNT(*)`, extension requirements, payload reads and any maintenance query. [PostgreSQL size functions](https://www.postgresql.org/docs/17/functions-admin.html), [PostgreSQL statistics](https://www.postgresql.org/docs/17/monitoring-stats.html).
4. Use the DI-provided cache with a server-owned key bound to deployment/database identity and an inventory fingerprint. An enabled-inventory change invalidates last-good data for old ownership. Normal reads reuse a snapshot for five minutes. A collection request may refresh once per installation per minute, with single-flight across replicas when the configured shared lease is available. In a local single-replica deployment an in-process coalescer suffices. In a multi-replica deployment without shared coordination, disable forced collection and keep a per-replica bounded TTL. Cap individual catalog attempts at 2 seconds with a shorter lock timeout, cap physical relation nodes per collection at 2,000 and return explicit partial coverage at the cap. Never cache protected responses at the HTTP or browser persistence layer. Keep last-good snapshots up to 30 minutes with visible age, then return unavailable until a new snapshot succeeds. Fetch catalog totals and relation metrics as close together as practical, and label any discrepancy. Do not treat their arithmetic difference as free disk.

### Retention and rotation

The [access-log service](../../../packages/core/src/modules/audit_logs/services/accessLogService.ts) rotates on successful writes, throttled per process. The current defaults are 7 days for core resource kinds, 8 hours for other kinds, and a 60-second rotation interval. `AUDIT_LOGS_CORE_RETENTION_DAYS`, `AUDIT_LOGS_NON_CORE_RETENTION_HOURS` and `AUDIT_LOGS_ROTATE_INTERVAL_MS` are existing inputs. The owning module should supply the effective values through the same resolver the rotator uses, preserving its parsing and precedence. Show the trigger and explain that idle write paths may delay cleanup. Avoid implying a known last-success timestamp unless the owning module actually exposes one.

[Action logs](../../../packages/core/src/modules/audit_logs/data/entities.ts) are distinct from access logs. The examined base provides no verified general action-log expiry implementation. The GDPR retention design discusses an Enterprise action-log age bound. Treat it as unavailable until a shipping policy is connected. Action logs may support investigation, history or undo. A subsequent action-log policy needs owner confirmation on eligible actions, history and undo dependencies, minimum window, legal holds and required archive behavior before any destructive action is scoped.

The [portal session worker](../../../packages/core/src/modules/customer_accounts/workers/cleanupExpiredSessions.ts) already targets expired customer sessions. Show the policy actually executed by that installed version and expose schedule state only if the owning module can verify it. The broader [Operational Retention Pruners spec](../GDPR/2026-11-16-operational-retention-pruners.md) proposes standardized windows for portal and staff sessions. Current staff `auth.Session` carries expiry and soft-delete fields. No equivalent general staff session worker was verified on the base. Label it accordingly. Any later cleanup must be auth-owned and cover refresh and revocation grace, security-history requirements, and live-session regression tests.

Use an additive optional server-side descriptor through existing module DI registration and enabled-module discovery. Each module owns a read-only contributor under a namespaced DI key. Each descriptor identifies an entity by its canonical discovered identity and returns an allowlisted policy DTO, translated guidance keys and a recognized internal route or documentation reference. Exposed values describe the effective rule, never raw environment values. The dashboard resolves contributors optionally and rejects ownership mismatches. It supplies no table names, predicates, generic delete, arbitrary SQL, scheduling writes or cross-module ORM calls. If a contributor has a documented existing operator tool, the dashboard may link to it when available. Until then it shows the policy source and operating behavior.

After rotation or deletion, PostgreSQL can reuse space while allocated bytes remain steady. Show this distinction in the detail panel. Show no projected reclaimable bytes. [PostgreSQL routine vacuuming](https://www.postgresql.org/docs/17/routine-vacuuming.html).

### Additional opportunities

| Candidate | Disposition |
| --- | --- |
| Table vs. index bytes, freshness and coverage | Include in v1. These explain a large tile and keep operators from interpreting stale data as a live count. |
| Integration logs, webhook delivery history, notifications, completed progress/sync records and agent traces | Later provider contributions where a verified owner policy exists. Review by measured size and owner policy, not by a static table list. |
| Historical growth, storage thresholds and notifications | Follow-up after a real baseline. Requires bounded snapshot retention, install-level ownership and a decision about where alerts go. |
| Per-tenant attribution, exact counts, CSV, automatic archive, vacuum/reindex and cleanup buttons | Outside the proposal. Tenant attribution is a separate sizing problem, and destructive or resource-intensive work needs an owner policy and separate review. |

## Data model and API contracts

No new persistent entities or migrations. The internal snapshot carries `collectedAt`, `databaseBytes`, `trackedBytes`, `coverage` and module/entity summaries. Use decimal strings at the API boundary for byte and row totals and `null` for unavailable metrics. Rank without rounding. Per-entity detail returns canonical ID, display label, owner, optional schema-qualified relation name, data/index/total bytes, row estimate and its quality, and optional policy details in Phase 2. Last-good snapshots carry `fresh`, `stale` or `partial` status with explicit coverage and age, with staleness independent of coverage. Log collection failure safely without identifiers from rows, SQL text, database locations, token material or raw configuration.

| Request | Behavior |
| --- | --- |
| `GET /api/database_usage/overview` | Returns snapshot summary and paginated module/entity rows. Zod validates metric, query, module, page and page size up to 100. The treemap receives at most 60 weighted tiles per view, with an Other tile exposing its grouped contribution through the table. Share is relative to measured values in the current filter. |
| `GET /api/database_usage/entities/[id]` | Returns one entity summary from the same snapshot plus optional policy status. Accept an opaque bounded ID from the overview. Resolve it by lookup, never interpolate it into SQL. Return 404 for unknown or stale IDs. |
| `POST /api/database_usage/refresh` | Requests a bounded coalesced metrics refresh. Return collection result with its freshness or 429 and Retry-After inside the cooldown. Validate an empty request body, use normal browser write protections and the guarded mutation UI. This action has no database write. |

All routes use auth and OpenAPI metadata, and explicitly check a non-impersonated interactive staff principal with current installation-superadmin authorization before any inventory, provider or cache access. Reuse current RBAC and feature metadata plus an explicit install-authority check. Browser session authentication must fail closed on missing auth/ACL, API key, portal principal, suspended account or impersonation. Do not infer authority from role name, raw client claims, a broad wildcard or selected tenant. Return 401/403 as applicable, a sanitized 503 for no usable snapshot, and `Cache-Control: private, no-store` on all outcomes. Apply the same authorization to menu visibility and direct navigation. Tenant and organization selectors do not change this view.

## UI/UX

Settings → System → **Database Usage**. Header reads **Installation-wide** and shows a refresh control and collection time. Show total PostgreSQL database bytes, tracked bytes, and tracked estimated records. Label each denominator and separate database size from cluster disk, WAL, backups and object storage. Use a persistent **Disk size / Estimated records** control, module filter, search and a **Treemap / Table** switch. In treemap mode show module regions with nested entity rectangles, styled using chart tokens. Keep a synchronized ranking table as the keyboard and small-screen alternative. Select a module to drill down and an entity to inspect its size, records and policy. Offer a clear return path and preserve filter state. Announce metric changes and refresh results and return focus on closing detail. Zero/unknown estimates and small tiles remain available in the table. Resolve i18n and format locale labels and units. Use shared Page, KpiCard, DataTable, detail and loading/empty/error primitives.

The proposed layout borrows the grouped rectangular treemap from the supplied screenshot. The [clickable prototype](assets/enterprise-database-usage/revision-001/index.html) uses synthetic data and illustrates the requested interactions. Design acceptance remains open. See the [disk size view](assets/enterprise-database-usage/revision-001/evidence/01-disk-size.png), [records view](assets/enterprise-database-usage/revision-001/evidence/02-estimated-records.png), and [rotation detail](assets/enterprise-database-usage/revision-001/evidence/03-access-log-rotation.png).

### Frontend architecture contract

The server-rendered module page and existing backend shell own auth and breadcrumbs. A route-local `DatabaseUsageClient.tsx` island owns the view, metric, filter, selection and refresh state using shared API helpers. A lazy route-local `UsageTreemap.tsx` leaf owns chart measurement and pointer/keyboard interaction; details use the shared drawer/dialog, with Escape and focus restoration. Use the existing chart primitives and library following a size check. Add zero global providers, zero page-root client directives and zero client files above 300 lines without justification. Entity metadata and catalog services are server-only. Hydration smoke, keyboard and viewport coverage, the client-boundary check and a bundle/build measurement are required on implementation. Target at most 40 KiB gzip incremental client JavaScript from page-owned modules excluding already shared chunks, verified against the baseline route build. Record catalog timings and response sizes for 50, 500 and 2,000 physical relations and confirm the timeout and partial state beyond the cap.

## Risks and impact review

| Severity | Scenario and impact | Mitigation and residual risk |
| --- | --- | --- |
| High | Tenant admin or stale cached response reveals installation metadata. | Current installation authority before cache access, no shared HTTP caching and nonhuman/impersonation denial. Exercise cold and warm caches under credential changes. |
| High | Operators mistake an audit policy label for permission to delete history. | Separate access and action logs, show effective policy provenance and availability, and expose advisory detail only. Existing module operations retain their own guards. |
| Medium | Hot DDL, large partition trees or concurrent refreshes burden the primary. | Catalog-only bounded reads, per-collection budget and lock timeout, coordinated refresh, failure and stale states. Residual risk is an incomplete snapshot during churn. |
| Medium | Partitions, OID reuse, duplicate entities or disabled modules inflate totals. | Rejoin resolved schema identities each collection, deduplicate physical leaves, bind caches to inventory and mark partial coverage. Re-sampling estimates can change their order. |
| Medium | Operators interpret estimated rows or allocated disk as exact live counts or reclaimable space. | Explicit label, unknown and partial states, freshness and allocation explanation. |

### Migration and backward compatibility

All dashboard/API additions are isolated behind the Enterprise flag. If the discovery extension is needed, introduce only additive metadata and test unchanged behavior for existing generated outputs, module enablement, app overrides and standalone bootstrap. No production dependency, new scheduled deletion or existing settings change is required. Disabling the feature removes the routes and stops new collection. Existing audit, auth and portal workers keep their contracts. A rollout can stop after Phase 1.

## Phasing

- **Phase 1 — discover and inspect.** Ship authorization, bounded collection, treemap/table, filters and entity footprint.
- **Phase 2 — explain retention.** Add optional owner-supplied policies for access logs and portal sessions. Show verified availability for action logs and staff sessions as described above.

## Implementation Plan

1. Register the Enterprise module, server authorization and versioned discovery seam if required. Verify enabled package and custom app entities on both web and standalone runtimes.
2. Deliver PostgreSQL collector, scoped cache and APIs behind the flag. Verify OID accounting and timeout behavior against disposable PostgreSQL with realistic fixtures.
3. Build the route-local island, views and detail. Verify sizing, filtering, keyboard, hydration and status transitions. Ship Phase 1 once the full Phase 1 matrix is green.
4. Connect the existing rotation and expiry policies through optional owning-module descriptors. Verify absence, disabled and failure handling plus behavioral parity on existing rotation and session paths.
5. Archive the Delta into `.ai/specs/enterprise/capabilities/enterprise-database-usage.md` through the implementation PR. Include the isolated environments, budgets and browser evidence in that PR.

### Integration coverage required in implementation

| Surface | Coverage |
| --- | --- |
| Page, menu and all three endpoints | Flag disabled; authenticated installation operator; anonymous, tenant admin, spoofed role, API key, portal and impersonated session; authorization with a warmed cache and after privilege removal. |
| Overview | Self-contained fixture modules including third-party and app override, disabled owner, duplicate ownership, distinct schemas with the same table name, partitions, unsupported/missing relations, unknown and partial statistics, and exact byte rollup against PostgreSQL size functions. Validate search, metric ordering, boundaries and stable ties. |
| Detail | Unknown ID, removed module, inaccessible entity, present and absent provider, provider disabled/unavailable, confirmed existing audit and portal policy values and unsupported action/staff policy. Invalid input cannot resolve arbitrary relations. |
| Refresh | Coalescing and cooldown across replicas, collector timeout, stale fallback, no snapshot, expiry, and recovery. Confirm no table reads that count live rows and no writes to managed relations. |
| Browser | Initial render, Size → Estimated records rerank, filtering and drill/down/back, small tile table access, keyboard/focus, narrow viewport, partial/stale and no-access recovery. Validate the bundle and client/server boundary. |

Use self-contained fixtures and teardown in isolated PostgreSQL. Run `yarn generate` after new discovery files and the applicable build, typecheck, integration and design-system gates.

## Final compliance report

Enterprise ownership, API authorization, module boundaries, read-only collection, additive discovery and test gates are specified. Runtime schema resolution, enforced database time budgets, real app browser behavior and access parity are acceptance gates for the implementation PR. The design adds no user-editable entity or configuration.

## Changelog

- 2026-11-30 — Initial proposal and discovery prototype.
- 2026-12-02 — Implementation (PR #11260): new STABLE contract surfaces — DI key `databaseUsageRetentionProvider:<moduleId>` (built by `databaseUsageRetentionProviderKey()`) and import path `@open-mercato/shared/lib/db/retentionProvider` (`ModuleRetentionPolicyProvider`, `ModuleRetentionPolicyDescriptor`); additive-only from now on (recorded in `BACKWARD_COMPATIBILITY.md` §9). Provider authoring documented in `apps/docs/docs/enterprise/database-usage.mdx`, `packages/enterprise/src/modules/database_usage/AGENTS.md`, and the standalone `om-system-extension` skill (`references/retention-provider.md`). The resolver soft-resolves providers with the shared `tryResolve`.
