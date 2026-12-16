# Data Sync Module — Agent Guide

The `data_sync` module provides a streaming data synchronization hub for import/export operations with external systems. It uses an adapter pattern where provider modules register `DataSyncAdapter` implementations.

**Spec**: `.ai/specs/implemented/SPEC-045b-data-sync-hub.md`

---

## Always

- **Always scope by organizationId + tenantId** — every entity query
- **Resolve the organization in API routes with `resolveAuthorizedOrganizationIdForRequest({ container, auth, request })`** from `@open-mercato/core/modules/directory/utils/organizationScope`, never with raw `auth.orgId` or `resolveActiveOrganizationId(auth)` — for a non-superadmin both return the home organization, not the one selected in the top bar. When it returns `null` for an authenticated caller, answer with `organizationScopeRequiredResponse()` (400) — never 401, which sends `apiFetch` into a session-refresh loop
- **Use the queue system** — never run syncs inline in API handlers
- **New sync providers MUST support provider-owned env preconfiguration** when fresh installs need credentials or default mappings/locales/channels from deployment env
- **Persist cursor after each batch** — enables resume on failure
- **Log item-level errors** — don't stop the sync for individual item failures
- **Check for overlap** before starting a new run (same integration + entityType + direction)
- **API routes must export `openApi`** for documentation generation

## Ask First

- Ask before changing adapter contracts, run lifecycle states, cursor semantics, queue names, or overlap detection.
- Ask before adding provider-specific logic to this generic module.
- Ask before changing progress delivery or cancellation behavior.

## Never

- Never import from provider adapter modules — `data_sync` is generic.
- Never run syncs inline in API handlers.
- Never add frontend polling loops for sync progress beyond initial hydration or reconnect recovery.
- Never special-case provider credentials, mappings, or state in `data_sync`.

## Validation Commands

```bash
yarn generate
yarn workspace @open-mercato/core build
```

## Module Structure

```
packages/core/src/modules/data_sync/
├── index.ts                     # Module metadata
├── di.ts                        # DI registrations
├── acl.ts                       # Features: view, run, configure
├── setup.ts                     # Default role features
├── events.ts                    # 4 run lifecycle events
├── data/
│   ├── entities.ts              # SyncRun, SyncCursor, SyncMapping, SyncSchedule
│   └── validators.ts            # Zod schemas
├── lib/
│   ├── adapter.ts               # DataSyncAdapter interface + batch types
│   ├── adapter-registry.ts      # Register/get adapters by providerKey
│   ├── id-mapping.ts            # External ID ↔ local ID lookup and storage
│   ├── queue.ts                 # Queue helper for enqueuing sync jobs
│   ├── batch-stream.ts          # Drives adapter streams; one root span per batch
│   ├── run-parameters.ts        # Validate/coerce operator run parameters vs. adapter declaration
│   ├── resume-point.ts          # What a retry of a run would do — shared by list + detail
│   ├── sync-engine.ts           # Orchestrates streaming import/export with progress
│   └── sync-run-service.ts      # CRUD for SyncRun + cursor management
├── api/
│   ├── run.ts                   # POST /api/data_sync/run — start a sync
│   ├── runs.ts                  # GET /api/data_sync/runs — list runs
│   ├── validate.ts              # POST /api/data_sync/validate — validate connection
│   ├── runs/[id]/
│   │   ├── route.ts             # GET — run detail
│   │   ├── cancel.ts            # POST — cancel running sync
│   │   └── retry.ts             # POST — retry failed sync
│   └── mappings/
│       ├── route.ts             # GET/POST — list/create field mappings
│       └── [id]/route.ts        # GET/PUT/DELETE — manage individual mapping
├── workers/
│   ├── sync-import.ts           # Queue handler for import jobs (concurrency: 5)
│   ├── sync-export.ts           # Queue handler for export jobs (concurrency: 5)
│   └── sync-scheduled.ts        # Handles scheduler dispatch → creates run + enqueues
├── backend/
│   └── data-sync/
│       ├── page.tsx             # Sync runs dashboard (DataTable)
│       ├── page.meta.ts
│       └── runs/[id]/
│           ├── page.tsx         # Run detail (progress bar, counters, logs)
│           └── page.meta.ts
└── i18n/
    ├── en.json
    └── pl.json
```

## Key Services (DI)

