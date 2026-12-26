# Telemetry Package with Pluggable OTLP Backend

## TLDR

Add a new optional package **`@open-mercato/telemetry`** that gives modules vendor-neutral spans, counters, histograms, an error funnel (`reportError`), and a remote sink/context extension for the canonical `@open-mercato/shared/lib/logger` facade. It is backed by a pluggable `TelemetryProvider` interface. The default provider speaks **OpenTelemetry (OTLP)**, shipped as an optional dependency; an explicit `console` provider plugs in through the same seam. Any OTLP backend (New Relic, Datadog, Grafana/Tempo, Honeycomb, SigNoz, …) is a one-line env change — no adapter, no vendor SDK.

Telemetry is **disabled and not runtime-loaded by default**. App, CLI, API, and queue integration points consult a tiny bridge in `@open-mercato/shared` before dynamically importing this package. Unset, `noop`, and unregistered backend values are absolute off: no logger extension, runtime bridge, SDK hook, or export path is registered. A custom provider activates only through an explicit bootstrap that imports this package, registers the configured provider name, and calls `initTelemetry()`. When on (`TELEMETRY_BACKEND=…`), the package wires standard OTEL env vars, auto-instruments Next.js / Postgres / fetch, and propagates W3C trace context across queue jobs, the event bus, and outbound webhooks.

The package is **opt-in at runtime**. Package managers may install its optional dependencies, but disabled deployments do not evaluate the telemetry package or OTEL SDK and register no hooks. It is **decoupled from any single vendor**: OTLP is the transport because it already covers every major backend, but the architecture locks no one in.

This design reflects a **working reference implementation** (Phase 1 + Phase 2 built and validated end-to-end against live OTLP backends). The notable corrections it produced — a **provider delegation model** for tracing (not a finished-span sink), a `globalThis` provider registry that survives bundled-vs-source worker module copies, queue trace carriers on the job `metadata` channel, and a first-class PII-hygiene posture — are folded into the sections below.

This spec also defines how **issue #60** ("global telemetry handler for exception handling") integrates: `reportError` is the conduit (shipped in Phase 1); #60 owns the policy (which exceptions are loud vs. silent, sampling, rate-limiting).

**In scope:**

- New `packages/telemetry` workspace.
- Vendor-neutral facade: `withSpan`, `counter`, `histogram`, `gauge`, `reportError`, `initTelemetry`, `TelemetryProvider`, `registerProvider`.
- Integration with the shared structured logger: one local output path, one optional remote sink, and `trace_id`/`span_id` enrichment when a span is active.
- OTLP provider (delegation model) as an optional dep; `console`/`noop` providers with no heavy deps.
- Error reporting via OTLP exception records on the active span + a structured error log + an `om.errors` counter.
- W3C trace-context propagation across HTTP, queue jobs, event bus dispatch, SSE bridge, outbound webhooks.
- Auto-instrumentation of Next.js handlers, MikroORM/pg, undici/fetch, the queue worker, and event-bus dispatch.
- PII-hygiene posture: `pg` parameter-value capture disabled, an email-redaction backstop, tenant/org/user IDs as opaque span attributes only.
- Built-in metrics: standard HTTP, database-pool, Node.js runtime, and process/V8
  measurements plus `om.*` for what has no semconv equivalent.
- AGENTS.md guidance for module authors.

**Out of scope:**

- Vendor-specific dashboards, alert rules, or SLOs.
- Browser/RUM telemetry and customer-portal frontend telemetry. (Backoffice browser RUM has since landed separately — see `.ai/specs/2026-08-11-browser-rum-telemetry.md`.)
- Log aggregation infrastructure (shipping logs to a backend is a deployment concern).
- Replacing the existing New Relic agent in one go — modern NR ingests OTLP, so it is reachable as a plain OTLP backend; full retirement of the legacy `newrelic.js` host agent is a future spec.
- A full structured-logging migration of every existing `console.*` callsite — Phase 1 migrates the noisiest, the rest is opportunistic ("Boy Scout Rule").
- **AI SDK call instrumentation.** Open Mercato ships the Vercel AI SDK (`ai@^6`) across `core`/`search`/`ai-assistant`, but no call site enables `experimental_telemetry` today, so this package emits no `ai.*` spans on its own. Turning it on is per-call-site (or chokepoint) opt-in that belongs to the AI module, concentrates the prompt/completion PII-review burden, and does not lift from any reference implementation. It is a **follow-up owned by `ai-assistant`** (see S6) — once telemetry is enabled, the OTEL tracer this package installs makes those spans light up with one change at the model-factory chokepoint.

---

## Overview

Open Mercato has a canonical structured logger at `@open-mercato/shared/lib/logger`, with namespaces, structured fields, child bindings, redaction, `OM_LOG_LEVEL`, pretty output, and protocol-safe stderr routing. What it lacks is an optional provider sink and active-trace correlation. Telemetry extends this existing facade after successful opt-in initialization; it does not replace or duplicate it.

The only existing observability layer is **New Relic at the host process**: `newrelic@^14` in `package.json` (root and `apps/mercato`). The agent auto-instruments HTTP/SQL but module code can't emit custom spans, metrics, or structured logs into it without importing `newrelic` directly — which couples module code to a single vendor and an apm-license-gated SDK.

Third-party module authors, who are increasingly the consumer of `@open-mercato/core` (per the Backward Compatibility Contract in root `AGENTS.md`), have no observability seam at all today.

This spec proposes a thin, opt-in, vendor-neutral telemetry layer that fills both gaps without forcing any consumer to take on OTEL — or any specific vendor — they don't already want.

---

## Problem Statement

### P1 — No telemetry sink or trace correlation in the shared logger

The shared logger provides the local structured record, but without a telemetry extension it has no active `trace_id`/`span_id` enrichment or OTLP log sink. Operators cannot correlate a local application record with the trace that produced it.

### P2 — Trace context dies at every boundary

Even if NR auto-instruments inbound HTTP, the trace context is dropped at:

- queue job enqueue → worker dequeue (no trace carrier on the job),
- event bus publish → subscriber (no trace carrier on the event envelope),
- SSE bridge from server → browser (no propagation header),
- outbound webhooks (no W3C Trace Context header on delivery).

This makes distributed traces unusable for any flow that crosses a worker, a subscriber, or a webhook — i.e. most non-trivial Open Mercato flows.

### P3 — No way for third-party modules to instrument

A module author building, say, an integration provider has no `withSpan('myprovider.sync.run')` to call. They can `console.log` (lost in stdout) or import `newrelic` (coupling to one vendor, breaking BC if NR is dropped). There is no platform contract for "emit a span, a counter, or a structured log."

### P4 — Coupling to OTEL concepts vs. coupling to OTEL SDK

OTEL is the de-facto standard for observability instrumentation. Spans, attributes, baggage, and W3C Trace Context are not "OTEL-specific" — they are how the entire industry models tracing now. Re-inventing them under a different name is the **OpenTracing-vs-OpenTelemetry mistake** and should not be repeated.

But the OTEL **SDK** is heavy (~3-5 MB installed, complex init, opinionated about resource detection) and not every Open Mercato deployment wants it. We need the conceptual API to feel OTEL-shaped *without* dragging the SDK into installs that don't enable telemetry.

### P5 — Coexistence with the existing New Relic agent

Existing deployments rely on `newrelic`. The new telemetry layer must not break them. It must be possible to (a) keep NR-only, (b) switch to OTEL-only, or (c) run NR for host-process auto-instrumentation while the new facade emits *additional* custom spans/metrics. We can't break (a) for users who haven't opted in.

### P6 — Issue #60 needs a place to land

Issue #60 calls for a centralized exception handler that consciously decides which exceptions surface vs. silently swallow. The natural home for that handler's output is the same telemetry facade — errors should be log records with span exceptions attached to the active trace. Without the facade, #60 has nowhere to write to except `console.error` (the very pattern it's trying to fix).

---

## Proposed Solution

### S1 — New package: `@open-mercato/telemetry`

Add `packages/telemetry/` as a workspace. Layout:

```
telemetry/
├── AGENTS.md
├── README.md
├── package.json
├── build.mjs / watch.mjs            # esbuild, mirrors packages/queue
├── src/
│   ├── index.ts                     # public facade exports
│   ├── nextjs.ts                    # enabled Next.js runtime helpers
│   ├── nextjs-config.ts             # config-only OTEL externals list; no runtime imports
│   ├── facade/
│   │   ├── logger-bridge.ts         # shared-logger context + remote sink adapter
│   │   ├── tracer.ts                # withSpan, currentSpan, setAttributes
│   │   ├── meter.ts                 # counter, histogram, gauge (optional UCUM unit)
│   │   ├── context.ts               # AsyncLocalStorage carrier for span context
│   │   ├── report-error.ts          # reportError funnel (span exception + error log + counter)
│   │   ├── propagation.ts           # captureTraceContext / continueTrace
│   │   ├── redact.ts                # redactPii backstop (emails)
│   │   └── serialize.ts             # serializeError (stack-only, cause-folded, PII-safe)
│   ├── provider/
│   │   ├── provider.ts              # TelemetryProvider interface + capability flags
│   │   ├── registry.ts              # registerProvider / resolve-from-env (globalThis-held)
│   │   ├── noop-provider.ts
│   │   ├── console-provider.ts      # explicit local span/metric diagnostics
│   │   ├── otlp-provider.ts         # the ONLY file importing @opentelemetry/* (optional dep)
│   │   └── run-span.ts              # shared sync+async span lifecycle helper
│   ├── instrumentation/
│   │   ├── nextjs.ts                # route handler / page span wrapping
│   │   ├── pg.ts                    # MikroORM/pg auto-instr (param-value capture OFF)
│   │   ├── undici.ts                # outbound fetch
│   │   ├── queue.ts                 # span-per-job; carrier on job payload
│   │   ├── events.ts               # span-per-publish; carrier on event envelope
│   │   ├── sse.ts                   # propagate context to clients
│   │   └── webhooks.ts              # W3C Trace Context header on delivery
│   ├── env.ts                       # env parsing + telemetry config
│   ├── init.ts                      # initTelemetry()
│   └── __tests__/
└── tsconfig.json
```

Public API exports only the facade and `initTelemetry`/`registerProvider`. Module code never imports from `provider/` or `instrumentation/` directly.

**Why a package, not an app module.** Telemetry is a cross-cutting platform concern that `packages/{core,queue,events,webhooks,cli,ui}` must be able to import to do propagation and auto-instrumentation. Dependency direction only flows packages → app, so a module under `apps/mercato/src/modules/` could never be imported by those packages — which would make Phase 2 (boundary propagation) impossible. A package is also the only form that ships to third-party module authors as a stable `@open-mercato/telemetry` import, satisfying the Backward Compatibility Contract's "give module authors a seam" goal. (A reference implementation built this as an `@app` module only because that deployment could not add workspace packages; its facade was kept package-shaped precisely so it could lift to `packages/telemetry` here.)

### S2 — Vendor-neutral facade + shared logger extension + provider delegation

```ts
// @open-mercato/telemetry

export interface SpanOptions {
  attributes?: Record<string, string | number | boolean>
  kind?: 'internal' | 'server' | 'client' | 'producer' | 'consumer'
  // Start a NEW trace rather than nesting under the active context, so the
  // sampler decides for this span alone. Without it a long-lived job inherits
  // one `ParentBased` decision taken on whatever request triggered it: below
  // ratio 1.0 a whole run can emit nothing, at 1.0 it becomes a single
  // unrenderable trace. See "Rooting long-lived work" below.
  root?: boolean
  // Causal links to other traces, as W3C carriers. Empty/malformed carriers are
  // dropped rather than emitted as invalid links.
  links?: TraceCarrier[]
}

export interface Span {
  setAttribute(key: string, value: string | number | boolean): void
  // Rename an in-flight span whose identity is only known once it has run (a
  // read that turns out to have drained its stream). Optional so a third-party
  // provider predating it still satisfies the interface — call it as
  // `span.updateName?.(…)` and treat "not renamed" as a tolerable degradation.
  updateName?(name: string): void
  recordException(err: unknown): void
  setStatus(status: 'ok' | 'error', description?: string): void
  end(): void
}

export function withSpan<T>(
  name: string,
  fn: (span: Span) => Promise<T> | T,
  opts?: SpanOptions,
): Promise<T>

export function counter(name: string, value: number, attrs?: Record<string, string>, unit?: string): void
export function histogram(name: string, value: number, attrs?: Record<string, string>, unit?: string): void
export function gauge(name: string, value: number, attrs?: Record<string, string>, unit?: string): void

export function reportError(err: unknown, ctx?: Record<string, unknown>): void

export function initTelemetry(): Promise<void>
export function registerProvider(provider: TelemetryProvider): void
```

