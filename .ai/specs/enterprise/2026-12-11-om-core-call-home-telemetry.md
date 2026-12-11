# OM Core Call-Home Telemetry (Usage Events, Errors, Licence Check-In)

**Date:** 2026-12-11
**Status:** Draft — design only; default-on rollout gated on the privacy rules (see [Privacy](#privacy-blocked-on-the-privacy-rules-draft))
**Edition:** Mixed — OSS client package in this monorepo; licence-compliance view and ingestion live in the internal Telemetry system (`telemetry` repo)
**Supersedes:** [`2026-06-04-usage-telemetry-phone-home.md`](2026-06-04-usage-telemetry-phone-home.md) (never implemented)
**Related:** [`../2026-04-29-telemetry-and-otel.md`](../2026-04-29-telemetry-and-otel.md) (operator-owned OTLP observability — a different feature, see [Naming](#naming-two-different-telemetries))

## TLDR

- Every Open Mercato install sends **call-home telemetry** to the existing internal Telemetry system (`https://stats.openmercatocloud.com`): one **instance check-in** at start and once a day, plus **error reports** from the backend and the browser.
- It is **on by default (opt-out)**, Strapi-style: `OM_TELEMETRY_DISABLED=true`, `"openMercato": { "telemetryDisabled": true }` in the app's `package.json`, `DO_NOT_TRACK=1`, or `yarn mercato telemetry disable`. A notice on first run says so and how to turn it off.
- The check-in carries the instance's **app URL (`APP_URL`)**, and the Telemetry side records the **observed source IP**. Together with the enabled enterprise modules and an optional `OM_LICENSE_KEY`, this powers a Telemetry dashboard view of **instances using enterprise features without a valid licence**.
- The client is a new OSS package `@open-mercato/call-home` (module `call_home`). It never runs on the request path, never awaits the network from user traffic, and every failure is swallowed.
- Telemetry gets one new ingestion route (`POST /track/instance`) and D1 tables for instances; errors reuse the existing `POST /track/error`. OM Core is registered as its own Telemetry **service**.
- Privacy policy text and retention periods are placeholders pending the privacy-rules draft agreed with Piotr. Shipping the **default-on** switch is blocked on it; everything else can be built behind the default-off flag first.

## Overview

Piotr Karwatka asked on 2026-11-24 for basic call-home telemetry in OM Core, sent to the existing Telemetry system (ingestion, API, dashboard). On 2026-12-11 the team decided that anonymous data alone cannot support licence checks, so the instance URL and IP are sent too.

The June spec designed a counts-only daily beacon to a central Open Mercato instance in a separate commercial repo. Two things changed since: the target is now the existing Cloudflare-based Telemetry system (not a new OM instance), and the default flipped from opt-in to opt-out. This spec keeps the June spec's load-bearing ideas (aggregate counts only, daily worker, fail-open sender, enablement precedence, stable install id) and replaces its transport, naming and data model.

### What changed versus the June spec

| Topic | June spec | This spec | Why |
|-------|-----------|-----------|-----|
| Receiver | New central OM instance, `POST /api/telemetry/report` | Existing Telemetry system, `POST /track/instance` + `POST /track/error` | Reuse the running system, its dashboard and error grouping |
| Default | Off unless `OM_ENABLE_TELEMETRY=true` or `OM_LICENSE_KEY` | **On** unless opted out | Product decision (Strapi model) |
| Package / module | `@open-mercato/telemetry-client`, module `telemetry` | `@open-mercato/call-home`, module `call_home` | Module id `telemetry` and `/api/telemetry/*` are already owned by `@open-mercato/telemetry` (OTLP) |
| IP | Client hint + observed | Observed only (`cf-connecting-ip`) | A hint adds nothing for licence checks and can be forged |
| Timeout | 100 ms total | 3 s, background only | Isolation comes from being off the request path; 100 ms to a Cloudflare edge fails often on cold TLS and would lose most reports |
| Errors | Not covered | Backend sink on the shared error funnel + browser boundary | New requirement |
| `OM_ENABLE_TELEMETRY` | Enables OSS mode | Retired (never shipped); `=false` honoured as an opt-out alias | Default is on now |

## Problem Statement

- OM has no signal about how many installs exist, which versions and modules they run, or how they fail in the field. Roadmap and support work is guesswork.
- Enterprise modules ship in the same distribution and are switched on with `OM_ENABLE_ENTERPRISE_MODULES=true`. Nothing tells us when they run without a licence.
- Errors in self-hosted installs are invisible to the core team unless an operator files an issue. The existing OTLP pipeline (`TELEMETRY_BACKEND`) sends errors only to the **operator's** backend, and is off by default.
- Any call-home must be impossible to notice in latency, must not leak customer data, and must be easy to switch off.

## Naming: two different telemetries

| | Call-home telemetry (this spec) | Observability telemetry (existing) |
|--|--|--|
| Who receives it | Open Mercato team (Telemetry system) | The operator's own OTLP backend |
| Default | On (opt-out) | Off (`TELEMETRY_BACKEND` unset) |
| Package / module | `@open-mercato/call-home` / `call_home` | `@open-mercato/telemetry` / `telemetry` |
| Env prefix | `OM_TELEMETRY_*` | `TELEMETRY_*`, `OTEL_*` |
| Docs | "Usage telemetry" page | "OTLP Telemetry Deployment" page |

The two are independent. Disabling one never changes the other. Docs and log lines always say "usage telemetry" for this feature.

## Proposed Solution

### Operating modes

| Mode | When | Sent |
|------|------|------|
| `enterprise` | Not opted out and `OM_LICENSE_KEY` set | Check-ins with the licence key, errors |
| `community` | Not opted out, no licence key | Check-ins without a licence key, errors |
| `disabled` | Any opt-out source is set, or the environment is CI/test | Nothing. No network calls at all |

"Enterprise features in use" is not a mode. It is a field (`enterpriseModules`) of every check-in, so an install in `community` mode with enterprise modules enabled is exactly the case the licence view lists.

### Enablement resolution (first match wins)

1. `OM_TELEMETRY_DISABLED` is truthy → `disabled` (source `env`). This is **the** kill switch. There is no second one.
2. `DO_NOT_TRACK` is truthy (`1`/`true`) → `disabled` (source `do_not_track`).
3. `OM_ENABLE_TELEMETRY` is explicitly falsy (`false`/`0`/`no`) → `disabled` (source `legacy_env`), with a one-time `warn` that the variable is retired and `OM_TELEMETRY_DISABLED=true` replaces it. Truthy values are ignored.
4. App `package.json` has `openMercato.telemetryDisabled === true` → `disabled` (source `package_json`).
5. `CI` is truthy or `NODE_ENV === 'test'` → `disabled` (source `ci`). Keeps test runs and pipelines out of the data.
6. `OM_LICENSE_KEY` set → `enterprise`.
7. Otherwise → `community`.

Booleans are parsed with `parseBooleanWithDefault` from `@open-mercato/shared/lib/boolean`. The resolution is a pure function `resolveCallHomeState(env, packageJson)` so the CLI, the app and tests share it.

The licence key does **not** override an opt-out. A licensed install that opts out simply stops checking in; the licence terms (not code) decide whether that is allowed, and the Telemetry view shows licensed installs that went silent (see Open Question 2).

### Final names

| Kind | Name | Notes |
|------|------|-------|
| Kill switch env var | `OM_TELEMETRY_DISABLED=true` | Matches the brief and the June spec's kill switch |
| Standard opt-out | `DO_NOT_TRACK=1` | Honoured as a courtesy (consoledonottrack.com convention) |
| Retired | `OM_ENABLE_TELEMETRY` | Only `=false` has an effect (opt-out alias). Listed in the upgrade note |
| Config key | `package.json` → `"openMercato": { "telemetryDisabled": true }` | App root `package.json`; Strapi uses a top-level `telemetryDisabled`, namespacing avoids clashes. Read once at boot. `package.json` is copied into the Docker images (`Dockerfile` lines 50/90), so it works in containers |
| CLI | `yarn mercato telemetry status \| disable \| enable \| preview` | `disable`/`enable` edit the `package.json` key; `status` prints the resolved mode and its source; `preview` prints the exact check-in JSON without sending it |
| Endpoint override | `OM_TELEMETRY_ENDPOINT` | Default `https://stats.openmercatocloud.com`. Must be `https://` (loopback `http://` allowed for local testing) |
| Timeout | `OM_TELEMETRY_TIMEOUT_MS` | Default `3000`, clamped to 500–10000 |
| Licence key | `OM_LICENSE_KEY` | Unchanged from the June spec |
| Telemetry service id | Constant `OM_CORE_TELEMETRY_SERVICE_ID` in the package | The UUIDv7 of the "OM Core" service; `OM_TELEMETRY_SERVICE_ID` overrides it for staging |

Dropped from the June spec: `OM_TELEMETRY_INTERVAL_HOURS` (fixed at daily), `OM_TELEMETRY_INSTANCE_URL` (the app URL is the point; an override would defeat licence checks), `OM_TELEMETRY_IP_HINT`.

### App URL

The env var is **`APP_URL`** (`apps/mercato/.env.example`, "Public URL used in emails and onboarding flows"). It is the one `getSecurityEmailBaseUrl` in `packages/shared/src/lib/url.ts` requires in production. Fallback: `NEXT_PUBLIC_APP_URL`. Note that `getAppBaseUrl(req)` prefers `NEXT_PUBLIC_APP_URL` first; call-home deliberately prefers the server-side `APP_URL` because it has no request and must match what production requires.

The value is normalised the same way as `normalizeBaseUrl` (no query, no hash, no trailing slash). A missing or unparsable value is sent as `null`; the Telemetry side then relies on the IP alone.

### First-run notice

Shown wherever a human first meets the install:

1. **`create-mercato-app`** prints a short block after scaffolding (what is sent, how to disable, docs link).
2. **`yarn mercato init` / `yarn setup`** adds the same block to the init summary (`packages/cli/src/lib/init-summary.ts`).
3. **App runtime:** on the first start of an install (no `call_home.notice_shown_at` instance config), the web process logs one `info` line through `createLogger('call_home')`: `Usage telemetry is on. It sends version, enabled modules, counts, errors, APP_URL and this server's IP to Open Mercato. Disable with OM_TELEMETRY_DISABLED=true. Details: <docs URL>`. It then stores `notice_shown_at`. Later starts log the resolved mode at `debug` only.
4. The **first check-in is delayed** until at least 10 minutes after the notice, so an operator who reads it and opts out right away sends nothing.

Strings for 1–2 go through the CLI i18n (`packages/cli/src/i18n`); the runtime log line is an operator log, not UI.

### Docs section

New page `apps/docs/docs/framework/runtime/usage-telemetry.mdx` ("Usage telemetry"), linked from the installation guide, the README and the OTLP page ("not to be confused with"). It lists: every field sent, with an example payload (the output of `telemetry preview`); when it is sent; the IP and URL and why; how to opt out (all four ways); what is never sent; retention (placeholder until the privacy rules land); the privacy policy link (placeholder). `apps/mercato/.env.example` and the create-app template get a commented `# OM_TELEMETRY_DISABLED=true` block (template sync per `create-app` AGENTS.md).

## Architecture

```
┌──────────────────── Open Mercato install ─────────────────────────────────┐
│ web process                         worker process                        │
│  ├ boot: resolve state, notice      ├ queue `call-home` (daily schedule)   │
│  ├ start check-in (delayed, once)   │   └ CheckinWorker → collect → send   │
│  ├ error sink ◄─ reportTelemetryError (shared funnel, 176 call sites)      │
│  ├ POST /api/call_home/browser-errors ◄─ browser error boundaries          │
│  └ ErrorOutbox (memory, bounded) ─► sender (3 s, fail-open)                │
└────────────────────────────┬──────────────────────────────────────────────┘
                             │ HTTPS, fire-and-forget
┌────────────────────────────▼──── Telemetry (Cloudflare) ──────────────────┐
│ apps/ingest                                                               │
│  POST /track/instance (new) → validate → rate limit → observed IP         │
│     → licence lookup → upsert om_instances → append om_instance_checkins  │
│     → Analytics Engine points (om_instance_checkin, om_module_enabled…)   │
│  POST /track/error (existing) → queue → error_groups / error_reports      │
│ apps/panel: /om/instances "Licence compliance" page                        │
│ apps/api: cron pruning per retention (placeholder values)                  │
└───────────────────────────────────────────────────────────────────────────┘
```

### Package layout (`packages/call-home`, OSS)

A dedicated package, not part of `@open-mercato/telemetry`: that package must stay default-unloaded (its AGENTS.md), while call-home is on by default and must not pull in the OTel SDK. The package registers one auto-discovered module, `call_home`, enabled in `apps/mercato/src/modules.ts` and the create-app template.

| File | Purpose |
|------|---------|
| `src/lib/state.ts` | `resolveCallHomeState(env, pkg)` — the precedence above |
| `src/lib/install-id.ts` | Read/create `call_home.install_id` (instance-scope `moduleConfigService`) |
| `src/lib/collect.ts` | Build `InstanceCheckin`: version, modules, enterprise modules, counts, usage probes, each budgeted and fail-soft |
| `src/lib/sender.ts` | `postJson(path, body)` with `AbortController`, timeout, fail-open, no throw |
| `src/lib/error-sink.ts` | Shared-funnel reporter + `ErrorOutbox` |
| `src/lib/schemas.ts` | zod schemas for `InstanceCheckin`, `OmErrorReport`, browser error body |
| `src/lib/usage-probes.ts` | `registerCallHomeUsageProbe(id, probe)` registry on `globalThis` |
| `src/modules/call_home/setup.ts` | Registers the system-scope daily schedule with `schedulerService.register` (idempotent upsert, jittered minute) |
| `src/modules/call_home/workers/checkin.ts` | Daily check-in worker, queue `call-home` |
| `src/modules/call_home/api/post/browser-errors.ts` | Same-origin browser error intake (exports `openApi`) |
| `src/modules/call_home/cli.ts` | `telemetry status/disable/enable/preview` |
| `src/modules/call_home/bootstrap` hook | Notice + delayed start check-in + register error sink |

### Event catalogue

The Telemetry event model is one name + seven low-cardinality dimensions + one number per data point, with no free-form properties. OM therefore sends **one** structured check-in per occasion to a new route, and the Telemetry ingest worker fans it out into Analytics Engine points. The table lists both the OM occasion and the resulting Telemetry data points.

| OM occasion | When | Telemetry data points (event · label · value) |
|-------------|------|-----------------------------------------------|
| Instance start | Each web process start, ≥10 min after first-run notice, at most once per 6 h per install (dedup via cache key `call_home:start:<installId>`) | `om_instance_started` · `web` · 1 |
| Daily report | Scheduler, daily at a random minute fixed per install (`hash(installId) % 1440`) | `om_instance_checkin` · `daily` · 1 |
| Version | Every check-in | `version` dimension on every point (`APP_VERSION` from `@open-mercato/shared/lib/version`) |
| Enabled modules | Every check-in | `om_module_enabled` · `<moduleId>` · 1, one per enabled module |
| Enterprise feature use | Every check-in | `om_enterprise_module_enabled` · `<moduleId>` · 1 per enabled enterprise module; `om_enterprise_feature_used` · `<probeId>` · count per usage probe (e.g. `sso.logins_24h`, `agent_orchestrator.runs_24h`, `record_locks.active`) |
| Aggregated counters | Daily check-in | `om_usage_count` · `users`/`organizations`/`tenants`/`customers`/`sales_orders`/`catalog_products` · count |
| Error | On occurrence (outboxed) | `POST /track/error` (existing error groups), not an AE point |

Dimension mapping for every AE point: `service` = OM Core service id, `version` = app version, `platform` = mode (`community`/`enterprise`), `runtime` = `production`/`development` (from `NODE_ENV`), `indexKey` = `installId`, `label` as in the table. Only the "Licence compliance" view needs URL/IP, and those live in D1, not in Analytics Engine.

Event names are registered as **accepted** for the OM Core service once (Telemetry rejects seeding names in migrations; an admin accepts them in the panel, or the Phase 2 deploy script calls the registry API).

**Enterprise module detection:** a module is "enterprise" when its package name is `@open-mercato/enterprise` or starts with `@open-mercato/enterprise-`. The list is derived from the module registry at runtime, not hard-coded, so new enterprise modules are covered automatically.

**Usage probes:** enterprise modules may register a probe from their `di.ts`: `registerCallHomeUsageProbe('sso.logins_24h', async (container) => number)`. Probes run only in the daily worker, each with a 2 s timeout; a failure reports `null` and is skipped. Probes must return a single `COUNT`-style number. Probes are optional: without any, "enterprise feature use" still means "enterprise module enabled", which is what the licence view needs. Phase 4 adds probes for SSO, agent orchestrator, record locks, backups and security.

### Payload schemas

#### `InstanceCheckin` → `POST {endpoint}/track/instance`

```ts
const instanceCheckinSchema = z.object({
  schemaVersion: z.literal(1),
  service: z.string().uuid(),                      // OM Core service id
  installId: z.string().uuid(),                    // stable, random v4, instance config
  instanceToken: z.string().max(128).optional(),   // returned by the first check-in
  reason: z.enum(['start', 'daily']),
  sentAt: z.string().datetime(),
  mode: z.enum(['community', 'enterprise']),
  licenseKey: z.string().max(512).optional(),      // enterprise mode only, TLS only
  appUrl: z.string().url().max(512).nullable(),    // APP_URL, normalised
  version: z.string().max(64),
  environment: z.enum(['production', 'development']),
  runtime: z.object({
    node: z.string().max(32),                      // process.version
    os: z.string().max(32),                        // process.platform
    container: z.boolean(),                        // /.dockerenv or cgroup hint
  }),
  enabledModules: z.array(z.string().max(64)).max(300),
  enterpriseModules: z.array(z.string().max(64)).max(100),
  enterpriseFlags: z.array(z.string().max(64)).max(50), // OM_ENABLE_ENTERPRISE_MODULES* set to true, names only
  usage: z.record(z.string().max(64), z.number().int().nonnegative().nullable()).optional(), // probes, daily only
  counts: z.object({
    users: z.number().int().nonnegative().nullable(),
    organizations: z.number().int().nonnegative().nullable(),
    tenants: z.number().int().nonnegative().nullable(),
    customers: z.number().int().nonnegative().nullable(),
    salesOrders: z.number().int().nonnegative().nullable(),
    catalogProducts: z.number().int().nonnegative().nullable(),
  }).optional(),                                   // daily only
  errorsDropped: z.number().int().nonnegative().optional(), // outbox overflow since last check-in
})
```

No IP field: the server records the source IP. No tenant/organisation ids, names, emails, hostnames other than `appUrl`, or row contents. Counts are global `COUNT(*)` totals across tenants, each query with a 2 s timeout and `null` on failure, exactly as in the June spec.

Response: `202 { success: true, instanceToken?: string }`. The client stores a returned `instanceToken` in instance config `call_home.instance_token` and sends it from then on.

#### `OmErrorReport` → `POST {endpoint}/track/error` (existing route, existing schema)

| Telemetry field | Source in OM |
|-----------------|--------------|
| `service` | OM Core service id |
| `version` | app version |
| `platform` | mode |
| `runtime` | `server` or `browser` |
| `occurredAt` | time of `reportTelemetryError` / boundary catch |
| `fingerprint` | `sha256(code)` when the funnel call carried a `code` (`module.reason`); omitted otherwise so Telemetry groups by type + top stack frames |
| `error.type` | serialized error `name` |
| `error.message` | message after `redactMessage` (below), ≤2048 |
| `error.code` | the `groupableCode` value when present |
| `error.stack` | stack with absolute paths cut to the package-relative part (`…/node_modules/@open-mercato/core/dist/x.js` → `@open-mercato/core/dist/x.js`), ≤16 KB |
| `user.id` | `installId` (lets Telemetry count affected installs; it is the instance, not a person) |
| `user.subscription` | mode |
| `context` | `{ module, environment, enterpriseModules: <count>, route?: <route template, never the concrete path> }` |

`redactMessage` replaces emails, UUIDs, long digit runs, URLs' query strings and anything that looks like a token with placeholders, then truncates. The existing `serializeError` already drops arbitrary thrown-object properties.

#### Browser error body → `POST /api/call_home/browser-errors` (same origin)

```ts
z.object({
  name: z.string().max(128),
  message: z.string().max(2048),
  stack: z.string().max(16384).optional(),
  digest: z.string().max(128).optional(),   // Next.js error digest
  boundary: z.enum(['global', 'backend', 'portal', 'frontend']),
  route: z.string().max(256).optional(),    // route template, built client-side from the matched page id
})
```

The route returns `204` always (also when disabled), is rate limited per IP with the existing rate-limit helper (`RATE_LIMIT_CALL_HOME_BROWSER_ERRORS_POINTS=10` per 60 s), needs no auth (public frontend and portal pages crash too), and hands the body to the same `ErrorOutbox` with `runtime: 'browser'`. The browser never talks to Telemetry directly: Telemetry ingest has no CORS, and this keeps the endpoint and the opt-out decision server-side.

### Backend error capture

`reportTelemetryError` in `@open-mercato/shared/lib/telemetry/runtime` already fans out to every reporter registered with `registerTelemetryErrorReporter`, whether or not the OTLP runtime is loaded. The `call_home` bootstrap registers one reporter when the state is not `disabled`. Nothing changes at the 176 existing call sites, and the "a catch that records an error MUST reach `reportError`" rule now feeds call-home too.

The reporter is synchronous and only enqueues into `ErrorOutbox`; it never awaits:

- In-memory ring buffer, max 200 entries per process.
- Same fingerprint (code, or type + first stack frame) is kept at most once per 10 minutes per process; repeats increment a local counter sent as `context.repeats` with the next report of that group.
- A flusher (unref'd `setInterval`, every 5 s) sends up to 10 reports, sequentially, each with the sender's timeout. On failure, the report is retried once on the next tick, then dropped.
- Overflow and drops are counted and sent as `errorsDropped` on the next check-in, so loss is visible on the Telemetry side.

Why this is not the "sampling in `reportError`" the telemetry AGENTS.md forbids: the funnel itself is untouched and still emits every error to logs, metrics and the operator's backend. The outbox is a downstream sink with a bounded network budget, and its drops are counted and reported, which is the "drop where it is visible" principle that rule protects.

Errors from the worker process and CLI commands go through the same funnel. Errors during process shutdown are flushed best-effort with the existing `flush-before-exit` hook (max 1 s), never delaying exit beyond that.

### Frontend error boundary

- `apps/mercato/src/app/global-error.tsx` already catches root errors. It gains a call to `reportClientError(error, 'global')` from `@open-mercato/call-home/browser` next to the existing `reportDevRuntimeError`.
- A new `CallHomeErrorBoundary` React component (`@open-mercato/call-home/browser`) wraps the backend shell and the portal shell (`packages/ui` layout wiring, one line each) so a crashing page is reported even when the layout survives. It renders `children` unchanged and re-throws to the existing boundary; it reports, it does not replace UI.
- `window` `error` and `unhandledrejection` listeners are **not** added in v1 (noise from extensions and third-party scripts). See Open Question 7.
- `reportClientError` uses `navigator.sendBeacon` (fallback `fetch` with `keepalive`), skips `isNetworkError` errors (offline, chunk loads), and is a no-op when the server-rendered config flag `callHomeBrowserErrors` is false. The flag comes from the layout's server component, so a disabled install ships no reporting at all. The `/browser` entry is env-free and client-safe, mirroring `@open-mercato/telemetry/browser`.

### Never blocking the app

1. Nothing runs during request handling except the synchronous outbox push (O(1), no I/O).
2. The start check-in is scheduled with an unref'd timer after boot; boot never waits for it.
3. The daily check-in runs in the queue worker. The worker always completes successfully; send failures are logged at `debug` and recorded in `call_home.last_status`. No job retries: a missed day is a missed data point.
4. Every outbound call uses one `AbortController` with `OM_TELEMETRY_TIMEOUT_MS`; DNS, connect, TLS and response all fit in it.
5. Any error inside call-home is caught at the call-home boundary and never reaches `reportTelemetryError` (no recursion).
6. When disabled, the module registers nothing: no schedule, no reporter, no timers. The browser intake route returns `204` immediately.
7. Telemetry ingestion answers `202` before doing work (`waitUntil`), so response time does not depend on D1.

### Batching and retry summary

| Stream | Batching | Retry |
|--------|----------|-------|
| Check-in | One request carries modules, counts and usage; Telemetry fans out | None. Next start/day sends a fresh one |
| Errors | Outbox, 10 per 5 s tick, dedup per fingerprint per 10 min | Once, then dropped and counted |
| Browser errors | One beacon per error, rate limited at the OM route, then outbox | Outbox rules |

Telemetry ingest has no batch endpoint and no `Content-Encoding` support. One check-in per day per install plus a few errors does not justify adding one.

## Telemetry side

Work in the `telemetry` repo (Hono on Cloudflare Workers, D1 via Drizzle, Analytics Engine, Queues). It follows that repo's AGENTS.md; paths below are relative to it.

### OM Core as a service

A new service "OM Core" with a fixed UUIDv7, seeded by a migration the way `0010_service_ids.sql` seeds the system's own service. A fixed id lets OM ship it as a constant. Members: the OM core team as `service_admin`; licence-view access is a separate role (below).

### New ingestion route `POST /track/instance`

In `apps/ingest/src/ingestApp.ts`, DTO `apps/ingest/src/dto/instance.dto.ts` mirroring `instanceCheckinSchema`.

1. Validate (zod, `400` on a bad body, like the other routes). Reject unknown service ids silently with `202`, like `/track/:event`.
2. **Rate limit** with a Workers Rate Limiting binding: per source IP 30 req/min and per `installId` 20 req/hour. Over the limit → `202` and drop (never tell the sender), counted in the wide-event log.
3. **Observed IP** = `cf-connecting-ip`. When the request comes through `apps/ingest-proxy`, use the last `X-Forwarded-For` hop the proxy appended, and only for requests authenticated as coming from the proxy (service binding or shared header secret). Also keep `cf.country` and `cf.asOrganization`.
4. **Licence lookup**: hash the key (`sha256(pepper + key)`, pepper is a Worker secret) and look it up in `om_licences`. Status: `valid`, `expired`, `revoked`, `unknown` (key not found), `missing` (no key).
5. **Instance token**: first check-in for an `installId` creates the row and returns a random `instanceToken` (stored hashed). Later check-ins for that `installId` without the right token update `last_seen_at` only and are flagged `token_mismatch`; they do not overwrite URL/licence fields. This stops anyone with a guessed `installId` from rewriting another install's record.
6. Upsert `om_instances`, append `om_instance_checkins`, then (`waitUntil`) write the AE points listed in the event catalogue.
7. Respond `202 { success: true, instanceToken? }`.

`/track/error` stays as is. It gets the same per-IP rate limiting for the OM Core service, because it has none today.

### Data model (D1, Drizzle, `packages/core/src/schema.ts` + migration)

`om_instances`
- `install_id` text PK
- `service_id` text
- `instance_token_hash` text
- `mode` text (`community`/`enterprise`)
- `app_url` text null, `app_host` text null (lower-cased host, indexed)
- `last_ip` text, `last_country` text null, `last_as_org` text null
- `licence_key_hash` text null, `licence_status` text
- `version` text, `environment` text
- `enabled_modules` text (JSON array), `enterprise_modules` text (JSON array), `enterprise_module_count` integer (indexed)
- `last_usage` text (JSON), `last_counts` text (JSON)
- `first_seen_at`, `last_seen_at`, `last_daily_at` timestamps
- `review_state` text (`open`/`contacted`/`ignored`/`resolved`), `review_note` text null, `reviewed_by`, `reviewed_at`
- `token_mismatch_count` integer

`om_instance_checkins` (append-only history; retention placeholder)
- `id` text PK (UUIDv7), `install_id` text (indexed), `reason`, `observed_ip`, `app_url`, `licence_status`, `version`, `enterprise_modules` (JSON), `received_at`

`om_instance_ips` (distinct IPs/URLs per install, for "same IP, many installs" checks)
- `install_id`, `ip`, `app_host`, `first_seen_at`, `last_seen_at`, PK (`install_id`, `ip`, `app_host`)

`om_licences`
- `key_hash` text PK, `customer_name` text, `status`, `valid_from`, `valid_until`, `max_instances` integer null, `notes`, timestamps
- Filled by an admin import (CSV upload page or `POST /om/licences` in `apps/api`, admin role only). Raw keys are never stored.

Raw IPs and URLs live **only** in these D1 tables. They are never written to Analytics Engine dimensions or to error reports.

### Dashboard: "Licence compliance" (`/om/instances`)

A new panel page (`apps/panel/src/web/pages/OmInstances.tsx`, route in `App.tsx`, data route in `apps/api` exposed through the `DataApi` entrypoint, access in `src/worker/roles.ts`).

- Default filter: `enterprise_module_count > 0 AND licence_status != 'valid' AND environment = 'production' AND last_seen_at > now - 30d`.
- Columns: app URL (host + full URL), last IP, country / AS org, licence status, enterprise modules, version, first seen, last seen, check-ins in 30 days, review state.
- Filters: licence status, enterprise module, environment, host contains, IP, review state, "localhost/private URL" toggle (hidden by default: `localhost`, `*.local`, RFC 1918 hosts).
- Grouping toggle: by app host (one customer often runs several installs) and by IP.
- Row actions: set review state + note (audited via the existing `deleted_data`-style history table pattern or a new `om_instance_reviews`).
- CSV export.
- Second tab "Licensed but silent": `licence_status = 'valid'` installs with no check-in for 7+ days, and licences whose distinct active installs exceed `max_instances`.
- Access: a new role `licence_viewer`, granted per account by an admin; not implied by `service_viewer`, because the page shows IPs and URLs.

The existing service dashboard for OM Core gets standard widgets from the AE points (installs per version, module adoption, errors), which need no new code beyond the event names.

### Ingestion auth and anti-spam

Telemetry ingestion has no client auth, and an OSS client cannot hold a secret, so a shared ingest key would only be obfuscation. The design relies on:

| Threat | Control |
|--------|---------|
| Flooding | Per-IP and per-install rate limits (new), existing pending-event cap, existing 10 samples/group/min error cap |
| Overwriting another install's record | `instanceToken` binding (first writer wins; mismatches flagged) |
| Fake licence keys | Keys only count as `valid` when their hash is in `om_licences` |
| Forged URLs (framing a third party as unlicensed) | URL is evidence, not proof. The view shows observed IP + AS org next to it, and review states exist so nobody acts on one check-in. Optional URL ownership check: Open Question 5 |
| Garbage values | zod bounds, array caps, URL must parse, `installId` must be a UUID |
| Bot/scanner noise | Unknown service ids dropped; `excluded_keys` can exclude an `installId` |

### Retention (placeholders)

| Data | Proposed default | Final value |
|------|------------------|-------------|
| `om_instance_checkins` (IP + URL history) | 12 months | `[[PRIVACY-RULES §Retention: check-in history]]` |
| `om_instances.last_ip`, `app_url` | While the install keeps checking in; cleared 12 months after `last_seen_at` | `[[PRIVACY-RULES §Retention: instance identity]]` |
| `om_instance_ips` | 12 months after `last_seen_at` | `[[PRIVACY-RULES §Retention: IP history]]` |
| Error reports | 30 days (existing `ERROR_RETENTION_DAYS`) | `[[PRIVACY-RULES §Retention: errors]]` |
| AE points | 90 days (platform), `daily_metrics` rollup forever (contains no IP/URL) | unchanged |
| `om_licences` | Contract lifetime + `[[PRIVACY-RULES]]` | `[[PRIVACY-RULES §Retention: licences]]` |

Pruning runs in the existing daily cron in `apps/api/src/index.ts`, with the periods as Worker vars so the privacy decision does not need a code change.

## Privacy (blocked on the privacy-rules draft)

The privacy rules are being drafted separately and agreed with Piotr. This spec does not define policy text or retention; it marks the places that depend on it.

Placeholders used in this spec and the docs page:
- `[[PRIVACY-RULES §Policy text]]` — the docs page section "Usage telemetry and your privacy" and the privacy policy wording.
- `[[PRIVACY-RULES §Legal basis]]` — legitimate interest vs. contract for IP/URL in community mode and enterprise mode.
- `[[PRIVACY-RULES §Retention: …]]` — the values in the retention table.
- `[[PRIVACY-RULES §Processor]]` — Cloudflare as processor, EU jurisdiction for D1/R2.

**Blocked on the privacy rules:**
1. Flipping the default to on (Phase 6). Until then, the client ships default **off** behind the internal constant `CALL_HOME_DEFAULT_ENABLED = false`, and only installs that set `OM_TELEMETRY_ENABLED_PREVIEW=true` (internal testing, undocumented) send anything.
2. Sending IP and URL from **community** installs. The brief's GDPR question: an IP of a self-hosted server can be personal data (e.g. a sole trader's home server). Enterprise installs are covered by the licence agreement; community installs need the policy update.
3. The docs page privacy section and the README/first-run notice wording.
4. Retention values and the pruning job's settings.
5. Whether error messages may be sent at all, or only type + code + stack (the redaction above is the fallback if messages are allowed).
6. Access rules for the licence view (who may see IPs/URLs) and how long review notes are kept.

Not blocked: Telemetry service setup, the `/track/instance` route, D1 schema, the OM client package, opt-out mechanics, CLI, docs skeleton, errors pipeline, all tested end to end against a staging Telemetry service.

## API Contracts

| Route | Owner | Method | Auth | Request | Response |
|-------|-------|--------|------|---------|----------|
| `/api/call_home/browser-errors` | OM `call_home` | POST | None (public), IP rate limited | Browser error body | `204` |
| `/track/instance` | Telemetry ingest | POST | None; `instanceToken` binding | `InstanceCheckin` | `202 {success, instanceToken?}`, `400` |
| `/track/error` | Telemetry ingest (existing) | POST | None | Existing schema | `202 {success, requestId, fingerprint}`, `400` |
| `/om/instances` (data route) | Telemetry api/panel | GET | Panel session, `licence_viewer` | filters, page | instance rows |
| `/om/instances/:installId/review` | Telemetry api/panel | PATCH | `licence_viewer` | `{ reviewState, note }` | updated row |
| `/om/licences` | Telemetry api | POST | admin | CSV/JSON of keys | import summary |

The OM route exports `openApi`. `InstanceCheckin` is a new STABLE wire contract: changes are additive and nullable, and `schemaVersion` bumps only for breaking changes the server must branch on.

## Data Models (OM side)

No new entities and no migration. Instance-scope `moduleConfigService` values (DB-backed, shared by web and worker, survive container restarts):

| Key (`call_home.*`) | Value |
|---------------------|-------|
| `install_id` | UUID v4, created on first resolve |
| `instance_token` | From the first check-in response |
| `notice_shown_at` | ISO timestamp |
| `last_checkin_at`, `last_status` | Diagnostics shown by `telemetry status` |

A fresh database (e.g. `yarn reinstall`) creates a new `installId`. That is correct: it is a new install.

## Configuration and env summary (`apps/mercato/.env.example`, template)

```dotenv
# Usage telemetry (call-home) — on by default. Sends version, enabled modules,
# aggregate counts, errors, APP_URL and the server IP to Open Mercato.
# Docs: https://docs.openmercato.com/framework/runtime/usage-telemetry
# OM_TELEMETRY_DISABLED=true
# OM_TELEMETRY_ENDPOINT=https://stats.openmercatocloud.com
# OM_TELEMETRY_TIMEOUT_MS=3000
# OM_LICENSE_KEY=
```

## Implementation Plan

Phases 1 and 2 can run in parallel once this contract is accepted. Each phase is shippable on its own; nothing sends data by default before Phase 6.

### Phase 0: Privacy rules (owner: Piotr + Patryk, outside code)
1. Agree the privacy-rules draft: legal basis, policy text, retention values, error-message policy, licence-view access.
2. Replace every `[[PRIVACY-RULES …]]` placeholder in this spec (changelog entry).

### Phase 1: OM client foundation and opt-out (OM repo)
1. Scaffold `packages/call-home` (package.json, tsconfig, build, AGENTS.md, README) and module `call_home`; enable it in `apps/mercato/src/modules.ts` and the create-app template; `yarn generate`.
2. `resolveCallHomeState` with unit tests for every precedence branch, including `OM_ENABLE_TELEMETRY=false`, `DO_NOT_TRACK`, `package.json`, CI.
3. `install-id.ts` on instance-scope `moduleConfigService`.
4. CLI `telemetry status|disable|enable|preview`.
5. First-run notice in create-app, `mercato init` summary and runtime log; `.env.example` + template block; upgrade-notes fragment (`OM_ENABLE_TELEMETRY` retired, new opt-out).
6. Docs page skeleton with placeholders.
7. `CALL_HOME_DEFAULT_ENABLED = false` gate.

### Phase 2: Telemetry ingestion (telemetry repo)
1. Migration: OM Core service (fixed UUIDv7), `om_instances`, `om_instance_checkins`, `om_instance_ips`, `om_licences`.
2. `POST /track/instance`: DTO, rate limiting binding, observed IP (+ proxy handling), licence lookup, instance token, upsert, AE fan-out via `waitUntil`.
3. Per-IP rate limit on `/track/error` for the OM Core service.
4. Accept the OM event names in the registry for the OM Core service.
5. Pruning in the daily cron with retention vars (placeholder defaults).
6. Tests with the repo's Miniflare harness.

### Phase 3: Check-ins (OM repo)
1. `collect.ts`: version, enabled modules, enterprise modules (package-name rule), enterprise flags, counts with per-query timeout.
2. `sender.ts`: HTTPS check, timeout, fail-open.
3. Start check-in from the bootstrap hook (delayed, deduped); daily schedule in `setup.ts` + `workers/checkin.ts`.
4. Store `instance_token`, `last_status`.
5. Unit tests for collection (no PII fields, `null` on failure) and sender (timeout, non-2xx, network error → no throw).

### Phase 4: Errors and enterprise usage probes (OM repo)
1. `error-sink.ts` on `registerTelemetryErrorReporter`, `ErrorOutbox`, `redactMessage`, stack path trimming, shutdown flush.
2. `/api/call_home/browser-errors` route with rate limit and `openApi`.
3. `@open-mercato/call-home/browser`: `reportClientError`, `CallHomeErrorBoundary`; wire into `global-error.tsx`, backend and portal shells; template sync.
4. `registerCallHomeUsageProbe` + probes in SSO, agent orchestrator, record locks, backups, security (one line each in their `di.ts`, guarded by `tryResolve` style soft-optional import so the enterprise packages do not hard-depend on call-home).

### Phase 5: Licence compliance view (telemetry repo)
1. `apps/api` data routes for instances, review, licence import.
2. `licence_viewer` role in `roles.ts`.
3. Panel page `/om/instances` with both tabs, filters, grouping, CSV export.
4. OM Core service dashboard widgets (versions, module adoption, errors).

### Phase 6: Default-on rollout (needs Phase 0)
1. Fill placeholders in docs and notice text; publish the privacy policy update.
2. Flip `CALL_HOME_DEFAULT_ENABLED` to `true`; remove `OM_TELEMETRY_ENABLED_PREVIEW`.
3. Release note + upgrade note stating telemetry is now on and how to disable it.
4. After rollout, move this spec to `enterprise/implemented/`. The June spec stays where it is, marked superseded.

### File manifest (OM repo)

| File | Action |
|------|--------|
| `packages/call-home/**` | Create (package, module, lib, browser entry, tests) |
| `apps/mercato/src/modules.ts` | Modify — enable `call_home` |
| `apps/mercato/src/app/global-error.tsx` | Modify — `reportClientError` |
| `packages/ui` backend + portal shell layouts | Modify — wrap with `CallHomeErrorBoundary` (soft-optional) |
| `packages/cli/src/lib/init-summary.ts`, `packages/create-app` | Modify — notice |
| `packages/enterprise/src/modules/*/di.ts` (5 modules) | Modify — usage probes |
| `apps/mercato/.env.example`, create-app template | Modify — env block |
| `apps/docs/docs/framework/runtime/usage-telemetry.mdx` | Create |
| `upgrade-notes/unreleased/<date>-usage-telemetry.md` | Create |

### Integration coverage (required, OM repo)

Against a mock Telemetry endpoint (local HTTP server; `OM_TELEMETRY_ENDPOINT=http://127.0.0.1:<port>`):
- `OM_TELEMETRY_DISABLED=true`, `DO_NOT_TRACK=1`, `package.json` key, `OM_ENABLE_TELEMETRY=false` → no request of any kind; browser route returns `204` and sends nothing.
- Daily worker run → exactly one `/track/instance` request; body passes `instanceCheckinSchema`; contains `appUrl` from `APP_URL`; no field outside the schema; `licenseKey` only with `OM_LICENSE_KEY`.
- `OM_ENABLE_ENTERPRISE_MODULES=true` → `enterpriseModules` non-empty.
- Mock endpoint sleeping past the timeout, returning `500`, or unreachable → worker job succeeds; `last_status = failed`.
- An API route that throws and calls `reportError` with a `code` → one `/track/error` with that code, redacted message, trimmed stack; a burst of 50 identical errors → one report.
- `POST /api/call_home/browser-errors` → one `/track/error` with `runtime: browser`; 11th request in a minute from one IP is accepted with `204` and not forwarded.
- `yarn mercato telemetry disable` then `status` → disabled, source `package_json`.

Telemetry repo: Miniflare tests for `/track/instance` validation, token binding, licence statuses, rate limit drop, proxy IP handling, pruning.

## Risks & Impact Review

### Data Integrity Failures
- OM side writes only its own instance config keys; no business data is touched. A lost `instance_token` (DB restore) makes later check-ins `token_mismatch`; the view shows that state and an admin can reset the token.

### Cascading Failures & Side Effects
- A slow or down Telemetry endpoint affects only background timers and one daily job, all bounded by the timeout and fail-open. The outbox is bounded in memory.

### Tenant & Data Isolation Risks
- Counts are install-wide totals. No tenant or organisation ids, names or row data leave the install. Error context carries route templates only. Probes are restricted to single numbers.

### Migration & Deployment Risks
- No OM migration. New module enabled by default in the app and template: existing installs upgrading get it, which is the intended behaviour once Phase 6 ships, and the reason the default stays off until then.

### Operational Risks
- Telemetry D1 growth: one row per install per day in `om_instance_checkins`, bounded by retention. Error volume bounded by OM-side dedup and Telemetry's per-group cap.

### Risk Register

#### Personal data in error messages
- **Scenario**: A thrown message includes an email or customer name and is sent to Telemetry.
- **Severity**: High.
- **Affected area**: privacy / GDPR.
- **Mitigation**: `redactMessage`; `serializeError` drops object properties; privacy rules may decide to send no messages at all (switch in `error-sink.ts`); docs list it.
- **Residual risk**: free-form text can still slip past regexes; accepted only if the privacy rules allow messages.

#### Wrongly flagging a customer as unlicensed
- **Scenario**: Someone sends forged check-ins with a competitor's URL, or a staging install of a licensed customer runs without the key.
- **Severity**: Medium (commercial/reputational).
- **Affected area**: licence compliance process.
- **Mitigation**: IP + AS org shown with the URL, `environment` and private-host filters, review states, "same host has a licensed install" hint; nobody acts on the view without manual review.
- **Residual risk**: false positives need a human to resolve.

#### Default-on telemetry surprises operators
- **Scenario**: An operator upgrades and does not notice the new outbound calls.
- **Severity**: Medium (trust).
- **Affected area**: community trust.
- **Mitigation**: first-run notice, release + upgrade notes, docs page, four opt-out paths, `telemetry preview` shows the exact payload.
- **Residual risk**: operators who never read logs or notes; same as Strapi/Next.js.

#### Licence key leak
- **Scenario**: Key appears in logs or is sent over plain HTTP.
- **Severity**: High.
- **Affected area**: licensing.
- **Mitigation**: HTTPS required (loopback excepted), key never logged (`preview` masks all but the last 4 chars), Telemetry stores only a peppered hash.
- **Residual risk**: an operator-controlled `OM_TELEMETRY_ENDPOINT` pointing elsewhere — acceptable, it is their key.

#### Error reporting recursion or hot-path cost
- **Scenario**: The sink throws or the sender's own failure re-enters `reportTelemetryError`.
- **Severity**: High if it happened.
- **Affected area**: every request that reports an error.
- **Mitigation**: the shared registry already wraps each reporter in `try/catch`; the sink is synchronous O(1); call-home failures are logged with `createLogger` at `debug` and never reported through the funnel.
- **Residual risk**: none known.

## Open Questions (with recommended answers)

1. **Should `development` installs (local `yarn dev`) send data?** Recommended: yes, tagged `environment: development`, excluded from the licence view by default. They are the adoption signal. CI and `NODE_ENV=test` never send.
2. **Can a licensed (enterprise) install opt out?** Recommended: yes technically (the kill switch always wins, no hidden channel). The licence agreement requires check-ins; the "Licensed but silent" tab surfaces non-compliance. Needs confirmation from licensing/legal.
3. **Licence registry: table import or signed keys?** Recommended: start with the hashed `om_licences` table (Phase 5, no change to how keys are issued). Later, signed keys (Ed25519) let OM validate offline and show licence status in the admin UI; that is a separate spec.
4. **Send a deny-list of modules instead of the full enabled-modules list?** Recommended: send the full list. Module ids are public package names; custom app modules are included, but their ids rarely carry sensitive meaning. If the privacy rules object, send only `@open-mercato/*` modules plus a count of custom ones.
5. **Verify URL ownership (Telemetry fetches `{appUrl}/api/call_home/verify` and checks an install-specific nonce)?** Recommended: not in v1. It makes Telemetry call into customer networks, which needs its own privacy review. Revisit if forged URLs show up.
6. **Show the telemetry state in the OM admin UI (System status page)?** Recommended: yes, small read-only card in a later iteration (state, source, last check-in, docs link). Not required for v1; the CLI covers it.
7. **Capture `window.onerror` / `unhandledrejection` in the browser?** Recommended: no in v1; boundaries only. Add later behind the same flag with a same-origin stack filter if boundary data proves too thin.
8. **Is `APP_URL` enough when operators leave it at `http://localhost:3000` in production?** Recommended: yes for v1. Production already requires `APP_URL` for security emails, so a localhost value is itself a misconfiguration signal; the view shows IP and AS org in that case.
9. **Where does the Telemetry admin import licence keys from?** Recommended: a CSV export from the billing/CRM system, uploaded by an admin; automate once the source system is known.
10. **Should the `OM Core` Telemetry service id be secret?** Recommended: no. It is public by design in Telemetry; protection comes from rate limits, token binding and the licence table.

## Final Compliance Report — 2026-12-11

### AGENTS.md files reviewed
- `AGENTS.md` (root), `.ai/specs/AGENTS.md`
- `packages/telemetry/AGENTS.md` (error funnel, browser entry rules, default-unloaded rule)
- `packages/core/AGENTS.md` (API routes, setup, workers, module config)
- `packages/queue/AGENTS.md`, `packages/create-app/AGENTS.md` (template sync)
- Telemetry repo `AGENTS.md` (no seeded event names, route/role conventions)

### Compliance matrix

| Rule source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | Never expose cross-tenant data | Compliant | Install-wide counts only, no tenant ids |
| root AGENTS.md | Provider code in its own package | Compliant | `packages/call-home` |
| root AGENTS.md | No raw `fetch` in UI code | Compliant | Browser uses `sendBeacon` to a same-origin route in a non-UI reporting helper, like `@open-mercato/telemetry/browser`; no UI data calls |
| root AGENTS.md | Validate inputs with zod | Compliant | All three bodies |
| root AGENTS.md | Boolean parsing via shared helper | Compliant | `parseBooleanWithDefault` |
| root AGENTS.md | Never hard-code user-facing strings | Compliant | CLI strings via CLI i18n; runtime line is an operator log |
| root AGENTS.md | Mirror `apps/mercato` app/env changes into create-app | Compliant | Listed in Phases 1 and 4 |
| packages/telemetry AGENTS.md | Never add sampling to `reportError` | Compliant | Funnel unchanged; downstream sink with counted drops |
| packages/telemetry AGENTS.md | Never expose the collector endpoint/credential to the browser | Compliant | Browser posts same-origin only |
| packages/telemetry AGENTS.md | Keep `@open-mercato/telemetry` default-unloaded | Compliant | Separate package |
| packages/core AGENTS.md | API routes export `openApi` | Compliant | Browser intake route |
| BACKWARD_COMPATIBILITY.md | Additive contract changes | Compliant | New module, route, env vars, CLI command; `OM_ENABLE_TELEMETRY` never shipped |

### Verdict
Ready for implementation of Phases 1–5 behind the default-off gate. Phase 6 is blocked on the privacy rules (Phase 0).

## Changelog
### 2026-12-11
- Initial specification. Supersedes `2026-06-04-usage-telemetry-phone-home.md`: target is the existing Telemetry system, opt-out default, IP + `APP_URL` for licence checks, errors added, package renamed to `@open-mercato/call-home` to avoid the `telemetry` module id clash.