| Service Name | Purpose |
|---|---|
| `dataSyncRunService` | CRUD for SyncRun, cursor management, overlap detection |
| `dataSyncEngine` | Orchestrates streaming import/export with batch processing, progress, error logging |
| `externalIdMappingService` | Maps local entity IDs ↔ external system IDs |

## Adapter Contract

Provider modules implement `DataSyncAdapter`:

```typescript
interface DataSyncAdapter {
  readonly providerKey: string
  readonly direction: 'import' | 'export' | 'bidirectional'
  readonly supportedEntities: string[]
  readonly runMode?: 'generic' | 'provider'
  readonly operationalTelemetry?: boolean
  readonly runParameters?: RunParameter[]

  streamImport?(input: StreamImportInput): AsyncIterable<ImportBatch>
  streamExport?(input: StreamExportInput): AsyncIterable<ExportBatch>
  getInitialCursor?(input: { entityType: string; scope: TenantScope }): Promise<string | null>
  getMapping(input: { entityType: string; scope: TenantScope }): Promise<DataMapping>
  persistsSharedCursor?(entityType: string): boolean
  supportsStartControl?(control: 'fullSync' | 'batchSize', entityType: string): boolean
  defaultBatchSize?(entityType: string): number | undefined
  describeProgressJob?(input: {
    entityType: string
    direction: 'import' | 'export'
  }): DataSyncProgressJobDescription | undefined
  validateConnection?(input: {
    entityType: string
    credentials: Record<string, unknown>
    mapping: DataMapping
    scope: TenantScope
  }): Promise<ValidationResult>
}
```

All hooks take a single input object — see `lib/adapter.ts` for the authoritative
shapes.

Register adapters in your provider module's `di.ts`:
```typescript
registerDataSyncAdapter(myAdapter)
```

### Run parameters

Adapters may declare optional, operator-facing `runParameters`. The dashboard
renders a generic input per declared parameter, the run API validates and
coerces the submitted values against the declaration (`lib/run-parameters.ts`),
and the normalized values are persisted on the run and passed back on
`StreamImportInput.parameters` / `StreamExportInput.parameters`. Keep
declarations provider-agnostic — never special-case a provider in `data_sync`.

```typescript
runParameters: [
  { key: 'dryRun', label: 'Dry run', type: 'boolean', defaultValue: false,
    description: 'Report what would change without writing.' },
  { key: 'startId', label: 'Start id', type: 'number', min: 0 },
  { key: 'mode', label: 'Mode', type: 'select',
    options: [{ value: 'fast' }, { value: 'thorough' }] },
  // Only offered when the orders entity is selected:
  { key: 'bulk', label: 'Bulk reindex', type: 'boolean', entityType: 'sales_orders' },
]
```

Supported types: `boolean`, `string`, `number`, `select`. A parameter may set
`direction` to apply to only `import` or `export` runs, and `entityType`
(a `supportedEntities` value or an array of them) to apply only when that
entity is selected — use it when a knob only makes sense for one entity's run.
Params without `direction` / `entityType` apply to every run. Blank values fall
back to `defaultValue`; values are retained across retries.

Run parameters are **operator-visible and stored in clear text** on
`sync_runs.parameters`, and rendered read-only on the run detail page. Never
declare a parameter that carries a secret — credentials belong in
`integrationCredentialsService`.

A **cursor is operator-visible too** — `cursor` and `initialCursor` are rendered
verbatim on the dashboard and invited into support tickets — so never encode a
credential or personal data in one either.

**Translation.** `label`, `description` and `placeholder` are literals, so an
adapter shipping to more than one locale MUST also set `labelKey` /
`descriptionKey` / `placeholderKey`; the dashboard prefers the key and falls
back to the literal. Validation failures come back from the API as
`{ key, code, params, message }` — the UI renders `code` through
`data_sync.runParameters.errors.<code>` and only uses the English `message` as
a fallback, so never rely on the sentence text.

**Retry re-validates.** `POST /api/data_sync/runs/[id]/retry` re-runs the stored
values through `normalizeRunParameters` against the *current* declaration:
parameters you have since removed or re-scoped fall away, and a value that no
longer satisfies its declaration fails the retry with a 422 instead of reaching
the adapter. An adapter therefore never receives a set the run API would reject
today — tighten a bound freely. Retry also refuses with 409 `integrationDisabled`
while the integration is disabled, like the run route.

The integration detail page's schedule table also starts runs, but has no room
for a parameter form: it submits the declared defaults and refuses the run when
an applicable parameter is `required` with no `defaultValue`, pointing the
operator at the Data Sync dashboard. Declare a `defaultValue` for anything that
should stay launchable from that table.

