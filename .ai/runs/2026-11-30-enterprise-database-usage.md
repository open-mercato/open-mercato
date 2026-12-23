# Execution Plan: Enterprise Database Usage

Source doc: .ai/specs/enterprise/2026-11-30-enterprise-database-usage.md
Spec PR: #11258
Branch: feat/enterprise-database-usage

## Goal

Deliver the commercial `database_usage` Enterprise module under Settings → System → Database Usage so authenticated installation superadmins can inspect enabled-module PostgreSQL storage (allocated disk size and estimated live records) in a synchronized treemap, table, and entity detail drawer, enriched in Phase 2 with optional owning-module retention policy guidance.

## Scope

- **Phase 1 — Foundation & Auth**: Additive entity-ownership discovery inventory in `packages/cli` + `@open-mercato/shared` bootstrap (`entityOwnershipEntries`), commercial `packages/enterprise/src/modules/database_usage/` module behind `OM_ENABLE_ENTERPRISE_MODULES` (mirrored into `packages/create-app/template`), and strict interactive installation-superadmin authorization shared across menu visibility, server page, and API routes.
- **Phase 2 — Collector, Scoped Cache & APIs**: Bounded read-only PostgreSQL catalog collector (`pg_database_size`, `pg_table_size`, `pg_indexes_size`, `pg_total_relation_size`, `pg_stat_all_tables.n_live_tup` with `pg_class.reltuples` fallback, partition folding, OID deduplication, 2s statement timeout / 500ms lock timeout, 2,000 physical-node cap), DI cache with deployment+inventory-fingerprinted key (5m TTL, 30m stale fallback), 1m refresh cooldown + single-flight/advisory-lock coalescing, and `GET /api/database_usage/overview`, `GET /api/database_usage/entities/[id]`, `POST /api/database_usage/refresh` with `Cache-Control: private, no-store`.
- **Phase 3 — UI**: Server-rendered Settings → System page, route-local `DatabaseUsageClient.tsx` island (`<= 300` lines), lazy `UsageTreemap.tsx` leaf using `--chart-*` DS tokens (`<= 40 KiB` gzip incremental client JS), synchronized `DataTable`, `EntityDetailDrawer` with Escape & focus restoration, and full `en/de/es/pl/ko` i18n.
- **Phase 4 — Phase 2 Retention Guidance**: Read-only optional owning-module retention provider contract via namespaced DI keys (`databaseUsageRetentionProvider:<moduleId>`), implemented for `audit_logs` (`AccessLog` active write-triggered rotation, `ActionLog` unsupported), `customer_accounts` (`CustomerUserSession` expiry policy), and `auth` (`Session` unsupported).
- **Phase 5 — Integration Coverage & Delta Archive**: Self-contained unit/PostgreSQL/Playwright integration tests covering the full spec matrix, 50/500/2,000+ relation timing & bundle checks, and archiving the Delta into `.ai/specs/enterprise/capabilities/enterprise-database-usage.md`.

## Non-goals

- No new database tables, migrations, or user-editable entities.
- No destructive cleanup actions, vacuum/reindex triggers, scheduled pruners, or history/alerting capture.
- No per-tenant storage attribution or `COUNT(*)` live table scans.
- No new production npm dependencies.

## Risks

- **Authorization drift between menu, page, and API**: Mitigated by a single live-DB installation-superadmin guard denying API keys, portal principals, impersonation, inactive users/tenants, spoofed roles, and org-restricted superadmin roles before any cache/collector access.
- **Catalog overhead or lock contention on hot DDL**: Mitigated by `transaction_read_only = on`, bounded `statement_timeout` (2s) and `lock_timeout` (500ms), 2,000 physical-node cap, and coalesced/cooled-down refresh.
- **Provenance loss or double counting**: Mitigated by additive generated ownership inventory matched against MikroORM metadata and PostgreSQL OIDs with partition leaf folding and `Shared / unattributed` conflict bucket.

## Progress

PR: #11260

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Foundation — Discovery, Module Scaffolding & Authorization

- [x] 1.1 Add additive entity ownership discovery seam and bootstrap registration — 813d2773a1
- [x] 1.2 Scaffold `database_usage` Enterprise module, ACL, DI, i18n, and module enablement — 7b77b9854c
- [x] 1.3 Implement strict installation-superadmin authorization and nav/page/API parity — 7b77b9854c

### Phase 2: PostgreSQL Collector, Scoped Cache & APIs

- [x] 2.1 Implement canonical entity attribution inventory and bounded PostgreSQL catalog collector — e42c1d1379
- [x] 2.2 Implement scoped snapshot cache, single-flight coalescing, cooldown, and ranking/treemap projection — e42c1d1379
- [x] 2.3 Implement overview, entity detail, and refresh API routes with tests — e42c1d1379

### Phase 3: UI — Settings Page, Client Island, Lazy Treemap & Detail Drawer

- [x] 3.1 Build server-rendered Settings → System page and route-local `DatabaseUsageClient` island — 807b5d9646
- [x] 3.2 Build lazy `UsageTreemap` leaf, `EntityDetailDrawer`, and complete i18n translations — 807b5d9646

### Phase 4: Phase 2 — Optional Owning-Module Retention Policy Providers

- [x] 4.1 Add read-only retention provider contract and optional resolver in `database_usage` — e165b54abb
- [x] 4.2 Register owning-module retention providers for `audit_logs`, `customer_accounts`, and `auth` — e165b54abb

### Phase 5: Integration Tests, Verification & Delta Archive

- [x] 5.1 Add self-contained PostgreSQL, API, performance, bundle, and Playwright browser integration tests — 351af556db
- [x] 5.2 Archive Delta into `.ai/specs/enterprise/capabilities/enterprise-database-usage.md` — cdb9e02307

### Phase 6: Contract documentation & harness (2026-12-02 resume)

- [x] 6.1 Merge latest `main` (conflict in `pg-instrumentation.test.ts` resolved to main's `PROBE_TIMEOUT_MS`) — 66968146c9
- [x] 6.2 Soft-resolve retention providers with shared `tryResolve` — 6c79d4d8fc
- [x] 6.3 Document the retention provider DI contract (docs page, module/core/root AGENTS.md, standalone harness, BC §9, spec changelog) — ba420d6360
- [x] 6.4 Fit standalone harness context budgets (one-line BC §9 entry, `om-system-extension/references/retention-provider.md`) — d326dc3106

### Post-review & live QA follow-ups

- Addressed all 13 code-review findings (3 Blockers, 4 Majors, 6 Minors) in `8d67c5a56c` and `934fc3fd9a` (MikroORM `jsonb` parameter formatting verified against live PostgreSQL 17, dispatcher-level `Cache-Control: private, no-store`, `user.kind === 'human'` + UUID + deterministic `UserAcl` ordering, `pg_class.reltuples` fallback, sanitized telemetry/logging, full partial-coverage banner & error surfacing, refresh coalescing, `notFound()` when disabled).
- Fixed live Next.js production / Playwright QA findings: cross-chunk Turbopack entity ownership matching via generator-stamped `entityName`, cross-chunk `.code` error guards for 429/503 API responses, and animation-frame focus restoration after Escape closes `EntityDetailDrawer`. All 4 Playwright integration tests (`TC-DBUSAGE-001`, `TC-DBUSAGE-002`) pass in 7.5s with full-page screenshot evidence attached to PR #11260.
