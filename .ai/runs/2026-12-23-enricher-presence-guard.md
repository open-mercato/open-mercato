# Execution Plan: Central Empty-Scope Presence Guard & Automatic Write Invalidation for Response Enrichers

Source doc: .ai/specs/2026-12-23-enricher-presence-guard.md
Spec PR: #14143
Issue: #14136
Engine: om-auto-create-pr (steps: 18, --loop: no)

## Goal

Implement the central opt-in `ResponseEnricher.presenceGuard` contract, per-table cached `SELECT EXISTS` evaluator with monotonic in-process invalidation generations, global MikroORM post-commit write-invalidation subscriber, non-web bootstrap registration, `OM_INTEGRATION_TEST`-gated QA fixture endpoint, isolated-org E2E freshness suites, index migration, adoption across the four #14074 hot enrichers, and consolidation of `wms` (#13709).

## Scope

- `packages/shared`: `EnricherPresenceGuard` type, `watchedTables` registry tracking and strict declaration validation, `enricher-presence.ts` evaluator, `enricher-runner.ts` integration, `enricher-presence-subscriber.ts` global MikroORM subscriber registered in `mikro.ts`, `dynamicLoader.ts` loading `enrichers.generated.ts`, and unit/PostgreSQL integration tests.
- `packages/core`: bind process-default cache resolver in `bootstrap.ts`; add `sync_external_id_mappings_org_tenant_idx` concurrent index migration + snapshot; adopt `presenceGuard` in `wms_sales`, `integrations`, `shipping_carriers`, `sales` (with `tenant_id` filter fix), and `wms`; deprecate `hasAnyWmsInventoryData`; add `createFreshOrgActor` in `scopedActorFixtures.ts`; update `TC-CRM-UMES-SIDEBAR-001.spec.ts` and `TC-SHIP-019.spec.ts`; add `TC-INT-PRESENCE-001.spec.ts` and `wms_sales`/`sales` E2E freshness specs + unit tests.
- `apps/mercato` & `packages/create-app`: add `OM_INTEGRATION_TEST`-gated `/api/example/qa-external-id-mappings` route + unit tests and mirror into `packages/create-app/template`.
- Docs & Upgrade Notes: `apps/docs/docs/framework/widget-injection.md`, `packages/core/AGENTS.md` (net `<= 0` bytes), `upgrade-notes/unreleased/*`, `upgrade-notes/compatibility-records/*`.

## Non-goals

- Per-tenant module enable/disable UI or feature-flag product architecture.
- Production CRUD API for `SyncExternalIdMapping`.
- Forcing non-DB/computed enrichers to opt in to `presenceGuard`.
- Modifying or committing `.ai/specs/2026-12-23-enricher-presence-guard.md` on this branch (merges via spec PR #14143).

## Risks

- Shared contract surfaces (`ResponseEnricher`, `enricher-registry`, non-web bootstrap, `wms.sales-order-inventory` empty-WMS `stockSummary: []`, `hasAnyWmsInventoryData` deprecation) must follow `BACKWARD_COMPATIBILITY.md` with upgrade notes and compatibility record.
- Concurrent index migration on `sync_external_id_mappings` must be non-transactional and retry-safe (`DROP INDEX CONCURRENTLY IF EXISTS` + `CREATE INDEX CONCURRENTLY`).
- `packages/core/AGENTS.md` must stay within byte budget (`net <= 0` bytes).
- Live Postgres/Redis/Playwright tests depend on local runtime services; any skipped live integration checks will be explicitly disclosed.

## Progress

PR: #14228

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Core Presence Guard Contract, Registry & Runner (`packages/shared`)

- [x] 1.1 Add `EnricherPresenceGuard` contract and registry validation/watchedTables tracking — f68b0ef76f9
- [x] 1.2 Implement `enricher-presence.ts` evaluator with coalescing, monotonic generations, timeout, and telemetry — f68b0ef76f9
- [x] 1.3 Wire `presenceGuard` into `enricher-runner.ts` (`applyResponseEnrichers` and `applyResponseEnricherToRecord`) — f68b0ef76f9
- [x] 1.4 Add Phase 1 unit tests for registry, presence evaluator, and runner — f68b0ef76f9

### Phase 2: Global MikroORM Post-Commit Invalidation Subscriber & Non-Web Bootstrap (`packages/shared` + `packages/core`)

- [x] 2.1 Implement `enricher-presence-subscriber.ts` global MikroORM post-commit invalidation subscriber — 41cbe57a938
- [x] 2.2 Register subscriber in `mikro.ts` and bind process-default cache resolver in `packages/core/src/bootstrap.ts` — 41cbe57a938
- [x] 2.3 Load `enrichers.generated.ts` in `dynamicLoader.ts` for non-web bootstrap and add upgrade note — 41cbe57a938
- [x] 2.4 Add subscriber, `dynamicLoader` non-web parity, and PostgreSQL integration tests — 41cbe57a938

### Phase 3: QA Fixture Endpoint & Independent `TC-CRM-UMES-SIDEBAR-001` Isolation (`apps/mercato` + `packages/create-app` + `customers` E2E)

- [x] 3.1 Add `OM_INTEGRATION_TEST`-gated `/api/example/qa-external-id-mappings` route + unit tests, sync template, and run generate — 5f95cb61ecb
- [x] 3.2 Add `organizations: 'fresh'` mode and `createFreshOrgActor` to `scopedActorFixtures.ts` — 5f95cb61ecb
- [x] 3.3 Isolate `TC-CRM-UMES-SIDEBAR-001.spec.ts` via `createFreshOrgActor` keeping `example`-free deps — 5f95cb61ecb

### Phase 4: Supporting Index, Hot Enricher Adoption (#14074) & E2E / Cross-Process Freshness Coverage (`packages/core`)

- [x] 4.1 Add `sync_external_id_mappings_org_tenant_idx` on `SyncExternalIdMapping` with retry-safe concurrent migration and snapshot — c2582dce9a9
- [x] 4.2 Adopt `presenceGuard` in `wms_sales`, `integrations`, `shipping_carriers`, and `sales` (with `tenant_id` fix + upgrade note) — c2582dce9a9
- [x] 4.3 Add/update unit tests for all 4 adopting enrichers and watched-table schema metadata test — c2582dce9a9
- [x] 4.4 Add separate-process Redis invalidation test, `TC-INT-PRESENCE-001.spec.ts`, `TC-SHIP-019.spec.ts` extension, and `wms_sales` / `sales` E2E freshness specs — c2582dce9a9

### Phase 5: Consolidate `wms` (#13709) & Update Documentation

- [x] 5.1 Migrate `wms` enrichers onto `presenceGuard` and deprecate `hasAnyWmsInventoryData` with upgrade note — 829609a3f66
- [x] 5.2 Update `wms` cache-behavior unit tests for central presence guard and subscriber invalidation — 829609a3f66
- [x] 5.3 Update `widget-injection.md`, `packages/core/AGENTS.md` (<= 0 net bytes), and add compatibility change record — 829609a3f66