**Recurring runs get your defaults, not operator values.** A `SyncSchedule`
cannot yet pin a chosen value, but the scheduled worker normalizes an empty
input against your declaration, so a scheduled run hands you the same set an
untouched dashboard form would — never an empty object. Write your adapter
against the defaults, not against `undefined`. A default that violates its own
declaration skips the scheduled run with a logged error instead of starting it
with a half-applied set.

### Start controls

The dashboard's "Run once now" card also renders two controls the framework owns
— **Run as full sync** and **Batch size**. Whether either is meaningful for an
entity type is adapter knowledge, so an adapter may declare it per entity type:

```typescript
supportsStartControl: (control, entityType) =>
  !(control === 'fullSync' && entityType.endsWith('.backfill')),
```

Only an explicit `false` removes a control; an adapter that declares nothing —
or returns nothing — keeps today's form exactly. Return `false` where the
operator's choice reaches the adapter and changes nothing observable: an entity
type whose cursor carries identity, so an inherited cursor is discarded and the
run starts from the top whichever way `fullSync` is set; or one whose paging the
source fixes, so `batchSize` is read and ignored.

`api/options.ts` evaluates the predicate across `supportedEntities` and ships the
result as `startControls` — a **sparse** map, so an entity type with no
restriction is omitted and an adapter that declares nothing serializes to `{}`.
`lib/start-controls.ts` owns both halves (`resolveStartControlMap` server-side,
`applicableStartControls` in the dashboard); a predicate that throws is treated
as *applies*, because the options route resolves every registered adapter in one
response.

**This governs what the dashboard offers, never what the API accepts.**
`POST /api/data_sync/run` keeps honouring both fields, so a client posting
`fullSync: true` still gets a `null` start cursor whatever the adapter declares.
Do not derive applicability from `persistsSharedCursor` — where a cursor is
stored and whether restarting from scratch is meaningful are independent facts,
and both belong to the adapter to state.

### Default batch size

A control that applies still needs a starting value, and **Batch size** starts at
100 for every adapter — a safe number for a source paged over HTTP, a starving
one for a batch applied across parallel workers. Which it is, only the adapter
knows:

```typescript
defaultBatchSize: (entityType) => (entityType === 'orders.backfill' ? 500 : undefined),
```

`undefined` — or no declaration — keeps core's 100. The declaration is clamped to
the `1..1000` the run API accepts, and a value that is not a positive integer
is ignored rather than fatal.

It resolves in **`lib/start-run.ts`**, not in the callers: every start path funnels
through `startDataSyncRun`, so the run route, Retry, the scheduled worker and any
provider route that enqueues a run all get the same answer, and a future start
path cannot forget to ask. `api/options.ts` ships the same values as a sparse
`defaultBatchSizes` map so the dashboard can seed its field; `lib/default-batch-size.ts`
owns both halves, and a hook that throws is treated as *not declared* for the same
reason `supportsStartControl`'s is treated as *applies*.

**A default, not a ceiling.** `batchSize` on the run request still wins, so this
sets what an operator gets when they choose nothing — never what they may choose.
The run route therefore parses `runSyncRequestSchema`, whose `batchSize` is
`.optional()`, and not the deprecated `runSyncSchema`, whose `.default(100)`
cannot tell "the operator asked for 100" from "nobody named a page size" — only
the second may be answered here. Any future start path MUST leave it undefined
rather than pass a number of its own.

Retry is the known gap: the run row does not record the page size a run used, so
a retry re-resolves the adapter's default instead of replaying an explicit value.
### Progress job description

Unless the caller passes `createProgressJob: false`, every run started through
`startDataSyncRun` (`lib/start-run.ts`) — the run route, Retry, the scheduled
worker and provider-owned routes — creates a `ProgressJob` that `ProgressTopBar`
shows to every user with `progress.view`; its Cancel works for the user who
started the run (`progress.cancel`) or anyone holding `progress.manage`. An
adapter may describe that job per entity type:

```typescript
describeProgressJob: ({ entityType }) =>
  entityType === 'orders.feed' ? { meta: { hiddenFromTopBar: true } } : undefined,
```