`withSpan`, `counter`, `histogram`, `gauge`, and `reportError` are available to code that explicitly imports this server-only package. Platform integration points do not import it while off. Application logging always uses `createLogger(namespace)` from `@open-mercato/shared/lib/logger`; after telemetry starts, a process-wide extension adds active trace context to the local record and forwards exactly one normalized record to `provider.emitLog`. Extension failures never affect application behavior, and the shared `OM_LOG_LEVEL` gate controls both local and remote volume.

#### The `TelemetryProvider` interface — tracing is delegation, not a span sink

```ts
export type TelemetrySignal = 'traces' | 'metrics' | 'logs' | 'errors'

export interface TelemetryProvider {
  name: string
  supports: TelemetrySignal[]                 // capability flags — unsupported signals no-op
  start(): Promise<void>
  shutdown(): Promise<void>                    // forceFlush + provider teardown

  // Tracing uses a DELEGATION model: the provider creates the span and runs `fn`
  // inside its active context, so OTEL auto-instrumentation (pg/http/undici) nests
  // under it in one trace.
  runInSpan<T>(name: string, options: SpanOptions, fn: (span: Span) => T): T
  activeSpan(): Span | undefined

  // Cross-boundary propagation (Phase 2): write the active trace context into a
  // carrier, and continue a trace from a carrier under a new active span.
  inject(carrier: Record<string, string>): void
  runInRemoteSpan<T>(carrier: Record<string, string>, name: string, options: SpanOptions, fn: (span: Span) => T): T

  // Logs and metrics stay sink-style (fire-and-forget).
  emitLog(record: LogRecord): void
  recordMetric(point: MetricPoint): void

  // Lets logger stamp trace_id/span_id onto stdout lines (undefined for noop/console).
  activeTraceContext?(): { traceId: string; spanId: string } | undefined
}
```

> **Tracing must be delegation, not an `emitSpan(SpanData)` sink** — this is the single most important correction the reference implementation produced. An earlier sketch had the facade own the span lifecycle and hand a *finished* `SpanData` to the provider. That cannot work with real OTEL auto-instrumentation: the `pg`/HTTP/undici instrumentations create their own spans and read the parent from **OTEL's active-span context**. A finished-span sink is never the active parent, so auto-spans orphan into separate traces and the headline "follow a request into its DB queries" waterfall never forms. So the provider owns span creation and runs `fn` inside the span's active context (`runInSpan`), recording exceptions/duration on settle (a shared `run-span.ts` helper handles sync + async uniformly). `activeSpan()` bridges `reportError`/`currentSpan` to whatever span is active — including auto-instrumented ones. Logs/metrics are genuinely fire-and-forget, so they remain sinks. This mirrors OTEL's own `startActiveSpan` shape.

`initTelemetry()` resolves **one active provider** only after an enabled backend is explicitly selected. The off path does not consult the custom-provider registry or install any process-wide bridges.

#### Rooting long-lived work — `root` + `links`

`ParentBasedSampler` only rolls the dice at a trace's **root**; every descendant inherits that one decision. Trace context propagates from the triggering HTTP request through the queue into the worker, so a job that runs for hours or days is a single trace under a single decision taken on a request from long before it. Both ends of the ratio fail:

- **Ratio < 1 — the run is a coin flip.** At 0.25 three runs in four emit *nothing at all*, for their entire life, and nothing can be done from outside once the flip is lost.
- **Ratio = 1 — a firehose into one unrenderable trace.** A single backfill pod emitted ~1.14M spans in two hours under one `trace_id`.

`withSpan(name, fn, { root: true })` makes OTEL drop the parent from the context it samples against, so the span starts a new trace and the sampler takes a **fresh** decision. Applied to the unit of work the analysis actually reasons about — a batch, a page — this bounds trace size and turns one decision per *run* into one per *unit*.

That is a large reduction in blind spots, not a guarantee of visibility. Head sampling at probability `p` is independent per root, so a run of `n` units still emits nothing with probability `(1 - p)^n`. At `p = 0.25` that is 75% for a single-batch run (one decision either way — rooting cannot help there), 32% at four batches, 0.3% at twenty, and negligible beyond — and the long-lived runs this exists for are exactly the many-batch ones. A deployment that needs *every* run represented must either raise the ratio to 1.0 (rooting still bounds each trace, but emits every span) or add a tail/run-level mechanism; neither is in scope here.

Rooting alone would sever causality, so `links` carries it: a rooted span links back to the run's trace via a W3C carrier (`captureTraceContext()`, or the `_trace` carrier off a queue payload). Link extraction runs against `ROOT_CONTEXT`, never the active context, so an empty carrier yields *no link* instead of silently linking a span to its own ambient parent.

This is deliberately a **primitive, not a policy**: the facade exposes `root`/`links` and the caller decides what a trace-worthy unit is. `data_sync`'s sync engine is the first consumer (see S6).

#### Emitting spans from packages that must not depend on this one

`@open-mercato/core` cannot import `@open-mercato/telemetry` — that would put the package (and its optional OTEL dependency tree) on the dependency path of every core consumer, including ones with telemetry off. The existing **shared runtime bridge** (`@open-mercato/shared/lib/telemetry/runtime`, the `globalThis` symbol registry `initTelemetry()` already populates) is the sanctioned channel, so it carries span creation too:

- `TelemetryRuntime.withSpan?` — **optional** on the interface, so a bootstrap that predates it still satisfies the contract.
- `withTelemetrySpan(name, fn, options?)` — the consumer-side helper. With telemetry off it is `fn` plus one global lookup: no span object is allocated, no provider is resolved, and the OTEL SDK is never reached.
- `captureTelemetryTrace()` — the active trace as a carrier for `links`, or `undefined` when nothing is active (which callers pass through as "no link").

The bridge deliberately exposes only the `setAttributes` slice of `Span`; it can widen additively if a consumer needs more.

### S3 — Pluggable provider, OTLP as default

Built-in providers:

| Provider | Deps | Activation |
|---|---|---|
| `noop` | none | internal fallback provider; no host runtime is registered while off |
| `console` | shared logger only | `TELEMETRY_BACKEND=console` |
| `otlp` | `@opentelemetry/*` (optional) | `TELEMETRY_BACKEND=otlp` (also accepts vendor aliases like `newrelic`, `signoz` → same OTLP provider, different endpoint) |

OTEL packages live in **`optionalDependencies`**. Package managers normally install optional dependencies unless configured otherwise, so this is not a zero-install-size guarantee. The guarantee is that disabled host paths never import this package and `otlp-provider.ts` is dynamically imported only for an OTLP backend:

```jsonc
{
  "optionalDependencies": {
    "@opentelemetry/api": "^1.x",
    "@opentelemetry/core": "^1.x",
    "@opentelemetry/sdk-node": "^0.x",
    "@opentelemetry/exporter-trace-otlp-http": "^0.x",
    "@opentelemetry/exporter-metrics-otlp-http": "^0.x",
    "@opentelemetry/exporter-logs-otlp-http": "^0.x",
    "@opentelemetry/instrumentation-pg": "^0.x",
    "@opentelemetry/instrumentation-undici": "^0.x"
  }
}
```

`otlp-provider.ts` is the **only** file that imports from `@opentelemetry/*`, loaded via dynamic `await import()` so the SDK resolves only when the provider is actually constructed. The OTEL packages are externalized from the build.

**Worker-bundle copies share one provider via `globalThis`.** The CLI worker bootstrap esbuild-bundles the generated DI registry, which can pull in a *private copy* of the telemetry module while job handlers load the *source* copy. To stop init setting the provider on one copy while handlers read a still-noop other, the resolved active provider is held on a `globalThis` registry key (`registry.ts`). Both copies — and any future bundling boundary — share the single instance.

Backends with no OTLP-native endpoint, or that need richer per-signal control, can register a custom provider via `registerProvider()` from app bootstrap before `initTelemetry()`.

### S4 — Activation and configuration

`initTelemetry()` is dynamically imported and called once from:

- `apps/mercato/instrumentation.ts` (Next.js standard hook; to be added — none exists today),
- the **CLI entry** in `packages/cli` (`bin.ts`) — for every bootstrap-requiring command (worker, scheduler, …), *before* the app module graph loads. Worker processes do not run `instrumentation.ts`.
- any custom standalone entry (e.g. long-running CLI commands).

All call paths are idempotent. Each host first calls `isTelemetryBackendEnabled()` from shared code; unset, `noop`, and unknown values do not import this package. Calling `initTelemetry()` directly while off is also an absolute no-op.

**Load-order requirement (worker/scheduler DB spans).** OpenTelemetry's `pg`/`undici` auto-instrumentation only records spans for a module required *after* the SDK has started. A worker process loads MikroORM's Postgres driver (`@mikro-orm/postgresql` → `pg`) during CLI bootstrap and per-job container creation. If `initTelemetry()` runs only inside `runWorker` (after bootstrap), the `pg` queries inside job handlers emit **no spans** — the trace shows only the bullmq-otel `add`/`process`/`complete` envelope, with an empty job body. The fix: `bin.ts` calls `initTelemetry()` **before** it dynamically imports the mercato entry (so nothing app-side loads `pg` first). Verified end-to-end against a live OTLP backend: unfixed worker → `process` span with zero `pg` children; fixed worker → the full `findPendingVerification` query tree nested under `process <queue>`. (The in-process `runWorker` init remains as an idempotent fallback.)

Env variables:

| Var | Purpose |
|---|---|
| `TELEMETRY_BACKEND` | selector: `otlp \| console \| noop` (vendor aliases such as `newrelic`/`signoz` map to `otlp`); default unset = `noop`/off |
| `OM_LOG_LEVEL` | shared logger threshold: `debug \| info \| warn \| error`; gates both local output and remote telemetry log export |
| `OM_LOG_PRETTY` / `OM_LOG_DESTINATION` | shared logger formatting and stdout/stderr destination controls |
| `TELEMETRY_SAMPLING_RATIO` | `0.0`–`1.0` (default `1.0` dev / `0.1` prod) |
| `OTEL_SERVICE_NAME` | standard OTEL var (one stable service name across environments) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | standard OTEL var |
| `OTEL_EXPORTER_OTLP_HEADERS` | standard OTEL var (e.g. ingestion key) |
| `OTEL_RESOURCE_ATTRIBUTES` | standard OTEL var (carry `deployment.environment` here to separate envs under one service) |
| `TELEMETRY_TRUST_INBOUND_TRACE` | default false; when false, both standard and backup inbound/global trace headers are ignored and async queues use the dedicated carrier instead of richer `bullmq-otel` spans |

All standard OTEL env vars from the OpenTelemetry environment-variable spec are honored when the OTLP provider is selected. Switching backend is changing `TELEMETRY_BACKEND` + its endpoint/headers; adding another OTLP backend later is **no new code**.

### S5 — Trace-context propagation

The package owns one `AsyncLocalStorage<SpanContext>` so `withSpan(name, fn)` works across `await` boundaries without consumers passing span objects manually.

Boundaries that need explicit propagation get one-line helpers (`captureTraceContext()` / `continueTrace(carrier, name, fn)`) and, where the platform owns the boundary, automatic wrapping:

- **Queue jobs (per-strategy split)** — Open Mercato's queue has two strategies, handled by the best mechanism for each:
  - **`local`** (file-based; dev default, no-Redis fallback) — W3C context rides on the job's **`metadata._trace` carrier**. `QueuedJob` already has an (unused) `metadata` field; the strategy threads it through, so the carrier uses this **first-class metadata channel** rather than polluting the user payload. **Zero per-callsite code**: `packages/queue` auto-injects at `enqueue` (`attachTraceMetadata`) and auto-continues at dispatch (`runJobInTrace(name, job.metadata, …)` → `continueTrace(carrier, \`queue.${queue}\`, …, { kind: 'consumer' })`). Jobs without a carrier start a fresh root span (additive, non-breaking).
  - **`async`** (BullMQ; prod) — the secure default uses the dedicated `metadata._trace` carrier. When an OTLP backend is active **and** `TELEMETRY_TRUST_INBOUND_TRACE=true`, the strategy may delegate to **`bullmq-otel`** (passed as the `telemetry` option to the BullMQ `Queue` + `Worker`) for richer BullMQ-internal spans. This explicit trust gate is required because `bullmq-otel` uses the process-global propagator; otherwise a caller-supplied backup header would be indistinguishable from a system carrier. If the gate is false or the optional package is absent, the dedicated carrier remains the propagation path.
  - **Because events and webhooks ride the queue, both mechanisms cover them too** (see below) — the consumer (events worker / webhook delivery worker) runs inside whichever trace context the active strategy restored.
