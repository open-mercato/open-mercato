# Execution Plan: Enterprise Application Performance Monitoring (APM)

Source doc: .ai/specs/enterprise/2026-12-20-enterprise-apm.md
Spec PR: #13410
Engine: om-auto-create-pr (steps: 10, --loop: no)

## Goal

Implement the opt-in commercial Enterprise APM module (`packages/enterprise/src/modules/apm`) backed by an external PostgreSQL 15+ database (`OM_APM_DATABASE_URL`), with Variant D zero-OTel-SDK collection across web and queue workers, Guard L1/L2 isolation, superadmin read-only APIs, an additive `ComposedSeriesChart` in `@open-mercato/ui`, and a single-screen Settings UI (`Settings → System → Performance Monitoring`).

## Scope

- New module `packages/enterprise/src/modules/apm/` (metadata, `acl.ts`, `privacy.ts`, `data-exit.ts`, `cli.ts`, `bootstrap.ts`, `register-worker.ts`, `generators.ts`, `lib/**`, `api/**`, `backend/**`, `components/**`, `i18n/{en,de,es,pl,ko}.json`, `__tests__/**`, `__integration__/**`).
- Additive `ComposedSeriesChart` (`packages/ui/src/backend/charts/{ComposedSeriesChart,ComposedSeriesChartImpl,index}.tsx?` + unit tests).
- Minimal OSS integration points specified in the spec: `/api/apm/` no-store backstop in `packages/core/src/api/dispatcher.ts`, `'apm:*'` in `UNSEALED_GLOBAL_CACHE_KEY_PATTERNS` in `packages/core/src/bootstrap.ts`, auth ACL i18n keys in `packages/core/src/modules/auth/i18n/*.json`, APM DS lint override in `eslint.ds.config.mjs`.
- Opt-in wiring & Docker/Compose/Turbo/CI/env parity across `apps/mercato`, `packages/create-app/template`, `Dockerfile`, `starters/docker/*`, root `docker-compose*.yml`, `turbo.json`, `packages/cli/src/lib/testing/integration.ts`, `packages/create-app/src/lib/gdpr-release-variants.test.ts`, `.github/workflows/ci.yml`, `scripts/__tests__/ci-enterprise-flags.test.mjs`, and `upgrade-notes/unreleased/2026-12-20-enterprise-apm.md`.

### Non-goals

- No main application database tables or MikroORM entities.
- No per-query SQL observation, slow traces, statistical baselines, operator config UI forms, standalone viewer server, or extra workspace packages.
- Do not commit `.ai/specs/enterprise/2026-12-20-enterprise-apm.md` onto this implementation branch (remains on spec PR #13410).

## Risks

- Misconfigured `OM_APM_DATABASE_URL` pointing at main app DB or shared PG cluster — mitigated by Guard L1 hard block and Guard L2 production policy before migrations or writes.
- Docker daemon unavailable locally — use local PostgreSQL 17 binaries for live-Postgres migration/rollup/guard tests and verify Docker/Compose syntax and backcompat tests directly.
- Strict repo-wide invariants (`pg-session-coverage.test.ts`, `template-instrumentation-runtime.test.ts`, `acl-feature-catalog.i18n.test.ts`, `root-compose-backcompat.test.mjs`, `compose-loopback-ports.test.mjs`, `ci-enterprise-flags.test.mjs`, `check:client-boundaries:fail`, `lint:ds`, `i18n:check`).

## Progress

PR: #13489

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: External PostgreSQL Storage, Isolation Guards & Migrations

- [x] 1.1 Scaffold `packages/enterprise/src/modules/apm/` core metadata, config, privacy, data-exit, and Docker/Compose/Turbo/CI/env parity — 22e8a0f8736
- [x] 1.2 Implement external PostgreSQL storage, versioned TS migrations, Guard L1/L2, advisory-locked rollups, partition pruning, and `cli.ts` migrate command — b3828b8acb6
- [x] 1.3 Add Phase 1 unit and live-Postgres tests covering guards, redaction, normalization, transactions, mid-hour rollups, partitions, CLI migrate, and parity tests — 5d95fbd7212

### Phase 2: Collector Engine, 10 s Sampler, Heartbeat, Breaker & Two-Entrypoint Startup

- [x] 2.1 Implement collector pre-aggregator, 10 s runtime/collector sampler, heartbeat tracker, fail-open circuit breaker/flusher, and deferred shutdown hook — 726cb24b98e
- [x] 2.2 Wire two-entrypoint startup (`apps/mercato` + template `modules.ts`/`instrumentation.ts`, zero-dep `register-worker.ts`/`generators.ts`, and `bootstrap.ts`) — 726cb24b98e
- [x] 2.3 Add Phase 2 unit tests covering `PoC-1..6`, dual OTel+APM dedup/suppression, OSS unit conversions, Tenant Health, runtime-disabled no-op, shutdown isolation, and template parity — 726cb24b98e

### Phase 3: Superadmin Read-Only API & Single-Screen Settings UI

- [x] 3.1 Implement authorization, health evaluator, `GET /api/apm/overview` & `GET /api/apm/probe` with DI cache, `UNSEALED_GLOBAL_CACHE_KEY_PATTERNS`, and dispatcher no-store backstop — 9be46edd107
- [x] 3.2 Add `ComposedSeriesChart` in `@open-mercato/ui/backend/charts`, `eslint.ds.config.mjs` APM override, auth ACL i18n, APM 5-locale i18n, server-rooted page, formatters, and 4 lean client islands — 9be46edd107
- [x] 3.3 Add Phase 3 unit tests, Playwright integration specs (`meta.ts`, `TC-APM-001`, `TC-APM-002`), upgrade note, and run static DS/i18n/client-boundary verification — 9be46edd107

### Phase 4: Release Gate Verification & Full Validation

- [x] 4.1 Add automated overhead/RAM/fail-open soak verification tests and run full validation gate — eb88a85fd8