Use it for an entity type whose run is long-lived — a continuously running feed
never reaches 100%, so without it the top bar reads as running forever and
offers a Cancel that stops the feed. `name`, `description` and `meta` merge as
core default < adapter < the caller's own `progressJob` (meta key by key), so a
provider route that passes `progressJob.meta` still wins. The run's identity
keys in `meta` — `integrationId`, `entityType`, `direction` — are not the
adapter's to overwrite. The hook is not
consulted when the caller passes `createProgressJob: false`, and an answer that
throws or has the wrong shape is ignored with a warning — an adapter cannot make
itself unstartable over how its progress job reads.

If the sync provider needs bootstrap credentials, mappings, locales, channels, or other default sync settings after a fresh install, implement a provider-owned env preset flow:

- read env vars in the provider package
- apply them from the provider module's `setup.ts`
- expose a provider CLI command to rerun the preset outside tenant creation
- persist through normal credentials/mapping/state services instead of special-casing the provider in `data_sync`

## Run Lifecycle

`pending` → `running` → `completed` | `failed` | `cancelled`

- **Cursor persistence**: After each batch, the cursor is saved on the run row and mirrored into the shared `SyncCursor` row
- **Shared cursor opt-out**: An adapter returning `persistsSharedCursor(entityType) === false` keeps that entity type's cursor on the run row only — use it for whole-table backfills whose cursor is one run's scan state, not a durable log position. Those entity types resolve an incremental start position from the most recent run (`resolveResumeCursor`) instead of the shared row, and from `null` when that run completed
- **Resetting an opt-out**: A reset flow that deletes the shared `SyncCursor` row MUST also call `syncRunService.resetResumePosition(integrationId, entityType, direction, scope)`. An opted-out entity type has no shared row to delete, so deleting only that leaves the resume position on the last interrupted run and the next incremental run re-imports just the tail of the walk it was reset against. The call is a no-op when nothing is interrupted, so make it unconditionally
- **Retry / Resume / Run again**: three operator actions over two endpoints. **Retry** (`failed`) and **Resume** (`cancelled`) are the same request — `runs/[id]/retry` with `fromBeginning: false` — resuming from the run's committed `cursor`, or from `resolveStartCursor(...)` when it committed none. **Retry from the beginning** sends `fromBeginning: true` for a `null` start cursor; it is UI-gated on `supportsStartControl('fullSync', entityType)` while the endpoint keeps accepting the field. **Run again** (`completed`) opens the prefilled start form at `/backend/data-sync?from=<runId>` and posts `data_sync/run`. `lib/resume-point.ts` (`resolveResumePoint`) turns a run row into the one sentence both surfaces render, and never claims a start position for a run that committed no batch
- **Progress**: Linked to `ProgressJob` via `progressJobId` for `ProgressTopBar` display
- **Cancellation**: The engine polls `progressService.isCancellationRequested()` in the batch handler AND on the heartbeat tick while a batch is still in flight, aborting `StreamImportInput.signal` / `StreamExportInput.signal`. Adapters SHOULD honour the signal wherever the work is divisible (per page, per record, around a long flush) and `return` — with the `return` ABOVE the `yield`, never below it, or the engine commits a cursor for a half-applied page. Adapters that ignore the signal keep the old between-batches behavior.
- **Error reporting**: Every `level: 'error'` row the engine writes is also reported to the active telemetry backend, grouped by a `code`. A `failed` import item MAY carry `data.errorCode` (a stable `module.reason` token, never an interpolated string) alongside `data.errorMessage`; the engine ENFORCES that shape — it is a metric label, so an interpolated value would blow up cardinality and, unlike attributes, would egress unredacted — and substitutes `data_sync.item_failed` for anything else, including a missing value. A run that finishes with `failedCount > 0` additionally reports one `data_sync.run_partial_failure` summary, independent of `adapter.operationalTelemetry` — that flag decides how chatty the operational log is, never whether a failure is observable. Policy: [`error-reporting.mdx`](../../../../../apps/docs/docs/framework/runtime/error-reporting.mdx)
- **Tracing**: The engine emits one **root** span per batch (`data_sync.import.batch` / `data_sync.export.batch`) linked back to the run, covering the adapter's read *and* the engine's bookkeeping. Adapters MUST NOT hand-roll their own batch span — they cannot root it, so a multi-day run would ride on the single sampling decision taken for the request that triggered it. Inner spans an adapter creates nest under the batch span normally. The final read — the one that finds the stream drained — is traced as `data_sync.import.drain` / `data_sync.export.drain`, so N batches emit exactly N `*.batch` spans plus one `*.drain`.
- **Stream shape**: The engine drives the adapter's async iterator explicitly (`batch-stream.ts`) so the span wraps `next()`, where a generator does its real work before yielding. Closing follows the language's own `IteratorClose` rules, so `finally` blocks in an adapter generator behave exactly as under `for await`: no `return()` when the stream exhausts or `next()` throws (already closed), `return()` with its failure surfaced on an early stop, and `return()` with its failure swallowed when the engine's own handler threw (that error wins). Keep cleanup in `finally`.

