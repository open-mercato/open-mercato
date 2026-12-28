# @open-mercato/telemetry

Vendor-neutral tracing, metrics, log export, and error reporting for Open
Mercato, backed by a pluggable provider with OpenTelemetry (OTLP) as the default
transport.

Telemetry is explicitly opt-in. The platform checks `TELEMETRY_BACKEND` from
shared code before importing this package, so the telemetry runtime is not
evaluated when the variable is unset, `noop`, or unknown. OpenTelemetry packages
are optional dependencies and are dynamically imported only for an OTLP backend.
Package managers may still install optional dependencies; the guarantee is zero
disabled-path runtime loading, hook registration, or export traffic.

See [the telemetry spec](../../.ai/specs/2026-04-29-telemetry-and-otel.md).

## Usage

The canonical application logger remains
`@open-mercato/shared/lib/logger`. Telemetry extends it after successful
initialization with trace correlation and one remote sink; it does not create a
second logger or local output path.

```ts
import { createLogger } from '@open-mercato/shared/lib/logger'
import { withSpan, counter, reportError } from '@open-mercato/telemetry'

const log = createLogger('orders').child({ module: 'sales' })
log.info('Order placed', { orderId })

await withSpan('orders.checkout', async (span) => {
  span.setAttribute('om.tenant_id', tenantId)
  // pg/undici auto-spans nest here when OTLP is enabled
})

counter('om.errors', 1, { module: 'orders' })

try {
  // ...
} catch (error) {
  reportError(error, { module: 'orders' })
  throw error
}
```

Use `OM_LOG_LEVEL`, `OM_LOG_PRETTY`, and `OM_LOG_DESTINATION` for both the
normal local logger and telemetry-backed log export. Remote records follow the
same shared level gate as local records.

## Enabling

Leave `TELEMETRY_BACKEND` unset (or set it to `noop`) to keep telemetry off.
Unknown values also resolve to off.

```dotenv
TELEMETRY_BACKEND=otlp
TELEMETRY_SAMPLING_RATIO=0.1
OTEL_EXPORTER_OTLP_ENDPOINT=https://<your-collector>:4318
OTEL_EXPORTER_OTLP_HEADERS=<auth-header>=<key>
OTEL_SERVICE_NAME=open-mercato
OTEL_RESOURCE_ATTRIBUTES=deployment.environment=production
# OTEL_METRIC_EXPORT_INTERVAL=60000  # ms (default 60000, min 1000; OTLP runtime sampler aligns to this interval)
# OTEL_METRIC_EXPORT_TIMEOUT=30000   # ms (default 30000, min 1000, clamped <= OTEL_METRIC_EXPORT_INTERVAL)
```

`otlp`, `signoz`, and `newrelic` select the same OTLP provider and differ
only by endpoint and headers. `console` is an explicit local span/metric
diagnostic backend.

`TELEMETRY_TRUST_INBOUND_TRACE` defaults to false. In that mode both
`traceparent` and `x-original-traceparent` from inbound/global carriers are
ignored because either header is caller-controlled. Set it to true only behind a
trusted upstream when global W3C continuation is required. The queue package's
dedicated `metadata._trace` carrier does not require this flag. The richer
`bullmq-otel` queue spans do use the process-global propagator, so they stay
disabled while this flag is false; async queues then use the dedicated carrier.

Custom providers remain supported through `registerProvider()`. Because the
default host guard deliberately imports telemetry only for built-in backend
names, a custom-provider bootstrap must import `@open-mercato/telemetry`,
register a provider whose `name` matches `TELEMETRY_BACKEND`, and call
`initTelemetry()` directly. Unregistered names remain a hard no-op.

## Browser RUM (client-side telemetry)

Server traces can only prove where the time *isn't*: a page can render an API
answer in 50 ms yet leave the user waiting seconds on bundle download,
hydration, or a click handler — all invisible to server spans. The
`@open-mercato/telemetry/browser` entry closes that gap with the OpenTelemetry
web SDK: document-load and fetch spans from the backoffice.

