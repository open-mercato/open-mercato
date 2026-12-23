# Stop clearing the page-global resource-timing buffer in BrowserTelemetry

- **Issue:** #5440
- **Source doc:** `.ai/specs/2026-08-11-browser-rum-telemetry.md`
- **Branch:** `fix/telemetry-stop-clearing-resource-timings`
- **Engine:** `om-auto-create-pr (steps: 3, --loop: no)`

## Goal

Remove `clearTimingResources: true` from `FetchInstrumentation` in `packages/telemetry/src/browser/BrowserTelemetry.tsx` so browser RUM uses OpenTelemetry's default (`false`) and stops wiping the page-global `performance.clearResourceTimings()` buffer, add a brief inline rationale comment, and cover the invariant with a unit regression test.

## Scope

- `packages/telemetry/src/browser/BrowserTelemetry.tsx`: remove `clearTimingResources: true` from `FetchInstrumentation` options and add a short inline comment explaining why the global resource-timing buffer is left untouched (`PerformanceObserver` streams resource entries independently of the browser's fixed-size global buffer; clearing it starves other page perf consumers and can race with `DocumentLoadInstrumentation`).
- `packages/telemetry/src/browser/__tests__/browser-telemetry.test.tsx`: widen `mockFetchInstrumentationConfigs` typing to include `clearTimingResources?: boolean` and add a regression test asserting `clearTimingResources` is not set to `true`.

### Non-goals

- No changes to `DocumentLoadInstrumentation`, `BatchSpanProcessor`, server telemetry, proxy routes, env vars, or public contracts (`BACKWARD_COMPATIBILITY.md` unaffected).
- No patching or forking of `@opentelemetry/instrumentation-fetch`.
- No global `performance.setResourceTimingBufferSize` or `resourcetimingbufferfull` mutations.

## Implementation Plan

### Phase 1: Remove `clearTimingResources: true` and add regression test

- **1.1 Remove `clearTimingResources: true` from `FetchInstrumentation` with explanatory comment** — delete `clearTimingResources: true` in `packages/telemetry/src/browser/BrowserTelemetry.tsx` and explain inline why OpenTelemetry's `false` default is kept.
- **1.2 Add unit regression test ensuring `clearTimingResources` is not enabled** — extend the `FetchInstrumentation` mock config capture in `packages/telemetry/src/browser/__tests__/browser-telemetry.test.tsx` and assert `clearTimingResources` is not `true`.

### Phase 2: Validation and verification

- **2.1 Run full validation gate and confirm all checks pass** — run the configured `validation.commands` gate in `.ai/agentic.config.json` and confirm all checks are green.

## Risks

- Low blast radius: single option change in opt-in browser RUM (`TELEMETRY_BROWSER_ENABLED` is off by default). Browsers cap the global resource-timing buffer at a fixed size (~250 entries), and `FetchInstrumentation` streams entries via per-request `PerformanceObserver` independently of buffer fullness, so dropping the flag does not introduce memory growth or lose spans in long-lived backoffice sessions.

## Progress

PR: #11953

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Remove `clearTimingResources: true` and add regression test

- [x] 1.1 Remove clearTimingResources: true from FetchInstrumentation with explanatory comment — 0239bfeb22
- [x] 1.2 Add unit regression test ensuring clearTimingResources is not enabled — 0239bfeb22

### Phase 2: Validation and verification

- [x] 2.1 Run full validation gate and confirm all checks pass — local gate passed (`build:packages`, `generate`, `i18n:check-sync`, `i18n:check-values --baseline`, `i18n:check-usage`, `typecheck` 72/72, `build:app`, `@open-mercato/telemetry` tests 23/23, `yarn test` 68/70 with pre-existing local env failure in `@open-mercato/enterprise` `engine-distributed-cli.test.ts` due to absent `psql`/`pg_restore`/`pg_dump` on host PATH)
