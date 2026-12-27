# Execution Plan: Remove Legacy New Relic Host-Agent Preload and Root Config

Source doc: `.ai/specs/2026-04-29-telemetry-and-otel.md`

## Goal

Remove the deprecated legacy New Relic host-agent preload (`applyLegacyNewRelicAgentPreload`), root `newrelic.js` config, bundled `newrelic` dependency, and remaining host-agent references scheduled for removal in `0.12.0`, while keeping the vendor-neutral OTLP `TELEMETRY_BACKEND=newrelic` backend in `@open-mercato/telemetry` intact.

## Scope

- Remove root `newrelic.js` and its test `apps/mercato/src/__tests__/newrelic-config.test.ts`.
- Remove `applyLegacyNewRelicAgentPreload`, `LEGACY_NEW_RELIC_AGENT_DEPRECATION_WARNING`, `resetLegacyNewRelicWarningForTests`, and legacy `NODE_OPTIONS` `newrelic` stripping/injection from `packages/cli/src/lib/server-process-environment.ts`; update `packages/cli/src/lib/__tests__/server-process-environment.test.ts`.
- Remove `newrelic` dependency from root `package.json`, `apps/mercato/package.json`, and `packages/create-app/template/package.json.template`; remove orphaned `@newrelic/fn-inspect`, `@newrelic/native-metrics`, and `@datadog/pprof` entries from root `package.json` `dependenciesMeta`; update `yarn.lock`.
- Remove `COPY newrelic.js` lines from `Dockerfile` and `docker/preview/Dockerfile`, and remove `NEW_RELIC_APP_NAME` / `NEW_RELIC_LICENSE_KEY` passthrough entries from `starters/docker/compose.fullapp*.yml` and their root backcompat duplicates (`docker-compose.fullapp*.yml`).
- Remove the deprecated legacy New Relic APM block from `apps/mercato/.env.example` and mirror into `packages/create-app/template/.env.example` (`yarn template:sync`).
- Update deployment/GDPR docs (`apps/docs/docs/deployment/production-readiness.mdx`, `apps/docs/docs/deployment/gdpr/hardening.mdx`, `apps/docs/docs/deployment/gdpr/sub-processors.mdx`), record the removal in `.ai/specs/2026-04-29-telemetry-and-otel.md` (S7, Migration & Backward Compatibility, Changelog), and add the `0.12.0` removal upgrade-note fragment in `upgrade-notes/unreleased/`.

### Non-goals

- Do not touch `packages/scheduler-trigger-*` (handled in a parallel PR).
- Do not modify OTLP New Relic support (`TELEMETRY_BACKEND=newrelic`) in `@open-mercato/telemetry` or `@open-mercato/shared`.
- Do not touch unrelated `@deprecated` cleanups in `core`, `shared`, `ui`, or `workflows`.
- Do not modify historical 0.10→0.11 upgrade skills or released upgrade-note ledgers.

## Implementation Plan

### Phase 1: Remove legacy New Relic code, config, and dependencies

- Remove `newrelic.js` and `apps/mercato/src/__tests__/newrelic-config.test.ts`.
- Remove `applyLegacyNewRelicAgentPreload` and related legacy preload/stripping logic from `packages/cli/src/lib/server-process-environment.ts` so operator-configured `NODE_OPTIONS` (including manual `-r newrelic`) passes through unmodified and `NEW_RELIC_LICENSE_KEY` no longer auto-preloads `newrelic`; update unit tests.
- Remove `newrelic` and orphaned `dependenciesMeta` entries (`@newrelic/fn-inspect`, `@newrelic/native-metrics`, `@datadog/pprof`) from workspace manifests and template `package.json.template`, and refresh `yarn.lock`.

### Phase 2: Clean up Docker, Compose, env templates, docs, spec, and upgrade note

- Remove `newrelic.js` copies from `Dockerfile` and `docker/preview/Dockerfile`, and remove legacy `NEW_RELIC_*` env passthroughs from `starters/docker/compose.fullapp*.yml` and root `docker-compose.fullapp*.yml`.
- Remove the deprecated legacy New Relic APM env block from `apps/mercato/.env.example` and `packages/create-app/template/.env.example`, keeping `TELEMETRY_BACKEND=newrelic` OTLP docs intact, and verify `yarn template:sync`.
- Update `production-readiness.mdx`, `gdpr/hardening.mdx`, `gdpr/sub-processors.mdx`, `.ai/specs/2026-04-29-telemetry-and-otel.md`, and add the removal fragment in `upgrade-notes/unreleased/`.

## Risks

- Removing `newrelic` from `package.json` changes `yarn.lock`; must verify no workspace package imports `newrelic` or its transitive `@newrelic/*`/`@datadog/pprof` packages, and verify `yarn install --immutable` / builds / tests remain green.
- Root `docker-compose.fullapp*.yml` files must remain byte-equal (plus 4-line header) to `starters/docker/compose.fullapp*.yml` (`scripts/__tests__/root-compose-backcompat.test.mjs`).
- Operators who self-install `newrelic` and configure `NODE_OPTIONS="-r newrelic"` must not have `NODE_OPTIONS` stripped by `buildServerProcessEnvironment`.

## Progress

PR: #14127

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Remove legacy New Relic code, config, and dependencies

- [x] 1.1 Remove root newrelic.js and its unit test — `804b4dc5ce9`
- [x] 1.2 Remove legacy New Relic preload from server-process-environment and update tests — `dea1340b8b8`
- [x] 1.3 Remove newrelic dependencies and refresh yarn.lock — `a57da9764bf`
- [x] Validation fix: prune 4 orphaned resolutions exposed by `yarn check:resolutions` after removing `newrelic` — `1a158e43e69`

### Phase 2: Clean up Docker, Compose, env templates, docs, spec, and upgrade note

- [x] 2.1 Clean up Dockerfile and fullapp Compose legacy New Relic references — `e1ea091ad1b`
- [x] 2.2 Remove legacy New Relic APM env block from .env.example and sync create-app template — `6443b7abcf9`
- [x] 2.3 Update docs, telemetry spec, and add removal upgrade-note fragment — `4ebc71f09d3`
- [x] Review fix: merge `main` (incl. #14124 CI mock fixes) and keep optional `warn` parameter on `buildServerProcessEnvironment` as a `@deprecated` no-op (`earliest-removal=0.13.0`) with test and upgrade-note/spec documentation