- **Event bus** — persistent (queue-backed) subscribers are covered automatically: the event bus enqueues `{ event, payload, options }`, so the queue carrier links the subscriber dispatch to the publisher's trace with no event-bus code. Ephemeral (in-process) subscribers run synchronously inside `emit()`, in the publisher's async-context span, so they are already in-trace. (A named `event.<id>` child span per dispatch is an optional refinement, not required for continuity.)
- **Outbound webhooks** — delivery is queued (`enqueueWebhookDelivery` → worker), so it inherits the queue carrier: the delivery worker runs inside the continued trace, and the `undici` auto-instrumentation then injects `traceparent`/`tracestate` onto the outbound `fetch` automatically (alongside the existing Standard Webhooks signing). No webhooks-package change needed.
- **SSE bridge (deferred)** — server-emitted events could include `traceparent` so the client (`useAppEvent`/`useOperationProgress`) can correlate. This is **out of scope** (browser RUM is out of scope), so it is not wired; the server emit point (`events` SSE route) is the place to add it later.

> **Inbound/global trace trust.** Both `traceparent` and `x-original-traceparent` are caller-controlled at an HTTP boundary; the backup header is not an authenticity signal. The global propagator therefore starts a fresh root and ignores both headers by default. `TELEMETRY_TRUST_INBOUND_TRACE=true` explicitly enables standard/backup extraction for deployments behind a trusted upstream. The hand-rolled queue/event carrier is independent (it uses a dedicated `queuePropagator` directly) and remains available without trusting inbound headers.

### S6 — Auto-instrumentation surfaces

When `TELEMETRY_BACKEND` is set, `initTelemetry()` registers:

- **Next.js** — wrap route handlers (`/api/**`) and page renders. `http.method`, `http.route`, `http.status_code`, `om.tenant_id`, `om.organization_id` (when authenticated). The shared API handler chokepoint is the natural hook for hand-rolled routes.
- **MikroORM/pg** — `@opentelemetry/instrumentation-pg` for raw queries (every Knex/MikroORM SQL query becomes a span with duration → DB-call monitoring + slow-query view). **Parameter-value capture is disabled** (`enhancedDatabaseReporting: false`, centralized and regression-tested) — see Privacy.
- **Outbound HTTP** — `@opentelemetry/instrumentation-undici` covers Node fetch.
- **Queue worker** — span per job (`queue.<queue-name>`), attributes for queue name, attempt, duration. Errors recorded. Continues the producer trace (S5).
- **Event bus** — span per dispatch (`event.<event-id>`), child span per subscriber.
- **Cache** — `cache.get`/`cache.set` spans (lightweight; under sampling).
- **Data sync engine** — `data_sync.import.batch` / `data_sync.export.batch`, one **root** span per batch (S2, "Rooting long-lived work"), linked back to the run's trace and carrying `data_sync.run_id`, `data_sync.integration_id`, `data_sync.provider_key`, `data_sync.entity_type`, `data_sync.direction`, `data_sync.batch_index`, per-batch counters, and `om.tenant_id` / `om.organization_id`.

  Instrumenting the **engine** rather than each adapter is what makes this free for every integration (subiekt, akeneo, the mail channels, anything future) and stops each one hand-rolling its own — and getting it wrong, since an adapter-created span cannot root itself without this primitive. The span covers the adapter's read *and* the engine's per-batch bookkeeping, so a batch trace is self-contained.

  This forces one structural change: the engine must drive the adapter's async iterator explicitly (`lib/batch-stream.ts`) rather than with `for await`, because an adapter generator does its real work — read, transform, upsert — *before* it yields, so only a span wrapping `next()` contains it. Closing reproduces the language's own `IteratorClose` rules (see R18) so adapter `finally` blocks are unaffected. Regression-tested in `lib/__tests__/sync-engine-stream-cleanup.test.ts`.

  Wrapping `next()` means the read that finds the stream drained is inside a span too — it is real adapter work, often a remote page fetch that comes back empty, so it stays traced, but it is not a batch. `forEachBatch` renames it (`Span.updateName`) to `data_sync.import.drain` / `data_sync.export.drain`, so a run over N batches emits exactly N `*.batch` spans plus one `*.drain`, and the drain span carries the run attributes but no `batch_index` and no counters. Without the rename, batch counts would be N+1 (1 for an empty run) and every batch-latency panel would carry one unlabelled sample per run.

> **AI SDK spans are a follow-up owned by `ai-assistant`, not part of this package.** Open Mercato ships the Vercel AI SDK (`ai@^6`) across `core`/`search`/`ai-assistant`, and the OTLP provider installs a global tracer the AI SDK can emit into — but the SDK only emits `ai.*` spans when a call passes `experimental_telemetry: { isEnabled: true }`, which no call site does today. Enabling it is per-call-site (or chokepoint) opt-in, concentrates the prompt/completion PII-review burden, and is module-owned. The clean home is the **model-factory chokepoint** (`packages/ai-assistant/.../model-factory.ts` / `packages/shared/src/lib/ai/llm-provider.ts`): enable telemetry once there with `recordInputs`/`recordOutputs` **forced off** so prompts/completions never reach spans, rather than editing all 15 call sites. Tracked as a follow-up; this PR ships no AI instrumentation.

Built-in metrics — prefer **OpenTelemetry semantic-convention** instruments where one exists, reserve `om.*` for what has none **or** for a name an auto-instrumentation registered by the OTLP provider already emits (two instruments must never share a name). Under OTLP, every histogram recorded in seconds is created with explicit second-scaled bucket boundaries (`SECONDS_HISTOGRAM_BUCKETS`, 1 ms … 300 s) so percentiles survive aggregation:

| Metric | Type | Labels | Notes |
|---|---|---|---|
| `http.server.request.duration` | histogram (`s`) | `http.request.method`, `http.route`, `http.response.status_code`, `error.type` | semconv standard; request count derives from histogram count |
| `om.errors` | counter | `module` | app-specific; no semconv equivalent |
| `om.db.pool.connections` | gauge (`{connection}`) | `pool=primary\|search.pgvector\|events.publisher\|enterprise.kms\|replica:<i>\|replica:<module>:<i>`, `state=idle\|used` | sampled database-pool connections by state across primary, read replicas, and long-lived secondary pools; `om.*` because `PgInstrumentation` already emits the semconv `db.client.connection.count` |
| `om.db.pool.pending_requests` | gauge (`{request}`) | `pool=primary\|search.pgvector\|events.publisher\|enterprise.kms\|replica:<i>\|replica:<module>:<i>` | sampled callers waiting to acquire a connection; `om.*` because `PgInstrumentation` already emits the semconv `db.client.connection.pending_requests` |
| `om.db.pool.max` | gauge (`{connection}`) | `pool=primary\|search.pgvector\|events.publisher\|enterprise.kms\|replica:<i>\|replica:<module>:<i>` | configured maximum size per instrumented database pool |
| `om.db.pool.wait_time` | histogram (`s`) | `pool=primary\|search.pgvector\|events.publisher\|enterprise.kms\|replica:<i>\|replica:<module>:<i>` | caller-observed promise/callback acquisition duration, including new-connection establishment (no `connect` wrapper installed when telemetry is off) |
| `nodejs.eventloop.utilization` | gauge (`1`) | none | utilization delta over the sampling interval |
| `nodejs.eventloop.delay.p50/p90/p99` | gauge (`s`) | none | event-loop delay percentiles over the sampling interval; include the 20 ms monitor resolution (idle ≈ 0.020 s) |
| `process.memory.usage` | gauge (`By`) | none | process RSS |
| `v8js.memory.heap.used` | gauge (`By`) | `v8js.heap.space.name` | used bytes per bounded V8 heap space |
| `om.audit_logs.pending_writes` | gauge (`{task}`) | `stage=crud_dispatch` or `stage=service_write` | sampled accepted access-log tasks at each independently bounded stage |
| `om.audit_logs.oldest_pending_age` | gauge (`s`) | `stage=crud_dispatch` or `stage=service_write` | monotonic age of the oldest accepted task; zero when empty |
| `om.audit_logs.dropped` | counter (`{task}`) | `stage=crud_dispatch` or `stage=service_write`, `reason=capacity` | immediate capacity rejections before async work starts |
| `om.queue.wait_time` | histogram (`s`) | `queue.name` | time from runnable (`availableAt ?? createdAt` / `timestamp + delay`) to worker start; covers all attempts on local and first delivery on BullMQ/external drivers (brokers do not expose a per-retry ready timestamp) |
| `om.queue.job.duration` | histogram (`s`) | `queue.name`, `outcome=ok\|failed` | worker handler execution time across local, BullMQ (with or without `bullmq-otel`), and external drivers; skips quarantine, concurrency refusal, and payload-open deferral |
| `om.queue.job.retries` | counter (`{job}`) | `queue.name` | retried executions (`attemptNumber > 1`) across all queue drivers |
| `om.queue.job.stalled` | counter (`{job}`) | `queue.name` | BullMQ stalled-job redelivery signal |
| `om.queue.depth` | gauge | queue | needs a core queue hook |
| `om.event.subscribers.duration` | histogram | event_id | |
| `om.enricher.duration` | histogram (`s`) | `enricher.id`, `outcome=success\|error\|timeout` | response-enricher execution time across list and detail paths (cache misses only); recorded in `finally` alongside `enricher <id>` internal spans |
| `om.command.duration` | histogram (`s`) | `command.id`, `command.mode`, `outcome` | CommandBus awaited execution time (`execute`\|`redo`\|`undo`, `ok`\|`error`); recorded only after `resolveHandler` succeeds; excludes deferred ambient/atomic-replay post-commit hooks and includes awaited nested child commands |
| `om.cache.operations` | counter (`{operation}`) | `op`, `outcome`, `strategy` | caller-level `get`/`set`/`delete`/`delete_by_tags` counts; `hit`/`miss` on `get`, `ok`/`error` on writes/deletes; closed `strategy` (`memory\|redis\|sqlite\|jsonfile\|provider:<id>`) |
| `om.cache.duration` | histogram (`s`) | `op`, `strategy` | caller-level cache operation duration in seconds |
| `om.cache.fallback_active` | gauge (`1`) | `strategy` | `0` on configured backend, `1` when stock backend falls back to in-memory storage |

All metric labels are **low-cardinality only**. Tenant/organization/user IDs are emitted as **span attributes**, never as metric labels (metric explosion + cost).

### S7 — Coexistence with New Relic

The legacy `newrelic.js` agent and the new facade are not mutually exclusive:

- `TELEMETRY_BACKEND` unset → only the NR agent runs, if configured (today's behavior, unchanged).
- `TELEMETRY_BACKEND=otlp` pointed at any backend → the OTLP provider runs; the NR agent can be disabled via existing NR env (`NEW_RELIC_ENABLED=false`) or left running for host-level traces in parallel (best-effort; double-spanning is documented).
- **Modern New Relic ingests OTLP** (`otlp.nr-data.net`), so NR is reachable as a plain OTLP backend — a one-env-var switch, **no adapter and no proprietary SDK**. The pluggable provider model keeps a custom NR-API adapter possible via `registerProvider()` if a deployment ever needs the agent's proprietary feature set, but it is not required.

Long-term, retiring the legacy `newrelic.js` host agent in favor of the OTLP provider (which ships to NR via OTLP) is a follow-up spec, not part of this work.

**Deprecated (#12102 / #12171, 2026-12-10; removed in 0.12.0 via #14127, 2026-12-23):** the `NEW_RELIC_LICENSE_KEY` → `-r newrelic` preload (`applyLegacyNewRelicAgentPreload`), the bundled `newrelic` dependency, and the repository `newrelic.js` were deprecated in `0.11.0` (`earliest-removal=0.12.0`) and removed in `0.12.0`. `TELEMETRY_BACKEND=newrelic` (OTLP export via `@open-mercato/telemetry`) remains supported and unaffected. Operators who want to keep the APM host agent self-install `newrelic`, provide their own `newrelic.js`, and pass `-r newrelic` in `NODE_OPTIONS` (preserved unmodified by `buildServerProcessEnvironment`). See Migration & Backward Compatibility below and `UPGRADE_NOTES.md`.

### S8 — Error reporting and issue #60 integration

`reportError` ships in **Phase 1** as the vendor-neutral conduit — it needs no vendor SDK:

```ts
import { reportError } from '@open-mercato/telemetry'

// in a global handler / route wrapper
try { … } catch (err) { reportError(err, { module: 'orders', op: 'create' }); throw err }
```

`reportError`:
1. records the exception on the **active span** (`span.recordException(err)` + `setStatus('error')`),
2. emits a structured `logger.error` record (OTLP log),
3. increments the `om.errors` counter (labeled by `module` only).

It is wired into the platform's shared error seam (the API handler wrapper → `reportError` on 5xx; 4xx stays a `logger.warn`). The error payload is PII-scrubbed (stack-only, cause-folded; `redactPii` backstop — see Privacy).

The **policy** layer — which exceptions are loud vs. silent, sampling, rate-limiting noisy errors — is owned by **issue #60's spec** (Phase 3). This spec only provides the conduit; #60 plugs its policy in front of `reportError`.

---

## Privacy — PII hygiene

Telemetry can leak personal data through logs, error payloads, AI prompts/completions, and — most insidiously — **captured SQL parameter values**. The posture is **don't-emit** rather than scrub, with an active redaction backstop:

- **No PII in span attributes or logs.** Spans/logs carry `tenant_id`/`organization_id`/`user_id` (opaque UUIDs) only — never names, emails, message content, or record values. Callers pass no PII.
- **`pg` parameter-value capture disabled.** `@opentelemetry/instrumentation-pg` runs with `enhancedDatabaseReporting: false`, centralized in a single `PG_INSTRUMENTATION_OPTIONS` constant and locked by a regression test — bound SQL parameters can contain user data, so we capture statement *shape* without values. With DB tracing as a headline feature, this is the main server-side leak vector.
- **AI prompt/completion content (follow-up).** This PR ships no AI instrumentation (S6). When `ai-assistant` later enables AI SDK telemetry at the model-factory chokepoint, it MUST force `recordInputs: false` / `recordOutputs: false` so prompts/completions never reach spans.
- **Redaction backstop.** `redactPii()` scrubs the highest-signal leaked identifiers — **email addresses and auth tokens** (`Bearer`/`Basic`/`ApiKey` schemes, `Authorization`/`Cookie` header dumps) — from error-log message + stack and span exceptions. `redactAttributes()` masks secret-looking keys, including the exact key `token`, while preserving `token_count`. Redaction is repeated at the OTLP provider boundary for direct log records, span attributes, metric labels, and status/error text. Arbitrary non-`Error` thrown objects are never JSON-stringified; their properties may contain request bodies, credentials, or PII.
- **Data residency is a deployment choice.** Because the transport is plain OTLP, the backend (and its region) is an env change; this spec makes no hosting decision.

---

## Architecture

### Layering

```
┌─────────────────────────────────────────────────────┐
│  module code (apps/, packages/*/src/modules/*)      │
│  createLogger(...).warn(...) withSpan(...)          │
│  reportError(err) counter(...)                      │
│  counter(...)                                        │
└──────────────────────┬──────────────────────────────┘
       ┌───────────────┴────────────────┐
       │ shared logger: one local line  │
       │ optional context + remote sink │
       └───────────────┬────────────────┘
                       │ telemetry runtime exists only after explicit opt-in
                       │  ONE active TelemetryProvider (globalThis-held)
                       ▼
┌──────────┬──────────┬─────────────────────────────────┐
│ off: no runtime     │ console │ otlp → any OTLP backend │
│ bridge/extension    │         │ traces · metrics · logs │
└──────────┴──────────┴─────────────────────────────────┘
```

### Trace-context propagation across boundaries

```
Inbound HTTP request
  ├─ Next.js instrumentation → start span (proxy traceparent ignored on extract)
  │   ├─ AsyncLocalStorage carrier
  │   ├─ pg / undici auto-spans nest via OTEL active context
  │   ├─ enqueueJob(...) → job.metadata._trace injected automatically
  │   │     └─► Worker dispatch → continueTrace(metadata._trace) → child span
  │   │        (also covers persistent event subscribers + webhook delivery)
  │   ├─ events.emit('module.entity.action', payload)
  │   │     └─► envelope.traceparent set → subscribers resume trace
  │   ├─ webhook delivery → fetch with `traceparent` header
  │   └─ SSE event → emitted with `traceparent` for client correlation
  │
  └─ end span; forceFlush; export via active provider
```

### Coexistence with existing observability

The facade is **purely additive**. Today's `console.*` callsites remain valid; Phase 1 migrates only the noisiest. The New Relic agent continues to work; choosing a provider is orthogonal to whether NR is loaded.

---

## Data Models

No new database tables.

**Schema deltas (additive, non-breaking):**

- `QueuedJob.metadata` gains an optional `_trace` carrier (`{ traceparent?: string, tracestate?: string }`). `metadata` already exists on the type but was unused; both queue strategies now thread it through (the first-class metadata channel), so the carrier never touches the user payload. Existing jobs in flight without it continue to work (worker starts a fresh root span). Persistent events and queued webhook deliveries inherit this automatically since they ride the queue.

This is **wire-compatible**: worker handlers read `job.payload`, not `job.metadata`, so they are entirely unaffected; the carrier is invisible to them.

---

## API Contracts

### Public TypeScript surface (`@open-mercato/telemetry`)

| Export | Description |
|---|---|
| `logger` | always-on `Logger` instance; child loggers via `logger.child({ module: 'x' })` |
| `withSpan(name, fn, opts?)` | runs `fn` inside a span; auto-records exceptions and durations. `opts.root` starts a new trace (own sampling decision); `opts.links` attaches causal links as W3C carriers |
| `counter / histogram / gauge` | metric helpers (optional UCUM `unit`) |
| `reportError(err, ctx?)` | error funnel: span exception + error log + `om.errors` counter |
| `captureTraceContext()` / `continueTrace(carrier, name, fn)` | producer/consumer propagation across async boundaries |
| `initTelemetry()` | one-shot init from app/worker entrypoint |
| `registerProvider(provider)` | plug a custom backend before init |
| Types: `Logger`, `Span`, `SpanOptions`, `TelemetryProvider`, `TelemetrySignal`, `LogRecord`, `MetricPoint`, `TraceCarrier` | |

### Shared runtime bridge (`@open-mercato/shared/lib/telemetry/runtime`)

For packages that must not depend on `@open-mercato/telemetry` (see S2, "Emitting spans from packages that must not depend on this one").

| Export | Description |
|---|---|
| `withTelemetrySpan(name, fn, options?)` | runs `fn` inside a span via the active bridge; `fn` runs untraced when telemetry is off |
| `captureTelemetryTrace()` | active trace as a carrier for `links`, or `undefined` when nothing is active |
| `TelemetryRuntime.recordHistogram?` | optional metric bridge for packages that cannot depend on telemetry; absent while telemetry is off or when an older bootstrap is active |
| `recordTelemetryMetric(point)` | forwards through the optional active metric bridge and returns `false` while unavailable |
| `registerTelemetryMetricCollector(fn)` / `collectTelemetryMetrics()` | registers shared state owners for the telemetry package's enabled-only periodic sampler |
| Types: `TelemetrySpan`, `TelemetrySpanOptions`, `TelemetrySpanAttributes`, `TelemetryMetricLabels`, `TelemetrySpanKind`, `TelemetryTraceCarrier`, `TelemetryMetricPoint`, `TelemetryRuntime` | |

### HTTP API contracts

This package adds **no API routes**. It augments existing HTTP surfaces with span/metric emission only. An optional read-only "telemetry status" backend page (active provider + health) may be added later as a thin core module re-exporting from the package.

### Env contract

See **S4 — Activation and configuration**. All variables are documented in `packages/telemetry/README.md`.

### Migration & Backward Compatibility

Per the **Backward Compatibility Contract** in root `AGENTS.md`:

| Surface | Risk | Mitigation |
|---|---|---|
| Type definitions | none — package is new | — |
| Function signatures | none — package is new | — |
| `SpanOptions` (2026-08-11) | new **optional** `root?` / `links?` fields | ✓ ADDITIVE — omitting them preserves today's behavior exactly; a custom `TelemetryProvider` that ignores them degrades to "not a root", never breaks |
| `Span` / `TelemetrySpan` (2026-08-13) | new **optional** `updateName?(name)` method | ✓ ADDITIVE — declared optional so a third-party provider or an older bootstrap still satisfies the interface; callers invoke it as `span.updateName?.(…)` and degrade to the original span name |
| `TelemetryRuntime` (2026-08-11) | new **optional** `withSpan?` method on the shared bridge | ✓ ADDITIVE — declared optional so an older bootstrap still satisfies the interface; `withTelemetrySpan` falls back to running `fn` untraced |
| `TelemetryRuntime` (2026-08-30) | new **optional** `recordHistogram?` method on the shared bridge | ✓ ADDITIVE — declared optional so older bootstraps remain compatible; callers use optional chaining and telemetry-off deployments remain no-ops |
| `TelemetryRuntime` (2026-08-31) | new **optional** `recordMetric?` method plus additive metric/collector helpers | ✓ ADDITIVE — older bootstraps remain valid; callers no-op while the method is absent |
| `DataSyncAdapter.streamImport/streamExport` (2026-08-11) | **unchanged** — the engine now drives the returned iterator explicitly | adapters need no changes; closing follows the language's own `IteratorClose` rules, keeping generator `finally` semantics identical to `for await` (regression-tested) |
| Trace topology for telemetry-on consumers (2026-08-11) | sync work moves from inside the trigger's trace to per-batch traces linked back to it | intended fix, but visible in saved dashboards/views — noted in `UPGRADE_NOTES.md` |
| Import paths | new package — STABLE from day 1 | alias re-export from `@open-mercato/shared/lib/telemetry` if the boundary is later moved |
| Event IDs | none — no new events | — |
| Database schema | no schema changes | — |
| ACL feature IDs | none (optional `telemetry.view` if a status page lands) | declared in `acl.ts` with `setup.ts` default-role grant if added |
| Generated file contracts | none | — |
| Queue job metadata | adds optional `metadata._trace` | additive; handlers read `payload`, not `metadata` |
| Legacy New Relic host-agent preload, root `newrelic.js`, bundled `newrelic` dependency (2026-12-23, #14127) | removed in `0.12.0` after `0.11.0` deprecation bridge (#12171, `earliest-removal=0.12.0`); optional `warn` parameter on `buildServerProcessEnvironment` deprecated as a no-op (`earliest-removal=0.13.0`) | `TELEMETRY_BACKEND=newrelic` (OTLP via `@open-mercato/telemetry`) is unaffected; operators keeping the host agent self-install `newrelic`, maintain their own `newrelic.js`, and set `NODE_OPTIONS="-r newrelic"` (now preserved untouched by `buildServerProcessEnvironment`). Downstream callers passing a second `warn` callback to `buildServerProcessEnvironment` should drop it before `0.13.0`. Documented in `upgrade-notes/unreleased/2026-12-23-remove-legacy-newrelic-agent.md` |

The package is **strictly additive** to the platform. Disabling it returns the system to current behavior.

---

## Phasing

Phases are **development milestones**; the contribution lands upstream as **one coordinated set** (the cross-package wiring in queue/events/webhooks/cli only makes sense together).

### Phase 1 — Shared-logger integration + within-process tracing + error reporting

- Create `packages/telemetry` with spans/metrics/error facade and a sink/context
  extension for the existing shared logger.
- `noop`/`console` providers and the `otlp` provider (delegation model), OTEL deps optional + dynamic import.
- Within-process auto-instrumentation: Next.js, `pg` (param-value capture off), undici. (AI SDK spans are a follow-up owned by `ai-assistant` — see S6.)
- `reportError` wired into the shared API handler error seam; `om.errors` + `http.server.request.duration`.
- `initTelemetry()` from `apps/mercato/instrumentation.ts` (to be added) with `forceFlush` on shutdown.
- Log↔trace correlation (`trace_id`/`span_id` stamped onto stdout lines).
- PII-hygiene posture (S6 Privacy) + `redactPii` backstop.
- AGENTS.md update with module-author guidance (logger usage, span naming, metric-label cardinality rule).
- Migrate the noisiest `console.*` callsites in `packages/core` and workers; the rest opportunistically.

### Phase 2 — Cross-boundary propagation + worker telemetry + metrics

- Worker-process init via `runWorker` in `packages/queue` (the single bootstrap every standalone worker passes through; idempotent, so in-process workers re-use the web init); `globalThis` provider registry.
- W3C trace context across the queue on the `metadata._trace` channel — auto-inject at `enqueue` + auto-continue at the strategy dispatch (`local` and `async`), zero per-worker code. **This single change also covers persistent event subscribers and outbound webhook delivery**, since both ride the queue. Ephemeral (in-process) subscribers are already in-trace (synchronous within `emit()`). SSE-bridge `traceparent` is deferred (browser RUM out of scope).
- Queue/webhook/event RED metrics are derived by the backend from the spans emitted above. Primary-pool and Node.js runtime gauges are built in; queue depth and access-log backlog measurements remain separate follow-ups with their own ownership seams.
- Root-per-request propagator (ignore inbound HTTP trace context behind a proxy) — shipped in Phase 1's OTLP provider.

### Phase 3 — Exception-pipeline policy + optional status page

- Depends on issue #60's spec landing.
- Centralized exception handler routes through `reportError()` with policy (silent vs. loud, sampling, rate-limiting).
- Optional read-only "telemetry status" backend page.

---

## Testing

All tests run in the existing jest suites (`yarn workspace … test`) — no network, no database, no extra runner — so a downstream consumer (incl. upstream) inherits zero new CI burden.

**`packages/telemetry` (54 tests):**
- Units — env parsing/defaults; PII email redaction; error serialization (stack-only, cause-folded, no leaked props, redacted email); `runSpan` sync/async/throw lifecycle; provider registry incl. the **global-singleton dual-copy guard** (the worker-bundle invariant).
- **Unified logger gating** (`logger-level.test.ts`) — records below `OM_LOG_LEVEL` must reach neither local output nor `provider.emitLog`; an enabled record produces one local line and one remote record.
- **Explicit-off boundary** (`env-load-order.test.ts`) — an unset/noop backend cannot start a registered provider or install the shared logger/runtime hooks; a later dotenv-loaded explicit backend can initialize.
- **Next.js wiring helpers** (`nextjs.test.ts`) — `telemetryServerExternalPackages` covers the full `@opentelemetry/*` set (guards against the partial-copy "silently emits nothing" footgun); `recordHttpDuration` emits the semconv `http.server.request.duration` histogram (unit `s`, `error.type` only on ≥500); `registerTelemetryForNextjs` no-ops when telemetry is off and **skips initialization on the edge runtime** (NodeSDK is Node-only).
- Facade — no-op-when-off; span/metric/log/error routing; `captureTraceContext`/`continueTrace`.
- **Real-provider integration** (in-memory OTEL exporters) — span shape + delegation nesting; queue trace continuity; global extraction rejects standard and backup headers by default and accepts them only with explicit trust; log↔trace correlation; metrics; and provider-boundary redaction for log bodies, errors, and span attributes.
- **PII config regression** — locks `enhancedDatabaseReporting === false` so SQL parameter values can never be captured.
- **pg auto-instrumentation (spawned-subprocess)** — proves an OTLP-backed provider actually instruments `pg` so a query emits a `pg.query` span. Runs in a real child process (jest's module system does not exercise require-in-the-middle faithfully); no DB (a dead-port connection still drives the query path). This is the capability the CLI worker/scheduler bootstrap ordering (below) depends on.

**`packages/queue` (tracing tests):**
- Helper units — `attachTraceMetadata` embeds the carrier on `metadata` (preserving existing metadata), `runJobInTrace` continues from it / runs cleanly with none.
- **End-to-end through the real `local` strategy** — `enqueue` persists `metadata._trace` (and leaves the payload untouched), `process` continues the producer trace under a `queue.<name>` span. (The `async`/BullMQ strategy shares the same helpers and dispatch shape.)
- **Concurrent `async`-strategy telemetry wiring** (`async.telemetry.test.ts`) — with an OTLP backend and mocked `bullmq`/`bullmq-otel`, firing `enqueue` and `process` **concurrently** must wire the **same** `bullmq-otel` instance into both the `Queue` and the `Worker` (and omit the `metadata._trace` carrier, since `bullmq-otel` owns propagation). Guards the memoized-promise resolution: fails against the earlier boolean-before-`await` flag, which left the worker untraced while the queue was traced.

**`apps/mercato` (dispatcher wiring, 3 tests):**
- A thrown 5xx → `reportError` called with route/method/status + the `http.server.request.duration` metric (status 500, `error.type`), then re-thrown.
- A successful 2xx and a returned 4xx → **no** `reportError`, metric carries the response status and no `error.type`.

**`packages/create-app`:** the template unit suite (61 tests) includes a **byte-identity sync test** asserting the scaffold dispatcher `route.ts` matches `apps/mercato`'s (the telemetry additions must stay in lockstep). The full `yarn test:create-app` (Verdaccio + Docker: publish → scaffold → `yarn install` → boot) is **out of CI** (infra-heavy) but was run manually — it caught the `0.6.3`→`0.6.5` version-lockstep blocker and confirmed a fresh scaffold installs telemetry (SDK + instrumentation-pg + bullmq-otel) and emits to a live OTLP backend.

**Deliberately out of CI** (documented manual smoke): the real OTLP wire format and real `pg` param-stripping — both are OpenTelemetry's own code (tested upstream) — a `next build && next start` run against a collector, and the Verdaccio/Docker `test:create-app` end-to-end above. Browser/RUM is out of scope.

---

## Risks & Impact Review

| # | Risk | Severity | Affected area | Mitigation | Residual |
|---|---|---|---|---|---|
| R1 | OTEL SDK is heavy when enabled (~3-5 MB installed, init cost ~50-200 ms) | Medium | Install size + cold start when opt-in | Optional dependencies may still install; host code prevents disabled-path runtime imports, provider uses dynamic `import()`, and OTEL stays externalized | Low runtime cost while off; install size remains package-manager dependent |
| R2 | Performance overhead of always-on tracing under high RPS | Medium | API latency | Default sampling 100% dev / 10% prod via `TELEMETRY_SAMPLING_RATIO`; counters/histograms O(1); AsyncLocalStorage carrier is cheap | Low |
| R3 | Double instrumentation when NR agent + OTLP both enabled | Low | Span explosion in vendor UI | Document recommended config; provider selector is exclusive; NR reachable as OTLP backend | Low |
| R4 | Tenant/org data leaking into low-cardinality metric labels (cost explosion) | High | Metrics ingest cost | MUST rule: tenant/org/user IDs only as **span attributes**, never metric labels; lint rule planned (out of scope) | Low if rule followed |
| R5 | `console.*` migration drift — Phase 1 leaves many sites un-migrated | Low | Inconsistent log shape during transition | Boy Scout Rule; both forms valid; log levels filterable independently | Low |
| R6 | Trace-context fields polluting persistent event-store records | Low | DB rows slightly larger | Fields are short (~55 bytes for `traceparent`); only set when telemetry is active; opt-out per-publisher possible | Negligible |
| R7 | AsyncLocalStorage doesn't survive some edge cases (top-level `setTimeout` in worker pools) | Low | Lost trace context on rare boundaries | Document; provide `continueTrace(ctx, fn)` escape hatch | Low |
| R8 | Pinning the OTEL SDK version too tightly causes peer-dep churn | Medium | Upgrade friction | Pin only the exporters & instrumentation-pg/undici; let `@opentelemetry/api` float on caret; document upgrade procedure | Low |
| R9 | New Relic retirement timeline unclear; users may run both indefinitely | Low | Doc/operational complexity | NR reachable as OTLP backend; legacy-agent deprecation is a follow-up spec | Low |
| R10 | Silent provider failures (OTLP endpoint unreachable) hide telemetry | Low | Observability gap | Initialization/fallback uses the shared logger; document a health surface | Low |
| R11 | **Provider designed as a finished-span sink would orphan auto-instrumentation** | High (avoided) | Trace correctness | Delegation model (`runInSpan`/`activeSpan`) is mandated by S2 — the provider owns span creation so OTEL auto-spans nest | None (designed out) |
| R12 | **PII leak** via logs, error payloads, or captured SQL parameter values | High | Compliance | Privacy section: don't-emit posture, `pg` param capture off (regression-tested), `redactPii` backstop. (AI prompt/completion capture is N/A here — no AI instrumentation in this PR; the follow-up MUST force `recordInputs/Outputs` off) | Low |
| R13 | **Serverless flush loss** — process suspends before OTLP export | Medium | Lost telemetry | `forceFlush()` on shutdown / via Next.js `after()` in handlers | Low |
| R14 | **Worker-bundle duplicate module copies** set the provider on one copy, handlers read another | Medium (avoided) | Worker telemetry silently noop | `globalThis` provider registry (S3) so all copies share one instance; cache-bust guard for stale worker bundles | Low |
| R15 | **Instrumentation load order** — SDK started after `pg`/`undici` already loaded → worker/scheduler job bodies emit no DB/HTTP spans (only the bullmq-otel envelope) | Medium (fixed) | Worker/scheduler trace completeness | `bin.ts` runs `initTelemetry()` before importing the app graph, for all bootstrap-requiring commands (S4); spawned-subprocess test locks pg-span production; verified end-to-end on a live OTLP backend | Low |
| R16 | **Disabled telemetry package still evaluates** through static app/CLI/queue imports | Medium (fixed) | Default memory/startup and unexpected hooks | Shared runtime bridge + explicit-backend guard before every dynamic telemetry import; config split into runtime-free `nextjs-config` | Low |
| R17 | **Forged backup trace header** lets an external caller choose parent trace context | High (fixed) | Trace integrity, sampling, and observability attribution | Ignore both standard and backup global headers unless `TELEMETRY_TRUST_INBOUND_TRACE=true`; dedicated queue carrier remains independent | Low when trust is enabled only behind authenticated infrastructure |
| R18 | Driving the adapter iterator by hand (to root each batch) diverges from `for await`'s `IteratorClose` rules — either **skipping `iterator.return()`** on an early exit (adapter `finally` never runs: leaked connections, temp files, held locks) or **swallowing its failure** where the language would surface it (a cancelling adapter's failed teardown silently downgraded to a log line) | High (mitigated) | Every `data_sync` adapter, on all four exit paths | `forEachBatch` reproduces `IteratorClose` exactly: no `return()` when exhausted or when `next()` threw, `return()` with its failure surfaced on early stop, `return()` with its failure swallowed only when the handler already threw. Both divergences were present in an earlier draft and caught in review. Pinned by `batch-stream.test.ts` and `sync-engine-stream-cleanup.test.ts` (cancellation, commit throw, ownership conflict) | Low — each path is asserted against verified language semantics, not assumed; the pre-existing 107-test `data_sync` suite passes unchanged |
| R19 | A **long-lived job's spans escape into per-batch traces**, so dashboards/saved views built on the old topology (everything under the trigger's trace) stop matching | Low (accepted) | Consumers who already run telemetry | This is the intended fix — bounded, renderable traces with independent sampling — and links preserve navigation back to the trigger. Documented in `UPGRADE_NOTES.md` | Low — observability-only; no application behaviour changes |

---

## Final Compliance Report

- **New package** under `packages/` per root `AGENTS.md` ("Where to Put Code"). Naming `@open-mercato/telemetry` follows the convention. A package — not an app module — is required so `packages/{core,queue,events,webhooks,cli}` can import the facade for propagation/instrumentation.
- **No cross-module ORM relationships**: package adds no entities; queue/event additions are payload-only and additive.
- **Env-driven config**, no hardcoded vendor endpoints; backend is a pure OTLP env swap.
- **No raw `fetch`** in module code: the package's outbound instrumentation wraps undici at the global level only.
- **Backward Compatibility Contract**: all surfaces reviewed in API Contracts → Migration & Backward Compatibility. No surface broken; queue/event payload extensions are additive, as are the later `SpanOptions.root`/`links` fields and the optional `TelemetryRuntime.withSpan` / `recordHistogram` bridge methods.
- **Touched outside this package** (reviewer awareness): `packages/shared/src/lib/telemetry/runtime.ts` (bridge gains optional `withSpan` and `recordHistogram` methods plus `withTelemetrySpan`/`captureTelemetryTrace` helpers), `packages/shared/src/lib/crud/enricher-runner.ts` (low-cardinality duration histogram), and `packages/core/src/modules/data_sync/lib/{sync-engine,batch-stream}.ts` (per-batch root spans; adapter contract unchanged).
- **PII hygiene**: don't-emit posture, `pg` param capture disabled + regression-tested, non-Error objects never serialized, exact-token-key masking, and provider-boundary redaction. (No AI instrumentation in this PR; the AI follow-up MUST force prompt/completion recording off.)
- **AGENTS.md guidance**: Phase 1 ships `packages/telemetry/AGENTS.md` describing logger usage, span naming conventions, and the metric-label cardinality rule (R4).
- **Module decoupling**: package never imports from `packages/core/src/modules/*`. Modules opt in by importing the facade.
- **Generated files**: package adds nothing under `apps/mercato/.mercato/generated/`.

Touched areas (cross-package wiring, for reviewer awareness):
- `packages/telemetry` — new package (facade, providers, env, init) integrated with the canonical shared logger. Backend log export uses the shared `OM_LOG_LEVEL` gate. Version is pinned to the monorepo lockstep (`0.6.6`).
- `packages/queue` — imports only the shared runtime bridge on the default path. `metadata._trace` auto-injection/continuation remains the secure default; `runWorker` dynamically imports telemetry only for an explicit backend. Optional `bullmq-otel` delegation additionally requires trusted global propagation.
- `apps/mercato/src/instrumentation.ts` — calls `registerTelemetryForNextjs()` (from the `@open-mercato/telemetry/nextjs` subpath) in the web process; the package owns init + graceful degrade + shutdown flush, so there is no app-side `instrumentation.node.ts`.
- `apps/mercato/src/app/api/[...slug]/route.ts` — calls the optional shared runtime bridge for 5xx reporting and HTTP duration, so the dispatcher does not load telemetry while off.
- `apps/mercato/next.config.ts` — imports the OTEL externals list from the config-only `@open-mercato/telemetry/nextjs-config` entrypoint.
- `packages/cli` — new bootstrap-free command **`mercato telemetry init`** (`src/lib/telemetry-init.ts`, dispatched from `mercato.ts`, listed in `bin.ts` `BOOTSTRAP_FREE_COMMANDS`) that wires telemetry into an app scaffolded before it existed: idempotent, `--dry-run`, patches `package.json` / `.env(.example)` / `instrumentation.ts` / `next.config.ts` (ts-morph detection + formatting-preserving splice) / the API dispatcher (anchored insertion, **auto-patch when the scaffold shape is recognized, else print the snippet + flag manual**).
- `packages/create-app/template/**` — the scaffold template is kept at **parity with `apps/mercato`**: instrumentation checks the shared explicit-backend guard before dynamically importing the runtime helper, the byte-identical dispatcher calls the optional shared bridge, and Next config uses the runtime-free `nextjs-config` entrypoint. The worker/scheduler load-order fix ships transitively via `@open-mercato/cli`.

---

## Related

- **#60** — `feat: add global telemetry handler for exception handling`. Phase 1 ships the conduit (`reportError`); #60 owns the policy (Phase 3). Specs should be co-reviewed.

---

## Changelog

- **2026-12-23 (#14127, legacy New Relic agent removal)** — Removed the deprecated `NEW_RELIC_LICENSE_KEY` → `-r newrelic` preload (`applyLegacyNewRelicAgentPreload` and related exports in `packages/cli/src/lib/server-process-environment.ts`), root `newrelic.js` and its test, the bundled `newrelic` dependency (and orphaned `@newrelic/*` / `@datadog/pprof` `dependenciesMeta` entries) from root, `apps/mercato`, and `packages/create-app/template`, Docker/Compose legacy references, and `.env.example` legacy blocks. `buildServerProcessEnvironment` now preserves operator-configured `NODE_OPTIONS` verbatim so self-installed `newrelic` preloads work without the legacy bridge, and keeps its optional `warn` parameter as a `@deprecated` no-op (`earliest-removal=0.13.0`) for downstream TypeScript compatibility; `TELEMETRY_BACKEND=newrelic` OTLP export is unchanged.
- **2026-12-11 (#12334, UMES enricher observability and timer cleanup)** — Updated `packages/shared/src/lib/crud/enricher-runner.ts` to wrap cache-miss enricher executions in internal `enricher <id>` spans (`enricher.id`, `enricher.target_entity`), time with `performance.now()`, clear timeout timers in `finally`, record `om.enricher.duration` in `finally` with additive `outcome=success|error|timeout` across list and detail paths, call `logSlowEnricher` on the detail path as well as the list path, and report non-critical failures/timeouts once via `reportTelemetryError` (`umes.enricher_failed` / `umes.enricher_timeout`) while keeping critical rethrows free of double-reporting.
- **2026-12-10 (#12102, legacy New Relic agent deprecation)** — Deprecated the `NEW_RELIC_LICENSE_KEY` agent preload, the bundled `newrelic` dependency and `newrelic.js` (`earliest-removal=0.12.0`); the bridge stays functional through 0.11.x with a one-time CLI warning. See S7 and `UPGRADE_NOTES.md`.
- **2026-12-10 (#12174, queue execution metrics)** — Added `@open-mercato/queue-provider-kit/metrics` (`recordJobExecution`) and instrumented all three queue dispatch sites (local, BullMQ both `bullmq-otel` and `runJobInTrace` branches, and external `driver-runtime`) to emit `om.queue.wait_time` (`s`, `queue.name`), `om.queue.job.duration` (`s`, `queue.name`, `outcome=ok|failed`), and `om.queue.job.retries` (`{job}`, `queue.name`, when `attemptNumber > 1`). Added optional `availableAt` to `QueueDriverEnvelope` for delayed external jobs (omitted for zero delay or when it would exceed the provider’s payload limit; consumers fall back to `createdAt` if the optional timestamp is missing or invalid). Drivers can specify an optional `delayGranularityMs` capability to account for native delay rounding. Extended `SECONDS_HISTOGRAM_BUCKETS` with `30`, `60`, and `300` s boundaries.

- **2026-12-11 (#12333, secondary pools and read replicas)** — Generalized `instrumentPrimaryPool` to `instrumentDatabasePool(pool, name)` (with `instrumentPrimaryPool` kept as a thin wrapper and `pool=primary` unchanged) and wired `om.db.pool.{connections,pending_requests,max,wait_time}` to read replicas (`replica:<i>`, `replica:<module>:<i>`), `search.pgvector`, `events.publisher`, and owned `enterprise.kms` pools. Wrappers install before `configureDatabasePool` / `configureDatabaseTransport`, ended pools are pruned from reporting, and `pool.connect` is left unwrapped when telemetry is off.

- **2026-11-18 (#9805, credential URLs)** — Remove embedded authority credentials and redact every URL query value and token-shaped path segment of 32+ characters (preserving UUIDs), including URL-bearing span names, Next.js mirrored `next.span_name` attributes, and raw Next.js/OpenTelemetry spans. Wrap default and injected server processors and the browser batch processor before export; preserve processor lifecycle and source spans. Regression coverage includes raw API exports, browser processor wiring, absolute/scheme-relative authority credentials, encoded paths, reset tokens, OAuth codes, and search values. No startup, configuration, dependency, or provider-interface changes.

- **2026-08-31 (access-log overload metrics)** — Added independently bounded
  CRUD-dispatch and service-write backlog tracking, sampled pending-depth and
  oldest-age gauges, and an immediate capacity-drop counter. Labels are limited
  to two fixed stages and one fixed reason; collectors register only while work
  is pending and emit zero before cleanup.

- **2026-10-31 (review follow-up: pool metric catalog)** — Removed the obsolete planned `om.db.pool.in_use` / `om.db.pool.idle` row; the implemented ORM hook reports both states through `om.db.pool.connections`.

- **2026-10-08 (runtime saturation metrics, review follow-up)** — Renamed the
  sampled primary-pool metrics from `db.client.connection.*` to
  `om.db.pool.{connections,pending_requests,max,wait_time}`: under OTLP,
  `@opentelemetry/instrumentation-pg` already emits `db.client.connection.count`
  and `db.client.connection.pending_requests` as UpDownCounters with semconv
  label keys, so the shared names exported conflicting types and doubled sums.
  The OTLP provider now gives every second-unit histogram explicit
  second-scaled bucket boundaries instead of the SDK's millisecond defaults,
  which fixes percentiles for `om.db.pool.wait_time`,
  `http.server.request.duration` and `om.enricher.duration`. Documented the
  20 ms floor in the event-loop delay percentiles.
- **2026-08-31 (runtime saturation metrics)** — Added an optional shared metric
  bridge and collector registry, an enabled-only 10-second Node.js event-loop
  and memory sampler, primary PostgreSQL pool state gauges, and promise/callback
  acquisition-wait timing. All labels are fixed or bounded, disabled telemetry
  starts no sampler, and HMR/shutdown disposal is regression-tested.
- **2026-08-30 (response-enricher performance telemetry)** — Added the optional `TelemetryRuntime.recordHistogram` bridge so shared infrastructure can emit low-cardinality metrics without taking a dependency on `@open-mercato/telemetry`. The response-enricher runner uses it for `om.enricher.duration` (seconds, labeled only by `enricher.id`); telemetry-off and older-runtime paths remain no-ops.
- **2026-08-03 (review follow-up: provider reachability and adoption hardening)** — Restored the exported custom-provider extension point without weakening default-unloaded behavior: an explicitly imported bootstrap can register a provider whose name matches `TELEMETRY_BACKEND` and call `initTelemetry()`, while unregistered/unknown names remain a hard no-op in standard hosts. The telemetry env parser now reuses the shared built-in-backend guard as its source of truth, and provider resolution degrades safely instead of throwing on future registry drift. Documented that `TELEMETRY_TRUST_INBOUND_TRACE=false` also disables richer `bullmq-otel` spans in favor of the dedicated queue carrier. Fixed the `mercato telemetry init` legacy `/nextjs` import migration to splice the array before changing import text, with regression coverage.
- **2026-07-24 (unified logger, secure/default-unloaded carryover hardening)** — Rebased the implementation on the canonical shared logger introduced by #4003. Removed telemetry's duplicate Pino/logger facade and `TELEMETRY_LOG_*` controls; a process-wide shared-logger extension now adds trace context and one remote sink under the existing `OM_LOG_*` gate. Added a `globalThis` shared telemetry runtime bridge so API, queue, worker, and CLI code do not statically import telemetry; Next/app/CLI/worker hosts dynamically import only after an explicit supported `TELEMETRY_BACKEND`, and `nextjs-config` isolates build-time externals from runtime code. Explicit off is absolute and cannot be overridden by a custom `noop` provider. Security hardening: arbitrary thrown objects are no longer JSON-stringified, exact `token` keys are masked without clobbering `token_count`, provider-boundary redaction covers logs/spans/metrics, and both standard + backup inbound trace headers require `TELEMETRY_TRUST_INBOUND_TRACE=true`. The async BullMQ integration uses the dedicated carrier unless trusted global propagation is explicitly enabled. App/template/codemod/docs/tests were updated in lockstep; telemetry version aligned to `0.6.6`.
- **2026-04-29** — Initial draft (spec-only). No code yet.
- **2026-06-30** — Synced the spec with a validated reference implementation (Phase 1 + 2 built and run end-to-end against live OTLP backends), keeping the package + generic-OTLP design. Key changes: (1) **provider model corrected from an `emitSpan(SpanData)` sink to a delegation model** (`runInSpan`/`activeSpan`) — required so OTEL auto-instrumentation (pg/http/undici) nests in one trace (S2, R11). (2) **`Exporter` → `TelemetryProvider`** with `supports` capability flags, `inject`/`runInRemoteSpan`, and `activeTraceContext` (S2, API). (3) **Error reporting (`reportError`) moved into Phase 1** as the vendor-neutral conduit; #60 keeps the policy (S8, Phasing). (4) New **Privacy / PII-hygiene** section: `pg` param-value capture off, `redactPii` backstop, opaque-UUID-only attributes (S6, R12). (5) **AI SDK instrumentation deliberately excluded** from this PR — Open Mercato ships `ai@^6` but no call site enables `experimental_telemetry`, so enabling `ai.*` spans is per-call-site/chokepoint opt-in that concentrates prompt/completion PII review and is owned by `ai-assistant` (model-factory chokepoint). Moved to out-of-scope/follow-up (TLDR, S6, Privacy, API). The reference implementation's per-callsite `aiSdkTelemetry()` does not lift upstream. (6) **Queue carrier corrected from `meta.traceparent` to a payload `_trace`** (the async queue drops `metadata`), with auto-inject/auto-wrap as the zero-callsite goal (S5, Data Models). (7) **`globalThis` provider registry** for worker-bundle module copies (S3, R14); worker init via `packages/cli` bootstrap (S4). (8) **`http.server.request.duration` semconv metric** preferred over custom `om.http.*`; `om.errors` kept (S6). (9) NR reframed as a **plain OTLP backend** (modern NR ingests OTLP) — no proprietary adapter required (S7, D from reference). (10) Added risks R11–R14 (delegation necessity, PII, serverless flush, worker-bundle duplication) and the root-per-request inbound-propagator note (S5). Phases remain development milestones; contribution lands as one set.
- **2026-06-30 (Phase 1 implemented)** — `packages/telemetry` created (facade, `noop`/`console`/`otlp` providers, `globalThis` registry, env, init; OTEL deps optional + dynamic-imported). App wiring: `apps/mercato/src/instrumentation.ts` (+ `instrumentation.node.ts`) init; `reportError` + `http.server.request.duration` in the catch-all dispatcher (`app/api/[...slug]/route.ts`, route label from the manifest `route.path`); `@opentelemetry/*` in `serverExternalPackages`; `.env.example` block. 42 package tests + app/queue typecheck green.
- **2026-06-30 (Phase 2 implemented)** — Cross-boundary propagation centralized in `packages/queue` (supersedes the payload-`_trace` plan in item 6 above): the W3C carrier rides `QueuedJob.metadata._trace` (the first-class metadata channel — both `local` and `async` strategies thread it through), auto-injected at `enqueue` (`attachTraceMetadata`) and auto-continued at strategy dispatch (`runJobInTrace` → `queue.<name>` consumer span), zero per-worker code. **This single change also covers persistent event subscribers and queued webhook delivery** (both ride the queue); ephemeral in-process subscribers are already in-trace; SSE-bridge `traceparent` deferred (browser RUM out of scope). Worker-process init via `initTelemetry()` in `runWorker` (the single standalone-worker bootstrap; idempotent). Queue/event/webhook RED metrics are span-derived. `packages/queue` gains a `@open-mercato/telemetry` dependency. 55 queue tests + events/webhooks/cli/app typecheck green.
- **2026-06-30 (root-trace fix reworked → backup-header propagator)** — Replaced the blunt root-per-request global propagator (no-op `extract`, which crippled *all* global extraction) with a **backup-header propagator** (`x-original-traceparent`): inject mirrors the W3C context into a backup header the LB won't rewrite; extract **continues from the backup when present** (service-to-service survives the GCP LB rewrite) and **roots on a bare `traceparent`** (LB / untrusted caller), with `TELEMETRY_TRUST_INBOUND_TRACE=true` flipping the bare branch. Keeps the global `extract` **functional** (the prior fix's escalating breakage — anything relying on global extract, e.g. `bullmq-otel`, was broken). Sampling stays root-anchored (no Option-A regression); multi-service hops now continue correctly. Validated in-memory (`otlp-integration.test.ts`): inject-writes-backup, extract-continues-from-backup-despite-rewrite, bare-traceparent-roots. Unblocks adding `bullmq-otel` as an optional prod follow-up for richer queue-internal spans (disable the hand-rolled async `runJobInTrace` if/when added, to avoid double-spanning). 46 telemetry tests green.
- **2026-06-30 (bullmq-otel on the async strategy)** — Implemented the per-strategy split (S5): the `async`/BullMQ strategy now delegates tracing to **`bullmq-otel`** (passed as the `telemetry` option to the BullMQ `Queue` + `Worker`) when an OTLP backend is active — richer BullMQ-internal spans (`add`/`process`/wait/attempts). Gated by a new public `isOtelSdkBackend()` from `@open-mercato/telemetry`; resolved once per `createAsyncQueue` via a dynamic `import('bullmq-otel')` with graceful fallback to the `metadata._trace` carrier (telemetry off / non-OTEL backend / not installed). Our hand-rolled `attachTraceMetadata`/`runJobInTrace` are **skipped on the async path** when `bullmq-otel` is active (no double-spanning); the **`local` strategy is unchanged** (it isn't BullMQ — bullmq-otel can't instrument it, so it keeps the carrier). `bullmq-otel ^1.3.0` added as an optional peer dep of `packages/queue` (+ a direct dep of `apps/mercato`); its global-propagator `inject`/`extract` (confirmed in source) ride the backup-header propagator, so cross-boundary continuity holds. Async span emission isn't CI-testable (needs Redis) — documented manual smoke; the enable/skip gate (`isOtelSdkBackend`) is unit-tested. 47 telemetry + 56 queue + 112 app tests green.
- **2026-07-01 (worker DB spans — instrumentation load-order fix)** — Found via live SigNoz verification that standalone worker jobs emitted only the bullmq-otel `add`/`process`/`complete` envelope with **no `pg` spans inside** — the job body was a black box. Root cause: `initTelemetry()` ran only inside `runWorker`, *after* CLI bootstrap had already loaded `@mikro-orm/postgresql` → `pg`; OTEL's `pg` instrumentation only records spans for a driver loaded after the SDK starts (the prototype-`__wrapped` check is a false proxy — it is true in both orders, but spans are only produced when init precedes the driver load). Fix: `packages/cli/src/bin.ts` now calls `initTelemetry()` **before** dynamically importing the mercato entry, for every bootstrap-requiring command (worker/scheduler/…). Verified end-to-end against live OTLP: unfixed worker → `process <queue>` with 0 `pg` children; fixed worker → the full `findPendingVerification` query tree (`pg.query:SELECT domain_mappings …`) nested under `process <queue>`. Added a spawned-subprocess test (`pg-instrumentation.test.ts`) locking that an OTLP-backed provider produces a `pg.query` span. `@open-mercato/telemetry` added as a `packages/cli` dependency; `runWorker`'s in-process init kept as an idempotent fallback. 48 telemetry + 987 cli tests green; full `build:packages` + cli typecheck green. (Separately noted, not fixed here: standalone workers inherit the prod `0.1` sampling default, so root worker traces are sampled — set `TELEMETRY_SAMPLING_RATIO=1.0` for exhaustive local capture.)
- **2026-07-01 (create-app template parity + version lockstep)** — The Phase 1 app wiring landed in `apps/mercato` but left the create-app scaffold untouched, so a freshly created app got **zero web-tier telemetry** (setting `TELEMETRY_BACKEND` produced silence) — an incomplete change per `packages/create-app/AGENTS.md`, which requires app-shell changes to be synced to the template. Ported the six app-side wiring points into `packages/create-app/template/` (`package.json.template` adds `@open-mercato/telemetry` + optional `bullmq-otel`; the `@opentelemetry/*` SDK arrives transitively as `@open-mercato/telemetry`'s optionalDependencies, matching `apps/mercato`; `instrumentation.ts` Node-runtime-guarded init; new `instrumentation.node.ts` with `initTelemetry()` + SIGTERM/SIGINT flush; the dispatcher `route.ts` kept **byte-identical** to `apps/mercato`, which the create-app byte-identity sync test enforces; `next.config.ts` externalizes all `@opentelemetry/*`; `.env.example` documents the `TELEMETRY_*`/`OTEL_EXPORTER_OTLP_*` vars). The worker/scheduler load-order fix reaches scaffolds transitively via `@open-mercato/cli`. Added telemetry entries to the Template Sync Checklist in `packages/create-app/AGENTS.md` so this never drifts again. **Release-blocker caught by `yarn test:create-app`:** `packages/telemetry` shipped at `0.6.3` while every other public package is at `0.6.5`; scaffolds pin all `@open-mercato` deps to `{{PACKAGE_VERSION}}` (0.6.5) and `scripts/check-version-alignment.sh` enforces lockstep, so a fresh `yarn install` failed with "No candidates found" → bumped telemetry to `0.6.5`. Validated end-to-end: a fresh Verdaccio-installed scaffold booted against live SigNoz (service `om-createapp-smoke`) and emitted **web spans + `pg` auto-instrumentation + standalone-worker spans with `pg` children nested inside the job + init logs from 5 processes** (web + 3 workers + scheduler). `build:packages` 22/22, telemetry 48/48, create-app 61/61 (incl. the byte-identity dispatcher sync test) green.
- **2026-07-02 (fixes: CLI `.env` load order + worker shutdown flush + `ApiKey` scheme)** — Three defects found while hardening the implementation. (1) **CLI-launched processes ignored `TELEMETRY_*` set only in `.env`**: `bin.ts`'s static telemetry import evaluated `facade/logger.ts`, whose module-scope `readTelemetryEnv()` stamped the env cache before any `.env` load; `initTelemetry()` consumed the stale snapshot (backend → `noop`, `initialized=true`), and `run()`'s later `ensureEnvLoaded()` came too late — so `yarn mercato queue worker` with `TELEMETRY_BACKEND` only in `.env` (exactly the path `.env.example` + `mercato telemetry init` point users at) silently emitted nothing; it worked only via real process env or dev-server-spawned children (which is why earlier live-backend validation didn't surface it). Fixed at all three layers: the logger now resolves env **lazily per write** (pino instance keyed on the memoized env object, rebuilt after a cache reset — no import-time stamp), `initTelemetry()` calls `resetTelemetryEnvCache()` so init always reads the fully-loaded environment, and `bin.ts` pre-loads the app's `.env` via a new bootstrap-free `packages/cli/src/lib/load-env.ts` (resolver + dotenv only — no `pg`, preserving the R15 instrumentation load-order guarantee) before `initTelemetry()`. Verified end-to-end: a fixture app with the backend **only in `.env`** now prints `telemetry initialized {backend: console}` from the worker entry. (2) **Worker graceful shutdown never flushed telemetry**: `runner.ts`'s SIGTERM/SIGINT handler closed queues then `process.exit()` — and a worker never returns from `run()`, so `bin.ts`'s post-run `shutdownTelemetry()` was unreachable; the BatchSpanProcessor's ~5s buffered tail was dropped on every restart/redeploy. The handler now `await shutdownTelemetry()` (try/catch — a flush failure can't fail the shutdown) after queue close, before exit. (3) Added **`ApiKey`** to the auth-scheme text-redaction pattern alongside `Bearer`/`Basic`. Also hardened `writeRecord` to call the optional `provider.activeTraceContext?.()` guardedly (a custom provider omitting it crashed every log write). Tests: new `env-load-order.test.ts` (backend + log-level set after facade import must win), `worker-shutdown-telemetry.test.ts` (SIGTERM → flush before `process.exit`), `load-env.test.ts` (app-dir loading, no-override, no-op), `ApiKey` case in `redact.test.ts`. telemetry 63, queue 59, cli 1002 — all green; typecheck + builds green.
- **2026-07-02 (secret redaction in reported context)** — Closed a redaction gap: the backstop only scrubbed emails from error text, leaving secrets in reported **context/attributes** (e.g. an `Authorization` header) and inline auth tokens in messages unmasked. Extended `redactPii` to also mask `Bearer`/`Basic` tokens and `Authorization`/`Cookie` header dumps in free text, and added `redactAttributes()` — masks values under a secret-looking KEY (`authorization`, `set-cookie`, `client_secret`, `x-api-key`, `access_token`, …; specific enough that `token_count` survives) and runs `redactPii` over other string values. Applied at the single `writeRecord` chokepoint so it covers `reportError` context **and** every `logger.*` attribute bag, mirroring how `serializeError` already runs error text through `redactPii`. (A schema-validation approach — e.g. Zod — was considered and rejected: validators check whole values, while redaction needs substring scan/replace over free text; keeping regex also keeps the always-loaded facade near-zero-dep.) Tests: `redact.test.ts` (auth-token + header text, secret-keyed attributes, `token_count` preserved) + a `reportError`-context end-to-end assertion in `telemetry.test.ts`. telemetry 54→61, typecheck (telemetry/queue/app) + build green.
- **2026-07-01 (adoption-surface reduction: `@open-mercato/telemetry/nextjs` helpers)** — Shrank the app-side wiring so existing apps (and the template) consume helpers instead of copying boilerplate that can drift. New `packages/telemetry/src/nextjs.ts` subpath entry (resolved via the package's `./*` export; import-safe from `next.config.ts` — statically imports neither `@opentelemetry/*` nor the pino logger, dynamic-importing `./init` inside the register fn) exports: (1) **`telemetryServerExternalPackages`** — the full `@opentelemetry/*` list as a single source of truth, spread into `serverExternalPackages`, so a *partial* copy (the #1 "telemetry silently emits nothing" footgun) is impossible; (2) **`registerTelemetryForNextjs()`** — one-line `instrumentation.ts` bootstrap owning init + graceful-degrade + `SIGTERM`/`SIGINT` flush + edge-runtime skip, which **deletes `instrumentation.node.ts`** from both `apps/mercato` and the template; (3) **`recordHttpDuration()`** — the semconv `http.server.request.duration` histogram, moved out of the inline dispatcher into the package (the dispatcher `route.ts` stays byte-identical app↔template, now importing the helper). `apps/mercato/next.config.ts` + `instrumentation.ts` + `route.ts` and their template mirrors updated to consume the helpers; the create-app Template Sync Checklist (`packages/create-app/AGENTS.md`) items updated (dropped the now-nonexistent `instrumentation.node.ts` row). New `nextjs.test.ts` (externals completeness, `recordHttpDuration` semconv shape, register no-op/edge-skip). telemetry 50→54 tests green; `build:packages` 22/22, full typecheck 22/22 (app + template + telemetry), create-app 61/61 (byte-identity dispatcher sync still green). README gained an **"Adopting in an existing app"** section (the manual Scenario-B steps) + the `/nextjs` API table, and a stale "worker spans run through the no-op provider" note was corrected (worker init + cross-boundary propagation are wired). Adoption for a pre-telemetry app is now: bump `@open-mercato/*` (worker/scheduler telemetry comes free via the cli dep) + add 1 dep and ~3 lines across `instrumentation.ts`/`next.config.ts`/`route.ts` — or run the `mercato telemetry init` command below.
- **2026-07-01 (`mercato telemetry init` adoption command)** — Implemented the follow-up codemod as a **bootstrap-free CLI command** (chosen over an agent skill: after the surface reduction the work is mostly mechanical, so a deterministic + unit-testable command with no AI-tool dependency fits — modeled on `mercato agentic:init` / `deploy railway --write-env`). `packages/cli/src/lib/telemetry-init.ts` (dispatched from `mercato.ts`, added to `bin.ts` `BOOTSTRAP_FREE_COMMANDS`). Validates it's an OM app (`src/modules.ts`), then applies six steps, each idempotent (detect-before-write) and `--dry-run`-able: (1) `package.json` — add `@open-mercato/telemetry` pinned to the app's existing `@open-mercato/*` version + optional `bullmq-otel`; (2) `.env.example` (+ `.env` if present) — append the commented `TELEMETRY_*`/`OTEL_*` block if `TELEMETRY_BACKEND` absent (the `deploy railway --write-env` detect-before-append idiom); (3) `src/instrumentation.ts` — create if missing, else insert the guarded `registerTelemetryForNextjs()` block into `register()`; (4) `next.config.ts` — **ts-morph** confirms `serverExternalPackages` is a real array literal, then a formatting-preserving text splice adds the import + `...telemetryServerExternalPackages`; (5) **the API dispatcher** — **auto-patch** via anchored insertion (imports + success-path `recordHttpDuration` + catch-block `reportError`+500 metric) **only when the known scaffold shape is recognized** (all anchors present, telemetry not yet wired); on any mismatch it prints the exact snippet and flags a manual step rather than editing an unrecognized handler. `run()` no longer auto-creates `.env` for the `telemetry` command (excluded from `ensureEnvLoaded` like `deploy`). New `telemetry-init.test.ts` (12 tests) hardened against realistic variation: app-guard; full pre-telemetry wire; **every patched file is syntactically valid TypeScript** (parsed via the compiler — proves the output actually compiles, not just that strings were inserted); **round-trip against the live template** (strip telemetry from the real scaffold dispatcher → re-apply → reproduces the same wiring, tying the test to the shipped scaffold so it fails if either drifts); **no-op on the real already-wired template files** (detection matches what's shipped); recognizable-but-modified dispatcher (extra imports/code, anchors intact) → patched + custom code preserved; unrecognizable dispatcher → untouched + manual snippet; next.config **single-line and multi-line array** variants + serverExternalPackages-absent → manual; pre-existing custom `instrumentation.ts` → block inserted, body preserved; idempotent re-run with no double-insert; dry-run writes nothing. **The expanded suite caught a real bug**: the `next.config.ts` spread insertion only matched the multi-line array form, half-patching a single-line `serverExternalPackages: [...]` (import added, spread missing) — fixed by splicing at the ts-morph array node's byte offsets instead of an outer regex. Note: the env block + `instrumentation.ts` content are duplicated from the template into `telemetry-init.ts` — added to the create-app Template Sync Checklist. cli typecheck + build green, telemetry-init 12/12, full cli suite 999/999.
- **2026-07-01 (fixes: backend log-level gating + async-queue telemetry race)** — Two defects found while hardening the implementation. (1) **`packages/telemetry/src/facade/logger.ts`** — `provider.emitLog(record)` was called unconditionally; both stdout paths already respect `TELEMETRY_LOG_LEVEL` but the OTLP export was not gated, so with an OTLP backend and e.g. `TELEMETRY_LOG_LEVEL=warn` all `trace`/`debug`/`info` records still shipped to the backend (unexpected prod volume/cost). Gated `emitLog` behind the same `LEVEL_ORDER.indexOf(record.level) >= MIN_LEVEL_IDX` check the stdout paths use. (2) **`packages/queue/src/strategies/async.ts`** — `getQueueTelemetry()` set a `telemetryResolved` boolean synchronously **before** `await import('bullmq-otel')`, so a concurrent first-time caller saw the flag set while `telemetryInstance` was still `null` and got `undefined` — a cold-start enqueue and worker-creation could be built with inconsistent `bullmq-otel` wiring (degraded tracing, not a crash). Replaced the boolean+instance pair with a single **memoized in-flight promise** so concurrent callers await the same resolution. Neither touches a public contract surface. Added two regression guards (verified to fail against the pre-fix code by reverting each): `logger-level.test.ts` (below-level records must not reach `emitLog`) and `async.telemetry.test.ts` (concurrent `enqueue`+`process` must wire the **same** `bullmq-otel` instance into both `Queue` and `Worker`). telemetry 50/50, queue 58/58 green.
- **2026-07-04 (Next.js shutdown: re-raise the signal after the flush)** — Fixed a shutdown-path defect in `registerTelemetryForNextjs()`: the `SIGTERM`/`SIGINT` handler only called `void shutdownTelemetry()`. Registering a signal listener suppresses Node's default termination, so a web process receiving `SIGTERM` on deploy flushed telemetry and then **stayed alive** until the orchestrator force-killed it — the exact reliability path the handler exists to protect. The handler (installed with `process.once`, so it is already removed when it runs) now awaits the best-effort flush and **re-raises the signal** via `process.kill(process.pid, signal)`, restoring default terminate semantics (or deferring to another component's own handler). Regression-locked by `nextjs-shutdown.test.ts`: a spawned child registers the helper, receives a real `SIGTERM`, and must exit with that signal — verified to fail against the pre-fix build. Also inherited the shared jest base config in `packages/telemetry/jest.config.cjs` (bounded `maxWorkers`, required by the repo memory-fanout guard). 64 telemetry tests green.
- **2026-08-11 (`root`/`links` span options + `data_sync` engine instrumentation)** — Closed the design gap that made telemetry useless for long-lived jobs, and made the fix free for every sync adapter. **The bug:** `withSpan` had no way to start a new trace, so a span always nested under the active context; combined with `ParentBasedSampler` (which only rolls the dice at a trace's root) a whole multi-day job inherited one sampling decision taken on whatever HTTP request triggered it. Below ratio 1.0 an entire run could emit *nothing at all* (observed on a staging backfill: healthy env, 5k spans/2h, zero from the running job), and at ratio 1.0 the same run became one unrenderable trace (~1.14M spans/2h under a single `trace_id`). Not job-specific — it hit any long-lived queue work (imports, reindex, reapers). **Facade:** `SpanOptions` gains optional `root?: boolean` and `links?: TraceCarrier[]`; the OTLP provider translates both in one `toOtelSpanOptions` helper shared by `runInSpan` and `runInRemoteSpan` (`root` makes OTEL drop the parent from the sampled context → new trace + fresh decision). `links` are W3C **carriers**, not span contexts, so the same option covers the in-process case (`captureTraceContext()`) and a remote one (a queue payload's `_trace`) with the plumbing that already existed; extraction runs against `ROOT_CONTEXT` so an empty carrier yields no link instead of silently linking to the ambient parent, and invalid carriers are dropped. Noop/console providers unchanged. **Bridge:** `@open-mercato/core` must not depend on this package, so the existing shared runtime bridge carries span creation — optional `TelemetryRuntime.withSpan?` (optional so an older bootstrap still satisfies the interface) plus `withTelemetrySpan()` / `captureTelemetryTrace()` consumer helpers that cost one global lookup when telemetry is off. **Engine:** `data_sync`'s sync engine — the choke point every adapter's batches already flow through — now emits `data_sync.import.batch` / `data_sync.export.batch` as root spans linked back to the run, with run/scope/counter attributes. Instrumenting the engine instead of each adapter is what makes this free for subiekt/akeneo/mail-channel/future adapters and removes the reason they hand-rolled (incorrectly rooted) batch spans of their own. **The one structural change:** an adapter generator does its real work *before* it yields, so a span wrapping the loop body would cover only bookkeeping; the engine therefore drives the iterator explicitly (`lib/batch-stream.ts`) so the span wraps `next()` **and** the per-batch bookkeeping, making each batch trace self-contained. Closing reproduces the language's own `IteratorClose` rules rather than approximating them — no `return()` when the stream exhausts or `next()` throws (already closed), `return()` with its failure **surfaced** on an early stop, `return()` with its failure swallowed when the handler threw (that error wins). An earlier draft closed unconditionally in a `finally` and swallowed every close failure, which would have downgraded a cancelling adapter's failed teardown from a run-level error to a log line; caught in review, fixed, and pinned by tests rather than argued. **Adapters need no changes**; all surfaces are additive. Tests: telemetry `otlp-integration.test.ts` (+4: new traceId under `root`, link back to the run, malformed/empty carriers dropped, no ambient-parent link) and a dedicated `otlp-root-sampling.test.ts` reproducing the original bug deterministically at ratio 0 (a span nested under a sampled remote parent is still recorded; a rooted one is dropped — proving the decision is genuinely re-taken); core `batch-stream.test.ts` (9: stream closed on completion/stop/throw, handler error wins over a failing close, a close failure on early stop *is* surfaced, an already-completed iterator is not closed again, works with telemetry off, root+link+attribute shape) and `sync-engine-stream-cleanup.test.ts` (3: adapter `finally` runs on cancellation, on a commit throw, and on an ownership conflict, with finalization behavior unchanged). telemetry 82→87, core data_sync 107→119, all green; `build:packages` 22/22, typecheck clean for telemetry/shared/core.
- **2026-08-13 (review response on the above)** — Three corrections from code review, none changing the design. (1) **The drain span is now distinct.** Wrapping `next()` meant the read that discovers the stream is exhausted also got a `data_sync.*.batch` span, so N batches emitted N+1 batch-named spans (one for an *empty* run) — over-counting batches and feeding an unlabelled, counter-less sample into every batch-latency panel, against the contract the spec/docs/upgrade notes state. `Span` (and the shared `TelemetrySpan` bridge) gains an **optional** `updateName?(name)`, and `forEachBatch` takes a required `drainSpanName` and renames the terminal read to `data_sync.import.drain` / `data_sync.export.drain`. A provider that does not implement `updateName` degrades to the batch name rather than failing. Docs, module guide and upgrade notes state the N-batches-plus-one-drain shape; tests assert the name sequence, the empty-run case (zero batch spans), and the no-`updateName` fallback. (2) **The sampling claim is now accurate.** The spec and README asserted rooting "guarantees that no run is ever a total blind spot"; independent head sampling at `p` still misses an `n`-unit run with probability `(1 - p)^n` (75% at `p = 0.25` for one batch, 32% at four, 0.3% at twenty). Both now state the probability, note that a single-batch run is one decision either way, and say plainly that only ratio 1.0 — or a mechanism outside this scope — guarantees a signal per run. (3) **Cleanup failures log under `err`.** `closeQuietly` stringified the error into an `error` field, dropping stack and cause and bypassing the shared logger's error serialization; it now passes `{ err: error }`. Also corrected a stale spec line that still described closing as calling `iterator.return()` on *every* exit path, which R18 and the implementation contradict. Rebased on `develop` (0.7.0 release section) to resolve the `UPGRADE_NOTES.md` conflict.