Interaction spans are deliberately **not** collected. The upstream
`UserInteractionInstrumentation` patches `addEventListener` when it starts, but
React attaches a single delegated `click` listener to the root container during
hydration — before this SDK boots from `useEffect` — so the patch would never see
a backoffice click. Booting earlier would put the SDK back on the critical path,
which defeats the point; an instrumentation that silently emits nothing is worse
than an absent one.

Browser RUM is off by default and needs an explicit opt-in on top of an active
server backend:

```dotenv
TELEMETRY_BROWSER_ENABLED=true
# TELEMETRY_BROWSER_SAMPLING_RATIO=1.0  # 0.0-1.0 (default 1.0)
# TELEMETRY_BROWSER_SERVICE_NAME=       # default: <OTEL_SERVICE_NAME>-browser
```

The wiring has three parts, all shipped with a fresh scaffold:

- `resolveBrowserTelemetryConfig()` — from the server-only
  `@open-mercato/telemetry/browser/server` entry — runs on the server (the
  backend layout is `force-dynamic`) and returns `null` unless browser telemetry
  is fully configured. Deliberately not `NEXT_PUBLIC_*`, so toggling needs no
  rebuild.
- `<BrowserTelemetry config={...} />` is a `'use client'` component that
  dynamically `import()`s the web SDK only when the config is non-null; the SDK
  never enters the critical bundle path, and every failure is swallowed.
- The `telemetry` module (enabled in `modules.ts` via
  `{ id: 'telemetry', from: '@open-mercato/telemetry' }`) serves the
  same-origin proxy `POST /api/telemetry/browser-traces` — authenticated,
  budgeted per user, size-capped — and forwards batches to the configured OTLP
  collector, adding `OTEL_EXPORTER_OTLP_HEADERS` server-side so the credential
  never reaches the browser.

  The ingest budget is 400 batches/min **per authenticated user**, sized from the
  export cadence: the batch processor's 3s delay means at most 20 batches/min per
  open tab, so the budget covers roughly 20 concurrent tabs. Over it, a batch is
  dropped with `204` — never `429`, which the OTLP exporter treats as retryable
  and would answer with a backoff storm. The endpoint deliberately does not use
  the dispatcher's IP-keyed rate limiter, which collapses to one deployment-wide
  bucket whenever `RATE_LIMIT_TRUST_PROXY_DEPTH` is 0.

`@open-mercato/telemetry/browser` is the ONLY part of this package a client
bundle may import. Everything that reads the environment or the collector
credential lives behind `@open-mercato/telemetry/browser/server`, which throws if
it is ever loaded in a browser; the server facade stays server-only
(`node:async_hooks`).

### End-to-end traces need `TELEMETRY_TRUST_INBOUND_TRACE=true`

The browser injects `traceparent` plus the `x-original-traceparent` backup header
the server propagator understands. The server nevertheless **ignores every
inbound trace header by default** — at an HTTP boundary they are
caller-controlled, so accepting them would let any caller dictate trace ids.

```dotenv
TELEMETRY_TRUST_INBOUND_TRACE=true
```

Set it only when the app is reachable exclusively through trusted infrastructure;
it applies to *all* inbound requests, not just RUM. Without it, browser RUM still
works — each page simply produces one browser trace and one server trace instead
of a single joined one, and the server logs
`telemetry.browser.trace_continuity_disabled` once at startup to say so.

## Existing apps

Fresh create-app scaffolds are already wired. Older apps can run:

```bash
yarn mercato telemetry init
```

The command is idempotent and supports `--dry-run`. The equivalent manual
wiring is:

```ts
// src/instrumentation.ts
import { isTelemetryBackendEnabled } from '@open-mercato/shared/lib/telemetry/runtime'

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs' && isTelemetryBackendEnabled()) {
    const { registerTelemetryForNextjs } =
      await import('@open-mercato/telemetry/nextjs')
    try {
      await registerTelemetryForNextjs()
    } catch (err) {
      const nodeProcess = process
      nodeProcess.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
      nodeProcess.exit(1)
    }
  }
}
```

```ts
// next.config.ts — config-only entrypoint, no telemetry runtime imports
import { telemetryServerExternalPackages } from '@open-mercato/telemetry/nextjs-config'
```

```ts
// shared API dispatcher
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

getTelemetryRuntime()?.recordHttpDuration(method, route.path, status, startedAt)
getTelemetryRuntime()?.reportError(error, {
  attributes: { 'http.route': route.path },
})
```

The CLI and queue worker use the same explicit-backend check before their dynamic
telemetry import. Queue enqueue/dispatch code talks only to the shared runtime
bridge, so the package is not loaded on the disabled path.

## Public API

| Export | Description |
| --- | --- |
| `withSpan(name, fn, opts?)` | Run `fn` in a provider-owned span. `opts.root` starts a new trace; `opts.links` attaches causal links (see [Long-lived jobs](#long-lived-jobs-root-spans)) |
| `currentSpan()` / `setAttributes(attrs)` | Active span access |
| `counter` / `histogram` / `gauge` | Metric helpers |
| `reportError(err, ctx?)` | Span exception + shared error log + `om.errors{module, error.code}` + the provider's own error sink. Pass `ctx.code` — see [Error reporting](#error-reporting) |
| `captureTraceContext()` / `continueTrace(...)` | Dedicated cross-boundary propagation |
| `initTelemetry()` / `shutdownTelemetry()` | Opt-in bootstrap and flush |
| `registerProvider(provider)` | Register a custom provider for an enabled backend name |

`@open-mercato/telemetry/nextjs` exports the runtime
`registerTelemetryForNextjs()` and `recordHttpDuration()` helpers.
`@open-mercato/telemetry/nextjs-config` separately exports only
`telemetryServerExternalPackages` for build configuration.

### Error reporting

`reportError` is the error funnel, and the policy around it is one rule:
**recording an error is not reporting it.** A `catch` that persists a row, sets a
`failed` status or dead-letters an item MUST also report — `logger.error` alone
gives you a log record with no span exception, no `om.errors` sample and no
fingerprint.

```ts
reportError(error, {
  module: 'data_sync',
  code: 'data_sync.item_failed',   // stable, enumerated `module.reason`
  attributes: { runId, integrationId },
})
```

`code` is a metric label and the key backends group on, so it MUST NOT be
interpolated (`` `failed for ${id}` `` breaks grouping and metric cardinality —
ids go in `attributes`). Every reported error is emitted: this facade adds no
sampling or throttling, because the collector and the backend already own volume
and drop it where an operator can see and adjust the drop.

The full policy, the framework chokepoints that report for you, and the
verification recipe live in
`apps/docs/docs/framework/runtime/error-reporting.mdx`.

#### A provider with its own error sink (Sentry-shaped backends)

`TelemetryProvider.reportError?()` is optional and called **in addition to** the
span/log/metric path, so implementing it can never make signal disappear — the
provider owns its own de-duplication. Nothing vendor-specific ships upstream;
plug it in from your app's bootstrap:

```ts
import { registerProvider, initTelemetry } from '@open-mercato/telemetry'
import type { TelemetryProvider } from '@open-mercato/telemetry'

const sentryProvider: TelemetryProvider = {
  ...tracingDelegate,            // reuse an OTLP/console provider for spans, or no-op them
  name: 'sentry',                // must equal TELEMETRY_BACKEND
  supports: ['errors', 'logs'],
  reportError(error, { module, code, attributes }) {
    Sentry.captureException(new Error(error.message), {
      fingerprint: code ? [code] : undefined,
      tags: { module, code },
      extra: attributes,
    })
  },
}

registerProvider(sentryProvider)
await initTelemetry()
```

`error` arrives serialized and PII-redacted (name, message, stack) and
`attributes` already redacted — never reach for the original thrown value.

**The hook MUST NOT throw.** `reportError` is called from `catch` blocks that
still have work to do after it — rethrowing the original error, returning a 500
with its correlation header — so a hook that throws would replace the caller's
error with yours. The facade wraps the call and degrades a throwing hook to a
warning, but do not rely on that: swallow your SDK's failures inside the
implementation, where you can decide what a dropped report means.

`code` reaches your hook as `context.code`. It is deliberately **not** repeated in
`attributes`, so putting it in both `tags` and `extra`, as the snippet above does
with `tags`, is your choice rather than an accident of the payload.

### Built-in runtime metrics

An active provider starts one process-wide runtime sampler (10 seconds by
default for non-OTLP backends such as `console`). Disabled/noop telemetry starts
no interval or event-loop monitor. The sampler also invokes shared metric
collectors, which lets the primary PostgreSQL pool report state without making
`@open-mercato/shared` depend on this package.

Under an OTLP backend, `PeriodicExportingMetricReader` defaults to OpenTelemetry's
60,000 ms export interval (`OTEL_METRIC_EXPORT_INTERVAL`) and 30,000 ms timeout
(`OTEL_METRIC_EXPORT_TIMEOUT`) so existing deployments do not incur higher OTLP
metric-ingestion costs by default. The runtime sampler automatically aligns its
sampling interval with the resolved `OTEL_METRIC_EXPORT_INTERVAL` so
`monitorEventLoopDelay` windows and saturation gauges are not discarded between
exports. For high-resolution monitoring or load testing (where 10-second
saturation spikes or 1-minute Prometheus `rate()` windows matter), set
`OTEL_METRIC_EXPORT_INTERVAL=10000` to run both sampling and OTLP export every
10 seconds. Both variables accept positive integer milliseconds (minimum 1,000 ms;
invalid or non-positive values fall back to their defaults), and the timeout is
clamped to at most the export interval so startup never fails.

| Metric | Kind | Unit | Labels |
| --- | --- | --- | --- |
| `om.db.pool.connections` | gauge | `{connection}` | `pool=primary\|search.pgvector\|events.publisher\|enterprise.kms\|replica:<i>\|replica:<module>:<i>`, `state=idle\|used` |
| `om.db.pool.pending_requests` | gauge | `{request}` | `pool=primary\|search.pgvector\|events.publisher\|enterprise.kms\|replica:<i>\|replica:<module>:<i>` |
| `om.db.pool.max` | gauge | `{connection}` | `pool=primary\|search.pgvector\|events.publisher\|enterprise.kms\|replica:<i>\|replica:<module>:<i>` |
| `om.db.pool.wait_time` | histogram | `s` | `pool=primary\|search.pgvector\|events.publisher\|enterprise.kms\|replica:<i>\|replica:<module>:<i>` |
| `om.cache.operations` | counter | `{operation}` | `op`, `outcome`, `strategy` |
| `om.cache.duration` | histogram | `s` | `op`, `strategy` |
| `om.cache.fallback_active` | gauge | `1` | `strategy` |
| `nodejs.eventloop.utilization` | gauge | `1` | none |
| `nodejs.eventloop.delay.p50` / `p90` / `p99` | gauge | `s` | none |
| `process.memory.usage` | gauge | `By` | none |
| `v8js.memory.heap.used` | gauge | `By` | `v8js.heap.space.name` |
| `om.audit_logs.pending_writes` | gauge | `{task}` | `stage=crud_dispatch` or `stage=service_write` |
| `om.audit_logs.oldest_pending_age` | gauge | `s` | `stage=crud_dispatch` or `stage=service_write` |
| `om.audit_logs.dropped` | counter | `{task}` | `stage=crud_dispatch` or `stage=service_write`, `reason=capacity` |
| `om.crud.conflict` | counter | `{conflict}` | `kind=optimistic_lock\|record_lock\|unique_violation\|foreign_key_violation`, `path=crud\|command`, `resource.kind` (when known) |
| `om.queue.wait_time` | histogram | `s` | `queue.name` |
| `om.queue.job.duration` | histogram | `s` | `queue.name`, `outcome=ok\|failed` |
| `om.queue.job.retries` | counter | `{job}` | `queue.name` |
| `om.queue.job.stalled` | counter | `{job}` | `queue.name` |
| `om.enricher.duration` | histogram | `s` | `enricher.id`, `outcome=success\|error\|timeout` |
| `om.queue.job.exhausted` | counter | `{job}` | `queue.name` |
| `om.command.duration` | histogram | `s` | `command.id`, `command.mode=execute\|redo\|undo`, `outcome=ok\|error` |
| `om.encryption.dek_cache` | counter | `{lookup}` | `cache=service\|derived`, `outcome=hit\|miss\|coalesced` |
| `om.encryption.decrypt.duration` | histogram | `s` | none |
| `om.ratelimit.overruns` | counter | `{overrun}` | `outcome=limited_429\|fail_closed_503\|fail_open_degraded`, `source=store\|admission\|api_key_verify\|http_fallback` |

Access-log gauges join the process sampler only while a stage has accepted
pending work and emit a final zero before unregistering. Capacity rejections
increment `om.audit_logs.dropped` immediately. The two fixed stages are bounded
independently and metric labels never include request or record data.

`om.crud.conflict` increments once per conflict at the server-side conflict
boundary — mutation guard rejections through `runMutationGuards` (including
`makeCrudRoute`, `runRouteMutationGuards`, and `mutation-facade.ts`, where
`record_lock_conflict` keeps HTTP `422` `mutation_guard_rejected` while still
recording `kind=record_lock`), the facade’s legacy optimistic-lock HTTP
`409` exception, or legacy `validateCrudMutationGuard`
(`optimistic_lock`, `record_lock`, excluding enterprise floor conflicts
overridden by "Keep my changes" and excluding `423 record_locked` denials),
command-level optimistic-lock conflict constructors (`path=command`, including
the `feature_toggles.feature_toggle_override` create-on-first-save race), and
CRUD `handleError` database constraint mappings (`unique_violation`,
`foreign_key_violation`). Direct `buildOptimisticLockConflictBody` callers and
custom `isUniqueViolation` routes outside `makeCrudRoute` are not counted
automatically. `resource.kind` is omitted when unknown, sink failures are
isolated and reported via `reportTelemetryError` (`module: 'crud'`,
`code: 'crud.conflict_metric_failed'`), and labels never carry tenant,
organization, record, or user identifiers.

`om.queue.job.exhausted` increments when a job exhausts all retry attempts in the
BullMQ (`async`) or Local strategies, alongside the existing `om.errors`
(`code=queue.job_exhausted`) report. External queue drivers (`SQS`, `RabbitMQ`,
`GCP Pub/Sub`, `Azure Storage`) rely on broker dead-letter queue (DLQ) metrics
because `driver-runtime.ts` always returns `retry` and the broker owns
dead-lettering.

`om.ratelimit.overruns` increments once per rate-limit overrun or degradation
decision (`limited_429`, `fail_closed_503`, `fail_open_degraded`) across
counter-store limiters, regional admission guards, API-key verification
throttling, and unattributed custom `429` responses. Its labels are restricted
to the closed `{outcome, source}` enum (at most 12 series; never carrying
routes, policies, tenant/organization IDs, or client identifiers), and both
metric emission and in-process observer dispatch are isolated in separate
`try/catch` blocks so sink failures never throw into rate-limit callers or
re-enter `reportTelemetryError`.

Pool acquisition wait is recorded per `pool.connect` call, including failed
promise and callback acquisitions, and includes opening a new connection when
the pool grows. Connection-state values are sampled; sum `idle` and `used` for
the current open-connection total.

The pool metrics use the `om.db.pool.*` namespace on purpose. Under an OTLP
backend `@opentelemetry/instrumentation-pg` already emits the semantic-convention
`db.client.connection.count` and `db.client.connection.pending_requests` as
UpDownCounters labelled `db.client.connection.state` /
`db.client.connection.pool.name`. Reusing those names would export two streams
per name with conflicting types and label keys. Query `om.db.pool.*` for the
sampled view, which is also available under the `console` backend.

The event-loop delay percentiles come from `monitorEventLoopDelay` with a 20 ms
resolution, which records the whole timer interval rather than the overshoot.
An idle process therefore reports about 0.020 s, not 0. Subtract 0.020 s before
you compare against a real-delay budget: an alert at 0.050 s fires at about
30 ms of actual blocking.

Under an OTLP backend, every histogram recorded in seconds
(`om.db.pool.wait_time`, `http.server.request.duration`,
`om.enricher.duration`, `om.command.duration`, `om.cache.duration`,
`om.encryption.decrypt.duration`, `om.queue.wait_time`, and
`om.queue.job.duration`) is exported with explicit boundaries of 1 ms, 5 ms,
10 ms, 25 ms, 50 ms, 75 ms, 100 ms, 250 ms, 500 ms, 750 ms, 1 s, 2.5 s, 5 s,
7.5 s, 10 s, 30 s, 60 s and 300 s, so backends can compute percentiles. The SDK
default is millisecond-scaled and would put every realistic latency in its
first bucket. These boundaries cover fast HTTP and database operations as well
as multi-minute background jobs. For `om.encryption.decrypt.duration` (pure synchronous AES-GCM field decryption
inside `decryptEntityPayload`, deterministically sampled at 1 in 16 decrypted
rows to keep hot-path overhead minimal), the 1 ms floor surfaces `>= 1 ms` tail
spikes while normal sub-millisecond per-call averages derive from `_sum / _count`
(multiply `_sum` by 16 for estimated total decrypt CPU time).
`om.encryption.dek_cache` coalesces increments locally per `(cache, outcome)`
and flushes every 256 lookups, on periodic runtime collection, and on telemetry
shutdown so exported totals remain exact.

### Long-lived jobs: root spans

Trace context propagates from the request that triggered a job through the queue
into the worker, and `ParentBasedSampler` only decides sampling at a trace's
**root**. A job that runs for hours therefore inherits one decision made on a
request from long before it: below `TELEMETRY_SAMPLING_RATIO=1.0` an entire run
can emit nothing at all, and at `1.0` the run becomes one unrenderable trace.

Give the unit of work you actually analyse — a batch, a page — its own trace, and
link it back so the causal chain survives:

```ts
import { withSpan, captureTraceContext } from '@open-mercato/telemetry'

const runTrace = captureTraceContext() // the triggering job's trace

for (const batch of batches) {
  await withSpan('import.batch', async (span) => {
    span.setAttributes({ 'import.batch_index': batch.index })
    await processBatch(batch)
  }, { root: true, links: [runTrace] })
}
```

Each batch now samples independently and each trace stays small enough to render.
Sampling stays probabilistic: at ratio `p` a run of `n` batches still emits
nothing with probability `(1 - p)^n` — at `p = 0.25` that is 75% for one batch,
32% for four, 0.3% for twenty. Rooting shrinks the blind spot fast as a run gets
longer; it does not promise a signal from every run. Only ratio `1.0` does that,
and rooting is what makes `1.0` renderable.

`links` takes W3C **carriers**, so it accepts both `captureTraceContext()` and a
carrier received from another process; empty or malformed carriers are dropped
rather than emitted as invalid links.

### Emitting spans without depending on this package

Packages that must not take a dependency on `@open-mercato/telemetry` use the
shared runtime bridge instead. With telemetry off, `withTelemetrySpan` is `fn`
plus one global lookup — no span is allocated and the OTEL SDK is never reached.

```ts
import {
  withTelemetrySpan,
  captureTelemetryTrace,
} from '@open-mercato/shared/lib/telemetry/runtime'

const runTrace = captureTelemetryTrace() // undefined when telemetry is off

await withTelemetrySpan('data_sync.import.batch', async (span) => {
  span.setAttributes({ 'data_sync.batch_index': index })
  await processBatch()
}, { root: true, links: runTrace ? [runTrace] : undefined })
```

`packages/core/src/modules/data_sync/lib/batch-stream.ts` is the reference
consumer.

## Security and privacy

- Explicit off is absolute: custom providers cannot override an unset/noop
  backend, and no process-wide logger/runtime hooks are registered.
- Secret-looking attribute keys (including exact `token`, `session_token`,
  `csrf_token`, `reset_token`, `signing_key`, and `encryption_key`) are masked,
  while benign keys such as `token_count`, `idempotency_key`, and `cache_key`
  remain intact. Free-text redaction (`redactPii`) also scrubs email addresses,
  `Authorization`/`Cookie` header dumps, `Bearer`/`Basic`/`ApiKey` schemes,
  bare JWTs, and `omk_…` API keys.
- Error serialization includes only name, message, and stack. Arbitrary thrown
  objects are never JSON-stringified.
- Redaction runs again at the OTLP provider boundary (and browser RUM span
  processor) for log bodies, error fields, span names, span attributes, span
  event attributes (including exception messages and stacktraces), span
  `status.message`, and metric labels.
- Postgres parameter-value capture is locked off with
  `enhancedDatabaseReporting: false`.
- Postgres statement text (`db.query.text` / `db.statement`) keeps the query
  shape only. MikroORM inlines parameter values into the SQL before it reaches
  `pg`, so `PG_INSTRUMENTATION_OPTIONS.requestHook` sanitizes statements via
  `sanitizeSqlStatement()` with `{ collapseLists: true, maxScanBytes: PG_STATEMENT_MAX_SCAN_BYTES }`
  (`PG_STATEMENT_MAX_SCAN_BYTES = 65_536`, 64 KB): every string, numeric, and
  boolean literal is replaced with `?`, comments are dropped, `IN (...)`,
  `ARRAY[...]`, and multi-row `VALUES (...), (...)` literal lists collapse to
  `IN (?)`, `ARRAY[?]`, and `VALUES (...), ...`, `IN`/`ARRAY` lists of `$N`
  bind placeholders collapse the same way (later `$n` placeholders are
  renumbered after lists with consecutive ascending bind indices that follow earlier shifted ranges, so a `$n` in the exported
  statement is a shape marker, not the bind index), and statements exceeding 64 KB
  stop at a complete token boundary with ` /* truncated */` instead of failing
  closed. A statement that cannot be tokenized before the scan limit is exported
  as `[redacted]` rather than as-is.
- Every exported span passes through `createRedactingSpanProcessor`
  (`packages/telemetry/src/provider/redacting-span-processor.ts`), which redacts
  span attributes, span names, span event attributes (including `exception.message`
  and `exception.stacktrace`), and `status.message`. On failed Postgres query
  spans, `redactPostgresException` additionally strips `exception.stacktrace`
  and drops any `exception.message` that does not match the sanitized PostgreSQL
  error classification format, and `redactPostgresStatus` replaces raw span
  `status.message` values with that classification or omits them.
- Metric labels must remain low-cardinality and must never contain tenant,
  organization, or user IDs.

The package is server-only because span context uses `node:async_hooks` — with
one exception: `@open-mercato/telemetry/browser` is the dedicated client-safe
entry for browser RUM and never imports the server facade.

## Validation

```bash
yarn workspace @open-mercato/telemetry build
yarn workspace @open-mercato/telemetry test
yarn typecheck
```
