# Honor `OTEL_METRIC_EXPORT_INTERVAL` and `OTEL_METRIC_EXPORT_TIMEOUT` in `OtlpProvider`

- **Source doc:** `.ai/specs/2026-04-29-telemetry-and-otel.md`
- **Branch:** `fix/telemetry-metric-export-interval`
- **Engine:** `om-auto-create-pr (steps: 7, --loop: no)`

## Goal

Read and validate the standard OpenTelemetry `OTEL_METRIC_EXPORT_INTERVAL` and `OTEL_METRIC_EXPORT_TIMEOUT` environment variables in `packages/telemetry/src/env.ts` and pass them to `PeriodicExportingMetricReader` in `packages/telemetry/src/provider/otlp-provider.ts` with safe clamping (`>= 1000 ms`, `<= 2_147_483_647 ms`, `exportTimeoutMillis <= exportIntervalMillis`), preserving the existing `60000 ms` / `30000 ms` defaults when unset, plus unit tests and docs.

## Scope

- `packages/telemetry/src/env.ts`: add `DEFAULT_METRIC_EXPORT_INTERVAL_MS` (`60_000`), `DEFAULT_METRIC_EXPORT_TIMEOUT_MS` (`30_000`), `MIN_METRIC_EXPORT_INTERVAL_MS` (`1_000`), `MIN_METRIC_EXPORT_TIMEOUT_MS` (`1_000`), and parse `OTEL_METRIC_EXPORT_INTERVAL` / `OTEL_METRIC_EXPORT_TIMEOUT` onto `TelemetryEnv` as `metricExportIntervalMs` and `metricExportTimeoutMs`. Ignore invalid, non-integer, `NaN`, or `<= 0` values (falling back to defaults), clamp positive integers to `[1_000, 2_147_483_647]` ms, and clamp `metricExportTimeoutMs <= metricExportIntervalMs` so `PeriodicExportingMetricReader` never throws at startup.
- `packages/telemetry/src/provider/otlp-provider.ts`: pass `exportIntervalMillis: env.metricExportIntervalMs` and `exportTimeoutMillis: env.metricExportTimeoutMs` when constructing the default `PeriodicExportingMetricReader`.
- `packages/telemetry/src/__tests__/env.test.ts`: add unit tests for default values, valid parsing, invalid/non-numeric/zero/negative fallback, minimum and timer-max clamping, and timeout-to-interval clamping.
- `packages/telemetry/src/__tests__/otlp-metric-reader.test.ts`: add unit tests verifying `OtlpProvider` constructs the default `PeriodicExportingMetricReader` with configured `exportIntervalMillis` and clamped `exportTimeoutMillis` (including `OTEL_METRIC_EXPORT_INTERVAL=10000` with unset or `30000` timeout, which otherwise throws in OTel's constructor), and preserves explicit `options.metricReaders` overrides.
- `packages/telemetry/README.md`: document `OTEL_METRIC_EXPORT_INTERVAL` and `OTEL_METRIC_EXPORT_TIMEOUT`, the `60000 ms` default, clamping behavior, and `10000 ms` recommendation for matching the 10-second runtime metrics sampler under high-resolution / load-test monitoring.
- `apps/mercato/.env.example` & `packages/create-app/template/.env.example`: document `OTEL_METRIC_EXPORT_INTERVAL` and `OTEL_METRIC_EXPORT_TIMEOUT` in the telemetry section and verify template sync with `yarn template:sync`.

### Non-goals

- Do not change the unset default export interval (`60000 ms`) or timeout (`30000 ms`), avoiding surprise 6x OTLP metric ingestion cost increases for existing deployments.
- Do not change `packages/telemetry/src/runtime-metrics.ts` (`10_000 ms` sampling interval) or add new metrics.
- Do not alter any frozen/stable contract surface in `BACKWARD_COMPATIBILITY.md`, add production dependencies, or modify trace/log exporters or browser RUM.

## Implementation Plan

### Phase 1: Parse metric export env vars and wire `OtlpProvider`

- **1.1 Parse and validate `OTEL_METRIC_EXPORT_INTERVAL` and `OTEL_METRIC_EXPORT_TIMEOUT` in `packages/telemetry/src/env.ts`** — add strict positive-integer parsing with fallback to `60000`/`30000`, `[1000, 2147483647]` clamping, and `metricExportTimeoutMs <= metricExportIntervalMs` clamping.
- **1.2 Pass configured interval and clamped timeout to `PeriodicExportingMetricReader` in `packages/telemetry/src/provider/otlp-provider.ts`** — wire `exportIntervalMillis` and `exportTimeoutMillis` on the default reader when `this.options.metricReaders` is not supplied.

### Phase 2: Add unit tests

- **2.1 Add env parsing and clamping tests in `packages/telemetry/src/__tests__/env.test.ts`** — cover defaults, valid integers, invalid/non-numeric/zero/negative fallbacks, floor/ceiling clamping, and timeout clamping when interval < timeout.
- **2.2 Add `OtlpProvider` default `PeriodicExportingMetricReader` tests in `packages/telemetry/src/__tests__/otlp-metric-reader.test.ts`** — verify default reader construction with `OTEL_METRIC_EXPORT_INTERVAL=10000` (unset timeout and explicit 30000 timeout) succeeds without throwing and configures the expected interval/timeout, and verify custom `metricReaders` override still wins.

### Phase 3: Document configuration and sync create-app template

- **3.1 Document `OTEL_METRIC_EXPORT_INTERVAL` and `OTEL_METRIC_EXPORT_TIMEOUT` in `packages/telemetry/README.md`** — explain defaults, validation/clamping, and the 10-second alignment option for high-resolution monitoring.
- **3.2 Update `apps/mercato/.env.example` and mirror to `packages/create-app/template/.env.example`** — add commented entries under the Telemetry & Observability block and verify with `yarn template:sync`.

### Phase 4: Full validation gate

- **4.1 Run full validation gate and confirm all checks pass** — run `validation.commands` from `.ai/agentic.config.json` plus `yarn template:sync`.

## Risks

- Low blast radius: default behavior when `OTEL_METRIC_EXPORT_INTERVAL` and `OTEL_METRIC_EXPORT_TIMEOUT` are unset stays identical (`60000 ms` interval, `30000 ms` timeout). Clamping `exportTimeoutMillis <= exportIntervalMillis` and capping at Node's 32-bit timer max (`2_147_483_647 ms`) prevents boot-time constructor throws and timer-overflow busy loops.

## Progress

PR: #11975

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Parse metric export env vars and wire `OtlpProvider`

- [x] 1.1 Parse and validate OTEL_METRIC_EXPORT_INTERVAL and OTEL_METRIC_EXPORT_TIMEOUT in packages/telemetry/src/env.ts — dfc9c08388
- [x] 1.2 Pass configured interval and clamped timeout to PeriodicExportingMetricReader in packages/telemetry/src/provider/otlp-provider.ts — dfc9c08388

### Phase 2: Add unit tests

- [x] 2.1 Add env parsing and clamping tests in packages/telemetry/src/__tests__/env.test.ts — eee1b59021
- [x] 2.2 Add OtlpProvider default PeriodicExportingMetricReader tests in packages/telemetry/src/__tests__/otlp-metric-reader.test.ts — eee1b59021

### Phase 3: Document configuration and sync create-app template

- [x] 3.1 Document OTEL_METRIC_EXPORT_INTERVAL and OTEL_METRIC_EXPORT_TIMEOUT in packages/telemetry/README.md — 7be225ec9f
- [x] 3.2 Update apps/mercato/.env.example and mirror to packages/create-app/template/.env.example — 7be225ec9f

### Phase 4: Full validation gate

- [x] 4.1 Run full validation gate and confirm all checks pass — local gate passed (`build:packages` 74/74, `generate`, `i18n:check-sync`, `i18n:check-values --baseline`, `i18n:check-usage`, `template:sync`, `typecheck` 72/72, `build:app`, `@open-mercato/telemetry` tests 24/24, `create-mercato-app` tests 1376/1376 active; `yarn test` failed only on pre-existing local-host gap in `@open-mercato/enterprise` `engine-distributed-cli.test.ts` due to absent Postgres client binaries on host PATH)