## Queue Names

| Queue | Worker | Concurrency |
|---|---|---|
| `data-sync-import` | `sync-import.ts` | 5 |
| `data-sync-export` | `sync-export.ts` | 5 |
| `data-sync-scheduled` | `sync-scheduled.ts` | 3 |

## Events

| Event ID | Emitted When |
|---|---|
| `data_sync.run.started` | Sync run begins processing |
| `data_sync.run.completed` | Sync run finishes successfully (payload carries `createdCount`/`updatedCount`/`skippedCount`/`failedCount`) |
| `data_sync.run.failed` | Sync run fails |
| `data_sync.run.cancelled` | Sync run is cancelled |

## ACL Features

- `data_sync.view` — view sync runs and progress
- `data_sync.run` — trigger, cancel, retry syncs
- `data_sync.configure` — manage field mappings and schedules

## UMES Extensibility

Data sync providers can leverage the **Unified Module Extension System (UMES)** to extend platform UI and behavior.

### Available Extension Points for Sync Providers

| Extension Mechanism | Use Case | Files |
|---|---|---|
| **Widget Injection** | Inject sync status badges, mapping previews, or progress indicators into entity pages | `widgets/injection/`, `widgets/injection-table.ts` |
| **Event Subscribers** | React to sync lifecycle events (`data_sync.run.completed`, etc.) for side-effects | `subscribers/*.ts` |
| **Entity Extensions** | Link sync metadata to core entities | `data/extensions.ts` |
| **Response Enrichers** | Attach sync status or external ID data to other modules' API responses | `data/enrichers.ts` |
| **Notifications** | Emit in-app notifications on sync completion/failure | `notifications.ts`, `subscribers/` |
| **DOM Event Bridge** | Push real-time sync progress to browser (SSE) | Set `clientBroadcast: true` in event definitions |
| **Menu Injection** | Add sidebar items for provider-specific sync dashboards | via `useInjectedMenuItems` |

### Progress Delivery Contract

- `ProgressTopBar` and sync-run detail pages use `progress.job.*` SSE updates for live progress.
- Create `ProgressJob` in `run`/`retry` endpoints; start/update/complete/fail in `sync-engine`.
- The engine heartbeats (`touchJobHeartbeat`, forked-EM) on a timer for the whole life of the batch stream — while an adapter batch is being produced AND while the per-batch consumer body commits progress, refreshes coverage snapshots and writes logs — because either side can outlast the 60s stale-job sweep. Keep the `withHeartbeat` wrapper around `streamImport`/`streamExport` when touching the batch loops, and keep its interval armed once per stream rather than restarted per read. Because that interval now fires during the consumer body, where `commitBatchProgress` holds the shared `EntityManager` inside `em.begin()`/`em.commit()`, **every callback on this timer MUST use a forked EM** — both `touchJobHeartbeat` and the `isCancellationRequested` poll do. Adding a third tick callback that reads on the shared EM would interleave with that open transaction, and the tick swallows its own errors, so the damage would surface somewhere else entirely.
- On redelivery the progress counter is seeded from the progress job's own `processedCount` (`progressService.getJob`), mirroring how `committedBatches` resumes — never reset it to zero (`updateProgress` writes absolute counts) and never seed it from the run's `created/updated/skipped/failed` columns: those count emitted items, while progress counts source records (`batch.processedCount`), and adapters may emit several items per source record.
- Include `progressJob` details in run detail response.
- SSE DOM bridge forwards only events with `clientBroadcast: true`.
- `progress.job.*` events are marked `clientBroadcast: true` and must reach the browser from both web and worker processes.
- Do not add new frontend polling loops for sync progress; use one-shot fetches only for initial hydration or reconnect recovery.

### Integration Test Expectations

- Module-local integration tests go under `__integration__/`
- Use helpers from `@open-mercato/core/modules/core/__integration__/helpers/*`
- Tests must create prerequisites via API and clean up in `finally`
- Avoid hard dependency on late-phase modules; keep tests scoped to implemented contracts
