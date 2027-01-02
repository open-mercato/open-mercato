# OM Core Call-Home Telemetry (Usage Events, Errors, Licence Check-In)

**Date:** 2026-12-11
**Status:** Draft — design only; default-on rollout gated on the privacy rules (see [Privacy](#privacy-blocked-on-the-privacy-rules-draft))
**Edition:** Mixed — OSS client package in this monorepo; licence-compliance view and ingestion live in the internal Telemetry system (`telemetry` repo)
**Supersedes:** [`2026-06-04-usage-telemetry-phone-home.md`](2026-06-04-usage-telemetry-phone-home.md) (never implemented)
**Privacy rules:** [`../drafts/telemetry-privacy-rules.md`](../drafts/telemetry-privacy-rules.md) — draft for agreement with Piotr, [PR #12323](https://github.com/open-mercato/open-mercato/pull/12323). Cited below as "privacy draft §N" and "privacy draft Qn".
**Related:** [`../2026-04-29-telemetry-and-otel.md`](../2026-04-29-telemetry-and-otel.md) (operator-owned OTLP observability — a different feature, see [Naming](#naming-two-different-telemetries))

## TLDR

- Every Open Mercato install sends **call-home telemetry** to the existing internal Telemetry system (`https://stats.openmercatocloud.com`): one **instance check-in** at start and once a day, plus **error reports** from the backend (and, depending on privacy draft Q5, the browser).
- It is **on by default (opt-out)**, Strapi-style: `OM_TELEMETRY_DISABLED=true`, `"openMercato": { "telemetryDisabled": true }` in the app's `package.json`, `DO_NOT_TRACK=1`, or `yarn mercato telemetry disable`. A notice on first run says so and how to turn it off.
- For licence checks the check-in can carry the instance's **app origin** (scheme, host, port — no path or query; `null` for local and private addresses), and the Telemetry side can record the **observed source IP**. Which instances have their IP and origin stored is privacy draft **Q1**; the design below works for either answer.
- The client is a new OSS package `@open-mercato/call-home` (module `call_home`). It never runs on the request path, never awaits the network from user traffic, and every failure is swallowed.
- Telemetry gets one new ingestion route (`POST /track/instance`) and an access-restricted licence store in D1; errors reuse the existing `POST /track/error`. OM Core is registered as its own Telemetry **service**. A "Licence compliance" panel page lists instances using enterprise features without a valid licence.
- Policy text, legal basis and retention come from the privacy draft. Shipping the **default-on** switch is blocked on its open questions; everything else can be built behind the default-off flag first.

## Overview

Piotr Karwatka asked on 2026-11-24 for basic call-home telemetry in OM Core, sent to the existing Telemetry system (ingestion, API, dashboard). On 2026-12-11 the team decided that anonymous data alone cannot support licence checks, so the instance URL and IP are sent too. The privacy draft (PR #12323) sets the rules for what may be collected, stored and for how long; this spec is the implementation design that follows those rules.

The June spec designed a counts-only daily beacon to a central Open Mercato instance in a separate commercial repo. Two things changed since: the target is now the existing Cloudflare-based Telemetry system (not a new OM instance), and the default flipped from opt-in to opt-out. This spec keeps the June spec's load-bearing ideas (aggregate counts only, daily worker, fail-open sender, enablement precedence, stable install id) and replaces its transport, naming and data model.

### What changed versus the June spec

| Topic | June spec | This spec | Why |
|-------|-----------|-----------|-----|
| Receiver | New central OM instance, `POST /api/telemetry/report` | Existing Telemetry system, `POST /track/instance` + `POST /track/error` | Reuse the running system, its dashboard and error grouping |
| Default | Off unless `OM_ENABLE_TELEMETRY=true` or `OM_LICENSE_KEY` | **On** unless opted out | Product decision (Strapi model); privacy draft Q2 |
| Package / module | `@open-mercato/telemetry-client`, module `telemetry` | `@open-mercato/call-home`, module `call_home` | Module id `telemetry` and `/api/telemetry/*` are already owned by `@open-mercato/telemetry` (OTLP) |
| URL | Full URL, `OM_TELEMETRY_INSTANCE_URL` override | Origin only, `null` for local/private hosts, no override | Privacy draft §3.5 minimisation; an override would defeat licence checks |
| IP | Client hint + observed | Observed only (`cf-connecting-ip`); client sends none | A hint adds nothing for licence checks and can be forged; privacy draft §3.4 |
| Timeout | 100 ms total | 3 s, background only | Isolation comes from being off the request path; 100 ms to a Cloudflare edge fails often on cold TLS and would lose most reports |
| Errors | Not covered | Backend sink on the shared error funnel + browser boundary relayed through the OM server | New requirement; privacy draft §3.3 |
| `OM_ENABLE_TELEMETRY` | Enables OSS mode | Retired (never shipped); `=false` honoured as an opt-out alias | Default is on now; privacy draft §5.2 |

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
| Docs | "Usage information" page | "OTLP Telemetry Deployment" page |

The two are independent. Disabling one never changes the other, and call-home never reads from, sends through or is switched by the OTLP pipeline (privacy draft §2). Docs and log lines say "usage information" / "usage telemetry" for this feature.

## Proposed Solution

### Operating modes

| Mode | When | Sent |
|------|------|------|
| `enterprise` | Not opted out and `OM_LICENSE_KEY` set | Check-ins with the licence key, errors |
| `oss` | Not opted out, no licence key | Check-ins without a licence key, errors |
| `disabled` | Any opt-out source is set, or the environment is CI/test | Nothing: no request, no DNS lookup, no "opted out" ping (privacy draft §5.3) |

"Enterprise features in use" is not a mode. It is a field (`enterpriseModules`) of every check-in, so an install in `oss` mode with enterprise modules enabled is exactly the case the licence view lists. The check-in derives one flag from it, `licenceRelevant = mode === 'enterprise' || enterpriseModules.length > 0`, which both sides use for the Q1 storage scope.

### Enablement resolution (first match wins)

1. `OM_TELEMETRY_DISABLED` is truthy → `disabled` (source `env`). This is **the** kill switch. There is no second one.
2. `DO_NOT_TRACK` is truthy (`1`/`true`) → `disabled` (source `do_not_track`).
3. `OM_ENABLE_TELEMETRY` is explicitly falsy (`false`/`0`/`no`) → `disabled` (source `legacy_env`), with a one-time `warn` that the variable is retired and `OM_TELEMETRY_DISABLED=true` replaces it. Truthy values are ignored.
4. App `package.json` has `openMercato.telemetryDisabled === true` → `disabled` (source `package_json`).
5. `CI` is truthy or `NODE_ENV === 'test'` → `disabled` (source `ci`). Keeps test runs and pipelines out of the data.
6. `OM_LICENSE_KEY` set → `enterprise`.
7. Otherwise → `oss`.

Booleans are parsed with `parseBooleanWithDefault` from `@open-mercato/shared/lib/boolean`. The resolution is a pure function `resolveCallHomeState(env, packageJson)` so the CLI, the app and tests share it. This is the same order as privacy draft §5.2.

The licence key does **not** override an opt-out. A licensed install that opts out simply stops checking in; the licence terms (not code) decide whether that is allowed (privacy draft Q3), and the Telemetry view shows licensed installs that went silent.

### Final names

| Kind | Name | Notes |
|------|------|-------|
| Kill switch env var | `OM_TELEMETRY_DISABLED=true` | Matches the brief, the June spec's kill switch and privacy draft Q6 |
| Standard opt-out | `DO_NOT_TRACK=1` | Honoured as an alias (consoledonottrack.com convention) |
| Retired | `OM_ENABLE_TELEMETRY` | Only `=false` has an effect (opt-out alias). Listed in the upgrade note |
| Config key | `package.json` → `"openMercato": { "telemetryDisabled": true }` | App root `package.json`; Strapi uses a top-level `telemetryDisabled`, namespacing avoids clashes. Read once at boot. `package.json` is copied into the Docker images (`Dockerfile` lines 50/90), so it works in containers |
| CLI | `yarn mercato telemetry status \| disable \| enable \| preview` | `disable`/`enable` edit the `package.json` key; `status` prints the resolved mode, its source and the install id; `preview` prints the exact check-in JSON without sending it |
| Endpoint override | `OM_TELEMETRY_ENDPOINT` | Default `https://stats.openmercatocloud.com`. Must be `https://` (loopback `http://` allowed for local testing) |
| Timeout | `OM_TELEMETRY_TIMEOUT_MS` | Default `3000`, clamped to 500–10000 |
| Licence key | `OM_LICENSE_KEY` | Unchanged from the June spec |
| Telemetry service id | Constant `OM_CORE_TELEMETRY_SERVICE_ID` in the package | The UUIDv7 of the "Open Mercato Core" service; `OM_TELEMETRY_SERVICE_ID` overrides it for staging |

Dropped from the June spec: `OM_TELEMETRY_INTERVAL_HOURS` (fixed at daily), `OM_TELEMETRY_INSTANCE_URL` (an override would let an install report any URL it likes, which defeats licence checks), `OM_TELEMETRY_IP_HINT`.

### App origin

**Helper.** The client calls **`readConfiguredAppOrigins()`** from `@open-mercato/shared/lib/url` (`packages/shared/src/lib/url.ts`) with a narrowed env, and takes the first entry:

```ts
const [appOrigin = null] = readConfiguredAppOrigins({
  APP_URL: process.env.APP_URL,
  NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
})
```

- Order: **`APP_URL`, then `NEXT_PUBLIC_APP_URL`**. `APP_URL` is the server-side "Public URL used in emails and onboarding flows" in `apps/mercato/.env.example`, and the one `getSecurityEmailBaseUrl` requires in production.
- It already returns the **origin only** (`scheme://host[:port]`, via `URL.origin`): no path, query, fragment or `user:pass@`.
- It needs no `Request`, which the worker and the boot hook do not have.
- `APP_ALLOWED_ORIGINS` is deliberately left out of the narrowed env, so an install without either URL variable reports `null` rather than an arbitrary allowed origin.
- Not used: `getAppBaseUrl(req)` (same file). It reads `NEXT_PUBLIC_APP_URL` first, but it needs a request, falls back to the request's `Host`/`X-Forwarded-Host` (spoofable, and per-request rather than per-instance), and returns a base URL that can carry a path. Privacy draft §3.5 must name `readConfiguredAppOrigins()` and the same order; see [Cross-document alignment](#cross-document-alignment).

**Local and private hosts.** After resolving, the client sends `appOrigin: null` with `appOriginLocal: true` when the host is `localhost`, `*.localhost`, `*.local`, a loopback address, an RFC 1918 or link-local IPv4 address, or an IPv6 ULA/loopback address (privacy draft §3.5). A missing or unparsable value is sent as `null` with `appOriginLocal: false`; the Telemetry side then relies on the IP alone.

**Q1 scope on the client.** Under the recommended answer to privacy draft Q1, the client sends `appOrigin` only when `licenceRelevant` is true, and `null` otherwise. Under the alternative answer, it sends it for every install. This is one constant, `CALL_HOME_SEND_ORIGIN: 'licence_relevant' | 'all'` in `src/lib/collect.ts`, set when Q1 is answered; the Telemetry side enforces the same rule independently (see [Q1 storage scope](#q1-storage-scope)).

### First-run notice

Shown wherever a human first meets the install. Wording comes from privacy draft §5.4; it is not shown when disabled.

1. **`create-mercato-app`** prints the notice block after scaffolding.
2. **`yarn mercato init` / `yarn setup`** adds the same block to the init summary (`packages/cli/src/lib/init-summary.ts`).
3. **App runtime:** on the first start of an install (no `call_home.notice_shown_at` instance config), the web process logs the notice through `createLogger('call_home')`, then stores `notice_shown_at`. Every later start logs one `info` line: `Usage telemetry: on (<mode>). Disable: OM_TELEMETRY_DISABLED=true`.
4. The **first check-in is delayed** until at least 10 minutes after the notice, so an operator who reads it and opts out right away sends nothing.

Strings for 1–2 go through the CLI i18n (`packages/cli/src/i18n`); the runtime lines are operator logs, not UI.

### Docs section

New page `apps/docs/docs/framework/runtime/usage-information.mdx` ("Usage information"), linked from the installation guide, the README, the first-run notice, the OM privacy policy and the OTLP page ("not to be confused with"). Its text is privacy draft §7 once agreed. In addition to that text, the page shows an example check-in (the output of `telemetry preview`). `apps/mercato/.env.example` and the create-app template get a commented `# OM_TELEMETRY_DISABLED=true` block (template sync per `create-app` AGENTS.md).

## Architecture

```
┌──────────────────── Open Mercato install ─────────────────────────────────┐
│ web process                         worker process                        │
│  ├ boot: resolve state, notice      ├ queue `call-home` (daily schedule)   │
│  ├ start check-in (delayed, once)   │   └ CheckinWorker → collect → send   │
│  ├ error sink ◄─ reportTelemetryError (shared funnel, 176 call sites)      │
│  ├ POST /api/call_home/browser-errors ◄─ backend UI error boundary         │
│  └ ErrorOutbox (memory, bounded) ─► sender (3 s, fail-open)                │
└────────────────────────────┬──────────────────────────────────────────────┘
                             │ HTTPS, fire-and-forget
┌────────────────────────────▼──── Telemetry (Cloudflare) ──────────────────┐
│ apps/ingest                                                               │
│  POST /track/instance (new) → validate → rate limit → licence lookup      │
│     → Q1 scope: keep or discard observed IP + origin                       │
│     → upsert om_instances → append om_instance_checkins                    │
│     → Analytics Engine points (instance_started, module_enabled, …)       │
│  POST /track/error (existing) → queue → error_groups / error_reports      │
│ apps/panel: /om/instances "Licence compliance" page (licence_viewer only) │
│ apps/api: daily cron pruning + R2 backup lifecycle (privacy draft §8.2)    │
└───────────────────────────────────────────────────────────────────────────┘
```

### Package layout (`packages/call-home`, OSS)

A dedicated package, not part of `@open-mercato/telemetry`: that package must stay default-unloaded (its AGENTS.md), while call-home is on by default and must not pull in the OTel SDK. The package registers one auto-discovered module, `call_home`, enabled in `apps/mercato/src/modules.ts` and the create-app template.

| File | Purpose |
|------|---------|
| `src/lib/state.ts` | `resolveCallHomeState(env, pkg)` — the precedence above |
| `src/lib/install-id.ts` | Read/create `call_home.install_id` (instance-scope `moduleConfigService`) |
| `src/lib/app-origin.ts` | `resolveAppOrigin()` — `readConfiguredAppOrigins()` + local/private check |
| `src/lib/collect.ts` | Build `InstanceCheckin`: version, modules, enterprise modules, counts, usage counters, each budgeted and fail-soft |
| `src/lib/sender.ts` | `postJson(path, body)` with `AbortController`, timeout, fail-open, no throw |
| `src/lib/error-sink.ts` | Shared-funnel reporter, scrubber, `ErrorOutbox` |
| `src/lib/schemas.ts` | zod schemas for `InstanceCheckin`, `OmErrorReport`, browser error body |
| `src/lib/usage-probes.ts` | `registerCallHomeUsageProbe(id, probe)` registry on `globalThis` |
| `src/modules/call_home/setup.ts` | Registers the system-scope daily schedule with `schedulerService.register` (idempotent upsert, jittered minute) |
| `src/modules/call_home/workers/checkin.ts` | Daily check-in worker, queue `call-home` |
| `src/modules/call_home/api/post/browser-errors.ts` | Same-origin browser error intake (exports `openApi`) |
| `src/modules/call_home/cli.ts` | `telemetry status/disable/enable/preview` |
| `src/modules/call_home` bootstrap hook | Notice + delayed start check-in + register error sink |

### Event catalogue

The Telemetry event model is one name + seven low-cardinality dimensions + one number per data point, with no free-form properties. OM therefore sends **one** structured check-in per occasion to a new route, and the Telemetry ingest worker fans it out into Analytics Engine points. The resulting points are exactly the usage events of privacy draft §3.2; the transport differs (one request instead of one `POST /track/:event` per point), the data does not.

| OM occasion | When | Telemetry data points (event · label · value) |
|-------------|------|-----------------------------------------------|
| Instance start | Each app/worker process start, ≥10 min after first-run notice, at most once per 6 h per install and runtime (dedup via cache key `call_home:start:<installId>:<runtime>`) | `instance_started` · `oss`/`enterprise` · 1 |
| Daily report | Scheduler, daily at a random minute fixed per install (`hash(installId) % 1440`) | No AE point of its own; the points below are emitted from it |
| Version | Every point | `version` dimension (`APP_VERSION` from `@open-mercato/shared/lib/version`) |
| Enabled modules | Daily | `module_enabled` · `<moduleId>` · 1, one per enabled `@open-mercato/*` module; `custom_modules_enabled` · `custom` · count of app-local modules (names never sent, privacy draft §3.2) |
| Enterprise feature use | Daily | `enterprise_feature_used` · `<featureId>` · number of uses that day, only for features used that day |
| Runtime info | Daily | `runtime_info` · `node-<major>` / `db-postgres` / `queue-<provider>` / `cache-<provider>` · 1 |
| Aggregated counters | Daily | Not AE points: stored in `om_instance_checkins.counts` (privacy draft §3.4) |
| Error | On occurrence (outboxed) | `POST /track/error` (existing error groups), not an AE point |

Dimension mapping for every AE point (privacy draft §3.1): `service` = OM Core service id, `version` = app version, `platform` = OS family (`linux`/`darwin`/`win32`), `runtime` = `app`/`worker`/`cli`/`web`, `indexKey` = `installId`, `label` as in the table. Only the "Licence compliance" view needs origin/IP, and those live in the D1 licence store, never in Analytics Engine.

Event names are registered as **accepted** for the OM Core service once (Telemetry rejects seeding names in migrations; an admin accepts them in the panel, or the Phase 2 deploy script calls the registry API).

**Enterprise module detection:** a module is "enterprise" when its package name is `@open-mercato/enterprise` or starts with `@open-mercato/enterprise-`. The list is derived from the module registry at runtime, not hard-coded, so new enterprise modules are covered automatically. `enterpriseFlags` adds the names (never values) of `OM_ENABLE_ENTERPRISE_MODULES*` variables set to true.

**Usage counters:** enterprise modules may register a probe from their `di.ts`: `registerCallHomeUsageProbe('sso.login', async (container) => number)`, returning how many times the feature was used in the last 24 hours. Probes run only in the daily worker, each with a 2 s timeout; a failure reports nothing for that feature. Probes must return a single `COUNT`-style number, and their ids come from a fixed, code-reviewed list (privacy draft §3.2). Without any probe, "enterprise feature use" still means "enterprise module enabled", which is what the licence view needs. Phase 4 adds probes for SSO, agent orchestrator, record locks, backups and security.

### Payload schemas

#### `InstanceCheckin` → `POST {endpoint}/track/instance`

```ts
const instanceCheckinSchema = z.object({
  schemaVersion: z.literal(1),
  service: z.string().uuid(),                      // OM Core service id
  installId: z.string().uuid(),                    // stable, random v4, instance config
  instanceToken: z.string().max(128).optional(),   // returned by the first check-in
  reason: z.enum(['start', 'daily']),
  runtime: z.enum(['app', 'worker']),
  sentAt: z.string().datetime(),
  mode: z.enum(['oss', 'enterprise']),
  licenseKey: z.string().max(512).optional(),      // enterprise mode only, TLS only
  licenceRelevant: z.boolean(),                    // enterprise mode or any enterprise module enabled
  appOrigin: z.string().url().max(255).nullable(), // origin only; null when local/private, missing, or out of Q1 scope
  appOriginLocal: z.boolean(),                     // true when the origin was withheld as local/private
  version: z.string().max(64),
  environment: z.enum(['production', 'development']),
  platform: z.enum(['linux', 'darwin', 'win32', 'other']),
  node: z.string().max(16),                        // Node major, e.g. "22"
  container: z.boolean(),                          // /.dockerenv or cgroup hint
  enabledModules: z.array(z.string().max(64)).max(300),   // @open-mercato/* modules only
  customModuleCount: z.number().int().nonnegative(),      // app-local modules, count only
  enterpriseModules: z.array(z.string().max(64)).max(100),
  enterpriseFlags: z.array(z.string().max(64)).max(50),   // names only
  providers: z.object({                            // ids from a fixed list
    queue: z.string().max(32).nullable(),
    cache: z.string().max(32).nullable(),
    db: z.literal('postgres'),
  }),
  usage: z.record(z.string().max(64), z.number().int().nonnegative()).optional(), // daily only
  counts: z.object({
    users: z.number().int().nonnegative().nullable(),
    organizations: z.number().int().nonnegative().nullable(),
    tenants: z.number().int().nonnegative().nullable(),
    customers: z.number().int().nonnegative().nullable(),
    salesOrders: z.number().int().nonnegative().nullable(),
    catalogProducts: z.number().int().nonnegative().nullable(),
  }).optional(),                                   // daily only
  errorsDropped: z.number().int().nonnegative().optional(), // outbox overflow since last check-in
}).strict()
```

No IP field: the server observes the source IP. No tenant/organisation ids, names, emails, paths, or row contents (privacy draft §6.1). Counts are global `COUNT(*)` totals across tenants, each query with a 2 s timeout and `null` on failure, exactly as in the June spec.

Response: `202 { success: true, instanceToken?: string }`. The client stores a returned `instanceToken` in instance config `call_home.instance_token` and sends it from then on.

#### `OmErrorReport` → `POST {endpoint}/track/error` (existing route, existing schema)

| Telemetry field | Source in OM |
|-----------------|--------------|
| `service` | OM Core service id |
| `version` | app version |
| `platform` | OS family |
| `runtime` | `app`, `worker`, `cli`, or `web` (relayed browser error) |
| `occurredAt` | time of `reportTelemetryError` / boundary catch |
| `fingerprint` | `sha256(code)` when the funnel call carried a `code` (`module.reason`); omitted otherwise so Telemetry groups by type + top stack frames |
| `error.type` | serialized error `name` |
| `error.code` | the `groupableCode` value when present |
| `error.message` | scrubbed message (below), ≤2048; dropped for errors from custom app modules |
| `error.stack` | scrubbed frames (below); dropped for errors from custom app modules |
| `user.id` | `installId` (the instance, never the signed-in OM user) |
| `user.subscription` | mode |
| `context` | Allow-list only: `module`, `code`, `runtime`, `route` (route **shape**, e.g. `/backend/sales/orders/:id`), `kind` (`server`/`boundary`/`unhandled`), `repeats` |

**Scrubbing** follows privacy draft §6.2:

1. Serialise and redact with the **existing** helpers, `serializeError` and `redactPii` / `redactUrl` from `packages/telemetry/src/facade/{serialize,redact}.ts`. They import only types, so Phase 4 exposes them on a new side-effect-free subpath, `@open-mercato/telemetry/redact`, which call-home imports without loading the telemetry runtime or the OTel SDK. The reporter registered on the shared funnel gets the raw error, so this step runs inside call-home rather than through a `TelemetryProvider.reportError` hook; the provider hook only exists when `TELEMETRY_BACKEND` is on, while call-home must report when it is off.
2. Message: additionally replace quoted values, UUIDs, long digit runs and URL-shaped text with placeholders; truncate to 2048.
3. Stack: keep `function (file basename)` for frames inside `@open-mercato/*`; other frames become `<app>` / `<dependency>`; no line content, absolute paths or query strings; max 20 frames.
4. Context: allow-list above; unknown keys are dropped.
5. A unit suite feeds crafted errors (emails, tokens, file paths with a user name, SQL with values, quoted customer names) through the scrubber and asserts clean output.

#### Browser error body → `POST /api/call_home/browser-errors` (same origin)

```ts
z.object({
  name: z.string().max(128),
  message: z.string().max(2048),
  stack: z.string().max(16384).optional(),
  digest: z.string().max(128).optional(),   // Next.js error digest
  boundary: z.enum(['global', 'backend']),  // 'portal' | 'frontend' only if privacy draft Q5 allows them
  route: z.string().max(256).optional(),    // route shape, built client-side from the matched page id
}).strict()
```

The route returns `204` always (also when disabled), is rate limited per IP with the existing rate-limit helper (`RATE_LIMIT_CALL_HOME_BROWSER_ERRORS_POINTS=10` per 60 s), and hands the body to the same scrubber and `ErrorOutbox` with `runtime: 'web'`. The browser never talks to Telemetry directly: Telemetry ingest has no CORS, and relaying keeps end users' browser IPs and user agents away from Telemetry (privacy draft §3.3).

### Backend error capture

`reportTelemetryError` in `@open-mercato/shared/lib/telemetry/runtime` already fans out to every reporter registered with `registerTelemetryErrorReporter`, whether or not the OTLP runtime is loaded. The `call_home` bootstrap registers one reporter when the state is not `disabled`. Nothing changes at the 176 existing call sites, and the "a catch that records an error MUST reach `reportError`" rule now feeds call-home too.

The reporter is synchronous and only enqueues into `ErrorOutbox`; it never awaits:

- In-memory ring buffer, max 200 entries per process.
- Per install process: at most **10 reports per fingerprint per hour and 100 per hour in total** (privacy draft §3.3). Repeats beyond that increment a local counter sent as `context.repeats` with the next report of that group.
- A flusher (unref'd `setInterval`, every 5 s) sends up to 10 reports, sequentially, each with the sender's timeout. On failure, the report is retried once on the next tick, then dropped.
- Overflow and drops are counted and sent as `errorsDropped` on the next check-in, so loss is visible on the Telemetry side.

Why this is not the "sampling in `reportError`" the telemetry AGENTS.md forbids: the funnel itself is untouched and still emits every error to logs, metrics and the operator's backend. The outbox is a downstream sink with a bounded network budget, and its drops are counted and reported, which is the "drop where it is visible" principle that rule protects.

Errors from the worker process and CLI commands go through the same funnel. Errors during process shutdown are flushed best-effort with the existing `flush-before-exit` hook (max 1 s), never delaying exit beyond that.

### Frontend error boundary

- `apps/mercato/src/app/global-error.tsx` already catches root errors. It gains a call to `reportClientError(error, 'global')` from `@open-mercato/call-home/browser` next to the existing `reportDevRuntimeError`.
- A new `CallHomeErrorBoundary` React component (`@open-mercato/call-home/browser`) wraps the **backend** shell (`packages/ui` layout wiring, one line) so a crashing admin page is reported even when the layout survives. It renders `children` unchanged and re-throws to the existing boundary; it reports, it does not replace UI.
- **Portal and storefront** pages are not wrapped in v1: their browsers belong to the operator's customers. Adding them is privacy draft Q5; the boundary component and the `boundary` enum are ready for it.
- `window` `error` and `unhandledrejection` listeners are **not** added in v1 (noise from extensions and third-party scripts). See Open Question 6.
- `reportClientError` uses `navigator.sendBeacon` (fallback `fetch` with `keepalive`), skips `isNetworkError` errors (offline, chunk loads), and is a no-op when the server-rendered config flag `callHomeBrowserErrors` is false. The flag comes from the layout's server component, so a disabled install ships no reporting at all. The `/browser` entry is env-free and client-safe, mirroring `@open-mercato/telemetry/browser`.

### Never blocking the app

1. Nothing runs during request handling except the synchronous outbox push (O(1), no I/O).
2. The start check-in is scheduled with an unref'd timer after boot; boot never waits for it.
3. The daily check-in runs in the queue worker. The worker always completes successfully; send failures are logged at `debug` and recorded in `call_home.last_status`. No job retries: a missed day is a missed data point.
4. Every outbound call uses one `AbortController` with `OM_TELEMETRY_TIMEOUT_MS`; DNS, connect, TLS and response all fit in it.
5. Any error inside call-home is caught at the call-home boundary and never reaches `reportTelemetryError` (no recursion).
6. When disabled, the module registers nothing: no schedule, no reporter, no timers, no DNS lookup. The browser intake route returns `204` immediately.
7. Telemetry ingestion answers `202` before doing work (`waitUntil`), so response time does not depend on D1.

### Batching and retry summary

| Stream | Batching | Retry |
|--------|----------|-------|
| Check-in | One request carries modules, counts and usage; Telemetry fans out | None. Next start/day sends a fresh one |
| Errors | Outbox, 10 per 5 s tick, 10/fingerprint/h and 100/h caps | Once, then dropped and counted |
| Browser errors | One beacon per error, rate limited at the OM route, then outbox | Outbox rules |

Telemetry ingest has no batch endpoint and no `Content-Encoding` support. One check-in per day per install plus a few errors does not justify adding one.

## Telemetry side

Work in the `telemetry` repo (Hono on Cloudflare Workers, D1 via Drizzle, Analytics Engine, Queues, R2). It follows that repo's AGENTS.md and the storage rules of privacy draft §8.2; paths below are relative to that repo.

### OM Core as a service

A new service "Open Mercato Core" with a fixed UUIDv7, seeded by a migration the way `0010_service_ids.sql` seeds the system's own service. A fixed id lets OM ship it as a constant. Members: the OM core team as `service_admin`. Service membership does **not** grant access to the licence store (below).

### New ingestion route `POST /track/instance`

In `apps/ingest/src/ingestApp.ts`, DTO `apps/ingest/src/dto/instance.dto.ts` mirroring `instanceCheckinSchema` (strict: unknown fields rejected).

1. Validate (zod, `400` on a bad body, like the other routes). Reject unknown service ids silently with `202`, like `/track/:event`.
2. **Rate limit** with a Workers Rate Limiting binding: per source IP 30 req/min and per `installId` 20 req/hour. Over the limit → `202` and drop (never tell the sender), counted in the wide-event log.
3. **Licence lookup**: hash the key (`sha256(pepper + key)`, pepper is a Worker secret) and look it up in `om_licences`. Status: `valid`, `expired`, `revoked`, `unknown` (key not found), `missing` (no key). Optional hardening from privacy draft §8.2.6: enterprise check-ins carry `x-om-signature`, an HMAC of the body with a key derived from the licence key; unsigned or badly signed enterprise check-ins are stored as `oss`.
4. **Instance token**: first check-in for an `installId` creates the row and returns a random `instanceToken` (stored hashed). Later check-ins for that `installId` without the right token update `last_seen_at` only and are flagged `token_mismatch`; they do not overwrite origin/licence fields. This stops anyone with a guessed `installId` from rewriting another install's record.
5. **Q1 storage scope** (next section) decides whether the observed IP (`cf-connecting-ip`, plus `cf.country` and `cf.asOrganization`) and `appOrigin` are written. When out of scope they are discarded in the handler and never reach D1, logs or AE.
6. Upsert `om_instances`, append `om_instance_checkins`, then (`waitUntil`) write the AE points listed in the event catalogue.
7. Respond `202 { success: true, instanceToken? }`.

When the request comes through `apps/ingest-proxy`, the observed IP is the last `X-Forwarded-For` hop the proxy appended, trusted only for requests authenticated as coming from the proxy (service binding or shared header secret).

`/track/error` stays as is. It gets the same per-IP rate limiting for the OM Core service, because it has none today.

### Q1 storage scope

Privacy draft Q1 asks whether IP and origin are stored for **every** OSS instance or only for licence-relevant ones (enterprise mode, or any enterprise module enabled). Its recommendation is the latter; it is not decided yet. The design supports both with one setting on each side and no schema change:

| | Q1 = licence-relevant only (draft recommendation) | Q1 = every instance |
|--|--|--|
| Client `CALL_HOME_SEND_ORIGIN` | `licence_relevant`: `appOrigin` sent only when `licenceRelevant` | `all` |
| Telemetry var `OM_IP_URL_SCOPE` | `licence_relevant`: store IP/origin only when `licenceRelevant` (evaluated server-side from `mode` + `enterpriseModules`, not trusted from the flag alone) | `all` |
| `om_instances` row for a non-relevant install | Created, with `last_ip`, `app_origin`, `last_country`, `last_as_org` all `null` | Created with IP/origin |
| Licence view | Lists only rows that have IP/origin, i.e. licence-relevant ones | Same filter (enterprise modules) applies; the extra rows are only reachable by the install-id search |

The server-side check is the authoritative one: an older or modified client that sends an origin out of scope still has it discarded. An install that turns enterprise modules on later starts having IP/origin stored from that check-in on; one that turns them off keeps its history until the retention job removes it.

### Data model (D1, Drizzle, `packages/core/src/schema.ts` + migration)

These tables form the **licence store** of privacy draft §8.2.1: not exposed through the Explorer, the generic data API, MCP or dashboards.

`om_instances`
- `install_id` text PK
- `service_id` text
- `instance_token_hash` text
- `mode` text (`oss`/`enterprise`), `licence_relevant` integer (bool)
- `app_origin` text null, `app_host` text null (lower-cased host, indexed), `app_origin_local` integer (bool)
- `last_ip` text null, `last_country` text null, `last_as_org` text null
- `licence_key_hash` text null, `licence_status` text
- `version` text, `environment` text, `platform` text
- `enabled_modules` text (JSON array), `custom_module_count` integer, `enterprise_modules` text (JSON array), `enterprise_module_count` integer (indexed)
- `last_usage` text (JSON), `last_counts` text (JSON)
- `first_seen_at`, `last_seen_at`, `last_daily_at` timestamps
- `case_hold` integer (bool), `case_hold_reason` text null, `case_hold_until` timestamp null (privacy draft §8.2.3)
- `review_state` text (`open`/`contacted`/`ignored`/`resolved`), `review_note` text null, `reviewed_by`, `reviewed_at`
- `token_mismatch_count` integer

`om_instance_checkins` (append-only history)
- `id` text PK (UUIDv7), `install_id` text (indexed), `reason`, `runtime`, `observed_ip` null, `app_origin` null, `licence_status`, `version`, `enterprise_modules` (JSON), `counts` (JSON), `usage` (JSON), `received_at`

`om_instance_ips` (distinct IP/host pairs per install, for "same IP, many installs" checks; only in-scope rows)
- `install_id`, `ip`, `app_host`, `first_seen_at`, `last_seen_at`, PK (`install_id`, `ip`, `app_host`)

`om_licences`
- `key_hash` text PK, `customer_name` text, `status`, `valid_from`, `valid_until`, `max_instances` integer null, `notes`, timestamps
- Filled by an admin import (CSV upload page or `POST /om/licences` in `apps/api`, admin role only). Raw keys are never stored.

`om_licence_access_log`
- `id`, `actor_email`, `action` (`view`/`export`/`review`/`delete`), `install_id` null, `at` — every read of the licence store is logged (privacy draft §8.2.2), in addition to the wide event.

Raw IPs and origins live **only** in these D1 tables. They are never written to Analytics Engine dimensions, error reports or Workers Logs fields.

### Dashboard: "Licence compliance" (`/om/instances`)

A new panel page (`apps/panel/src/web/pages/OmInstances.tsx`, route in `App.tsx`, data route in `apps/api` exposed through the `DataApi` entrypoint, access in `src/worker/roles.ts`).

- Default filter: `enterprise_module_count > 0 AND licence_status != 'valid' AND environment = 'production' AND last_seen_at > now - 30d`.
- Columns: app origin, last IP, country / AS org, licence status, enterprise modules, version, first seen, last seen, check-ins in 30 days, review state, case hold.
- Filters: licence status, enterprise module, environment, host contains, IP, review state, case hold.
- Grouping toggle: by app host (one customer often runs several installs) and by IP.
- Row actions: set review state + note; set/clear case hold with a mandatory reason; delete everything for this install (see retention).
- CSV export (logged).
- Second tab "Licensed but silent": `licence_status = 'valid'` installs with no check-in for 7+ days, and licences whose distinct active installs exceed `max_instances`.
- Findings are leads, not proof (privacy draft §8.2.6): the page shows "verify before acting" guidance and a DNS check result (does the origin's host resolve to or near the observed IP), computed on demand when a reviewer opens a row.
- Access: a new role `licence_viewer`, granted per account by a global admin; not implied by OM Core service membership or `service_viewer` (privacy draft §8.2.2, Q8).

The existing service dashboard for OM Core gets standard widgets from the AE points (installs per version, module adoption, errors), which need no new code beyond the event names.

### Ingestion auth and anti-spam

Telemetry ingestion has no client auth, and an OSS client cannot hold a secret, so a shared ingest key would only be obfuscation. The design relies on:

| Threat | Control |
|--------|---------|
| Flooding | Per-IP and per-install rate limits (new), existing pending-event cap, existing 10 samples/group/min error cap, payload size caps |
| Overwriting another install's record | `instanceToken` binding (first writer wins; mismatches flagged) |
| Fake licence keys | Keys only count as `valid` when their hash is in `om_licences`; optional HMAC signature for enterprise check-ins |
| Forged origins (framing a third party as unlicensed) | Origin is evidence, not proof. The view shows observed IP + AS org and a DNS check, review states exist, and nobody acts on telemetry alone |
| Garbage values | Strict zod schema (unknown fields rejected), array caps, origin must parse, `installId` must be a UUID, label values from allow-lists |
| Bot/scanner noise | Unknown service ids dropped; `excluded_keys` can exclude an `installId` |

### Retention and backups

Values are the privacy draft's proposals (§4, §8.2.3–8.2.4) and are final only once **Q4** is answered. They are Worker vars, so the decision does not need a code change.

| Data | Rule | Source |
|------|------|--------|
| `om_instances.last_ip`, `app_origin` | Overwritten on each in-scope check-in; row's IP/origin cleared 90 days after `last_seen_at` unless `case_hold` | privacy draft §4, §8.2.3, Q4 |
| `om_instance_checkins`, `om_instance_ips` (IP/origin history) | Rows with IP/origin deleted after 90 days; other check-in rows (counts only) after 13 months | privacy draft §4, §8.2.3 |
| `case_hold` | Requires a reason; expires after at most 3 years **[legal]** | privacy draft §8.2.3, Q4 |
| Licence key hash | Licence term + 12 months | privacy draft §4 |
| Error reports | 30 days (existing `ERROR_RETENTION_DAYS`) | privacy draft §4, §8.2.7 |
| AE points | 90 days (platform); `daily_metrics` rollup forever (no install id, no IP/origin) | privacy draft §4 |
| `om_licence_access_log` | Same as the licence store history (90 days) unless tied to a case hold | proposal |
| **R2 `telemetry-backups`** | Today: **no retention limit**, which defeats every period above. Add R2 lifecycle rules: D1 backups 35 days; Analytics Engine archives (contain `indexKey`) 13 months; licence-store tables excluded from D1 backups, or covered by the same 35 days | privacy draft §8.1, §8.2.4 |
| Deletion on request | Admin action "delete install": licence-store rows, error reports by `user.id`, tombstone for the `indexKey` in AE, exclusion of the id going forward; backups age out per the lifecycle rule | privacy draft §8.2.5 |

Pruning runs in the existing daily cron in `apps/api/src/index.ts`.

## Privacy (blocked on the privacy-rules draft)

The privacy rules live in [`../drafts/telemetry-privacy-rules.md`](../drafts/telemetry-privacy-rules.md) ([PR #12323](https://github.com/open-mercato/open-mercato/pull/12323)), being agreed with Piotr. That document owns the policy text (§7), legal basis (§4), retention (§4, §8.2) and the never-send list (§6.1). This spec does not restate them; where it needs a value it cites the section.

**What is blocked, and on which open question of the privacy draft:**

| Privacy draft question | What in this spec waits for it |
|------------------------|-------------------------------|
| Q1 — store IP/URL for every OSS instance or only licence-relevant ones | `CALL_HOME_SEND_ORIGIN` and `OM_IP_URL_SCOPE` values ([Q1 storage scope](#q1-storage-scope)) |
| Q2 — opt-out default for OSS | Phase 6 default flip |
| Q3 — can licensees disable telemetry | Licence agreement wording; "Licensed but silent" tab is built either way |
| Q4 — retention for IP/URL | Retention Worker vars; case-hold maximum |
| Q5 — browser errors from portal/storefront | Wrapping portal/frontend shells with `CallHomeErrorBoundary` |
| Q6 — opt-out names | Already matches this spec; confirmation only |
| Q7 — notice and docs location | Notice placement and docs page path |
| Q8 — who gets `licence_viewer` | Role grants in Phase 5 |
| Q9 — privacy policy update before launch | Phase 6 cannot start until the updated policy is published |
| Q10 — counts in OSS mode | `counts` block in `oss` mode |
| Items marked **[legal]** in the draft | Controller name, LIA, processor terms, case-hold maximum |

Until those are answered the client ships default **off** behind the internal constant `CALL_HOME_DEFAULT_ENABLED = false`; only installs that set `OM_TELEMETRY_ENABLED_PREVIEW=true` (internal testing, undocumented) send anything.

Not blocked: Telemetry service setup, the `/track/instance` route, D1 schema, R2 lifecycle rules, the OM client package, opt-out mechanics, CLI, docs skeleton, errors pipeline — all testable end to end against a staging Telemetry service.

### Cross-document alignment

This spec and the privacy draft must describe the same system. As of this revision, the privacy draft (PR #12323, `cez/0e28f3c9`) still differs in these places, which need a follow-up commit there:

1. **§3.5 App URL source**: it names `getAppBaseUrl()` and `OM_TELEMETRY_INSTANCE_URL` → `NEXT_PUBLIC_APP_URL` → `APP_URL`. It should name `readConfiguredAppOrigins()` with `APP_URL` → `NEXT_PUBLIC_APP_URL` → `null`, and drop the `OM_TELEMETRY_INSTANCE_URL` override (see [App origin](#app-origin)).
2. **Related spec header**: it links the superseded June spec; it should link this spec.
3. **§3.3 error source**: it routes errors through a `TelemetryProvider.reportError` hook "so the existing redaction runs first". That hook exists only when `TELEMETRY_BACKEND` is on. This spec registers on the shared funnel and runs the same redaction helpers itself (see "Scrubbing" under `OmErrorReport`); the outcome the draft asks for is unchanged.
4. **§3.4 fail-safe contract**: it cites the June spec's 100 ms budget; this spec uses 3 s in the background (see "What changed").
5. **§3.2 transport**: it describes one `POST /track/:event` per usage event; this spec sends one check-in that Telemetry fans out into the same events with the same labels.

## API Contracts

| Route | Owner | Method | Auth | Request | Response |
|-------|-------|--------|------|---------|----------|
| `/api/call_home/browser-errors` | OM `call_home` | POST | None (public), IP rate limited | Browser error body | `204` |
| `/track/instance` | Telemetry ingest | POST | None; `instanceToken` binding; optional `x-om-signature` | `InstanceCheckin` | `202 {success, instanceToken?}`, `400` |
| `/track/error` | Telemetry ingest (existing) | POST | None | Existing schema | `202 {success, requestId, fingerprint}`, `400` |
| `/om/instances` (data route) | Telemetry api/panel | GET | Panel session, `licence_viewer` | filters, page | instance rows |
| `/om/instances/:installId/review` | Telemetry api/panel | PATCH | `licence_viewer` | `{ reviewState, note, caseHold?, caseHoldReason? }` | updated row |
| `/om/instances/:installId` | Telemetry api/panel | DELETE | global admin | — | `204` |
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
# Usage information (call-home telemetry) — on by default. Sends the OM version,
# enabled modules, aggregate counts and scrubbed errors to Open Mercato; with
# enterprise modules or a licence key, also this instance's public origin and IP.
# Docs: https://docs.openmercato.com/usage-information
# OM_TELEMETRY_DISABLED=true
# OM_TELEMETRY_ENDPOINT=https://stats.openmercatocloud.com
# OM_TELEMETRY_TIMEOUT_MS=3000
# OM_LICENSE_KEY=
```

The comment's second sentence follows the Q1 answer.

## Implementation Plan

Phases 1 and 2 can run in parallel once this contract is accepted. Each phase is shippable on its own; nothing sends data by default before Phase 6.

### Phase 0: Privacy rules (owner: Piotr + Patryk, outside code)
1. Answer the open questions in the privacy draft (Q1–Q10 and the **[legal]** items) and merge PR #12323.
2. Update this spec's changelog with the answers and set `CALL_HOME_SEND_ORIGIN` / `OM_IP_URL_SCOPE` and the retention vars accordingly.

### Phase 1: OM client foundation and opt-out (OM repo)
1. Scaffold `packages/call-home` (package.json, tsconfig, build, AGENTS.md, README) and module `call_home`; enable it in `apps/mercato/src/modules.ts` and the create-app template; `yarn generate`.
2. `resolveCallHomeState` with unit tests for every precedence branch, including `OM_ENABLE_TELEMETRY=false`, `DO_NOT_TRACK`, `package.json`, CI.
3. `install-id.ts` on instance-scope `moduleConfigService`; `app-origin.ts` on `readConfiguredAppOrigins()` with unit tests for origin-only output, local/private hosts → `null`, and `APP_URL` winning over `NEXT_PUBLIC_APP_URL`.
4. CLI `telemetry status|disable|enable|preview`.
5. First-run notice in create-app, `mercato init` summary and runtime log; `.env.example` + template block; upgrade-notes fragment (`OM_ENABLE_TELEMETRY` retired, new opt-out).
6. Docs page skeleton citing the privacy draft.
7. `CALL_HOME_DEFAULT_ENABLED = false` gate.

### Phase 2: Telemetry ingestion, licence store and retention (telemetry repo)
1. Migration: OM Core service (fixed UUIDv7), `om_instances`, `om_instance_checkins`, `om_instance_ips`, `om_licences`, `om_licence_access_log`.
2. `POST /track/instance`: DTO, rate limiting binding, observed IP (+ proxy handling), licence lookup (+ optional HMAC), instance token, `OM_IP_URL_SCOPE` handling, upsert, AE fan-out via `waitUntil`.
3. Per-IP rate limit on `/track/error` for the OM Core service.
4. Accept the OM event names in the registry for the OM Core service.
5. Licence store kept out of Explorer, generic data API, MCP and dashboards.
6. Retention: pruning in the daily cron with retention vars (privacy draft defaults); case-hold expiry; "delete install" admin action.
7. **R2 backups**: lifecycle rules on `telemetry-backups` (D1 backups 35 days, AE archives 13 months) and exclusion of the licence-store tables from D1 backups (or the same 35-day rule). Must land before any OM install sends IP/origin.
8. Tests with the repo's Miniflare harness.

### Phase 3: Check-ins (OM repo)
1. `collect.ts`: version, platform, `@open-mercato/*` modules + custom module count, enterprise modules (package-name rule), enterprise flags, providers, counts with per-query timeout, `licenceRelevant`, `appOrigin` per `CALL_HOME_SEND_ORIGIN`.
2. `sender.ts`: HTTPS check, timeout, fail-open.
3. Start check-in from the bootstrap hook (delayed, deduped); daily schedule in `setup.ts` + `workers/checkin.ts`.
4. Store `instance_token`, `last_status`.
5. Unit tests for collection (strict schema, no PII fields, `null` on failure) and sender (timeout, non-2xx, network error → no throw).

### Phase 4: Errors and enterprise usage counters (OM repo)
1. `@open-mercato/telemetry/redact` subpath (pure re-export of `serializeError`, `redactPii`, `redactUrl`).
2. `error-sink.ts` on `registerTelemetryErrorReporter`, scrubber per privacy draft §6.2 with its unit suite, `ErrorOutbox` with the §3.3 caps, shutdown flush.
3. `/api/call_home/browser-errors` route with rate limit and `openApi`.
4. `@open-mercato/call-home/browser`: `reportClientError`, `CallHomeErrorBoundary`; wire into `global-error.tsx` and the backend shell; template sync. Portal/frontend shells only after privacy draft Q5.
5. `registerCallHomeUsageProbe` + probes in SSO, agent orchestrator, record locks, backups, security (one line each in their `di.ts`, soft-optional so the enterprise packages do not hard-depend on call-home).

### Phase 5: Licence compliance view (telemetry repo)
1. `apps/api` data routes for instances, review/case hold, delete, licence import; access logging.
2. `licence_viewer` role in `roles.ts`.
3. Panel page `/om/instances` with both tabs, filters, grouping, DNS check, CSV export.
4. OM Core service dashboard widgets (versions, module adoption, errors).

### Phase 6: Default-on rollout (needs Phase 0)
1. Docs page text from privacy draft §7; publish the privacy policy update (privacy draft Q9).
2. Flip `CALL_HOME_DEFAULT_ENABLED` to `true`; remove `OM_TELEMETRY_ENABLED_PREVIEW`.
3. Release note + upgrade note stating telemetry is now on and how to disable it.
4. After rollout, move this spec to `enterprise/implemented/`. The June spec stays where it is, marked superseded.

### File manifest (OM repo)

| File | Action |
|------|--------|
| `packages/call-home/**` | Create (package, module, lib, browser entry, tests) |
| `packages/telemetry/package.json` + `src/redact.ts` | Modify / create — `./redact` subpath export |
| `apps/mercato/src/modules.ts` | Modify — enable `call_home` |
| `apps/mercato/src/app/global-error.tsx` | Modify — `reportClientError` |
| `packages/ui` backend shell layout | Modify — wrap with `CallHomeErrorBoundary` (soft-optional) |
| `packages/cli/src/lib/init-summary.ts`, `packages/create-app` | Modify — notice |
| `packages/enterprise/src/modules/*/di.ts` (5 modules) | Modify — usage probes |
| `apps/mercato/.env.example`, create-app template | Modify — env block |
| `apps/docs/docs/framework/runtime/usage-information.mdx` | Create |
| `upgrade-notes/unreleased/<date>-usage-telemetry.md` | Create |

### Integration coverage (required, OM repo)

Against a mock Telemetry endpoint (local HTTP server; `OM_TELEMETRY_ENDPOINT=http://127.0.0.1:<port>`):
- `OM_TELEMETRY_DISABLED=true`, `DO_NOT_TRACK=1`, `package.json` key, `OM_ENABLE_TELEMETRY=false` → no request of any kind; browser route returns `204` and sends nothing.
- Daily worker run → exactly one `/track/instance` request; body passes the strict `instanceCheckinSchema`; `licenseKey` only with `OM_LICENSE_KEY`.
- `APP_URL=https://shop.example.com/admin?x=1` with enterprise modules on → `appOrigin = "https://shop.example.com"`; `APP_URL=http://localhost:3000` → `appOrigin: null`, `appOriginLocal: true`.
- No enterprise modules, no licence key, `CALL_HOME_SEND_ORIGIN = 'licence_relevant'` → `appOrigin: null`, `licenceRelevant: false`.
- `OM_ENABLE_ENTERPRISE_MODULES=true` → `enterpriseModules` non-empty, `licenceRelevant: true`.
- Custom app module enabled → not in `enabledModules`, counted in `customModuleCount`.
- Mock endpoint sleeping past the timeout, returning `500`, or unreachable → worker job succeeds; `last_status = failed`.
- An API route that throws and calls `reportError` with a `code` → one `/track/error` with that code, scrubbed message, basename-only frames; a burst of 50 identical errors → at most 10 reports in the hour.
- `POST /api/call_home/browser-errors` → one `/track/error` with `runtime: web`; 11th request in a minute from one IP is accepted with `204` and not forwarded.
- `yarn mercato telemetry disable` then `status` → disabled, source `package_json`.

Telemetry repo: Miniflare tests for `/track/instance` validation, token binding, licence statuses, rate-limit drop, proxy IP handling, `OM_IP_URL_SCOPE` both values (IP/origin discarded for a non-relevant install under `licence_relevant`), pruning, case-hold expiry, delete-install, and access logging.

## Risks & Impact Review

### Data Integrity Failures
- OM side writes only its own instance config keys; no business data is touched. A lost `instance_token` (DB restore) makes later check-ins `token_mismatch`; the view shows that state and an admin can reset the token.

### Cascading Failures & Side Effects
- A slow or down Telemetry endpoint affects only background timers and one daily job, all bounded by the timeout and fail-open. The outbox is bounded in memory.

### Tenant & Data Isolation Risks
- Counts are install-wide totals. No tenant or organisation ids, names or row data leave the install. Error context carries route shapes only. Probes are restricted to single numbers.

### Migration & Deployment Risks
- No OM migration. New module enabled by default in the app and template: existing installs upgrading get it, which is the intended behaviour once Phase 6 ships, and the reason the default stays off until then.

### Operational Risks
- Telemetry D1 growth: one row per install per day in `om_instance_checkins`, bounded by retention. Error volume bounded by OM-side caps and Telemetry's per-group cap. R2 backups bounded once the lifecycle rules land.

### Risk Register

#### Personal data in error messages
- **Scenario**: A thrown message includes an email or customer name and is sent to Telemetry.
- **Severity**: High.
- **Affected area**: privacy / GDPR.
- **Mitigation**: existing `redactPii`/`redactUrl` plus the §6.2 scrubber and its crafted-input test suite; messages and stacks dropped for custom app modules; Telemetry fingerprints without message details when a `code` is present.
- **Residual risk**: free-form text can still slip past patterns in core-module messages; accepted per privacy draft §6.2.

#### Retention defeated by backups
- **Scenario**: IP/origin rows are pruned from D1 after 90 days but survive in R2 backups indefinitely.
- **Severity**: High (GDPR storage limitation).
- **Affected area**: Telemetry R2 `telemetry-backups`.
- **Mitigation**: Phase 2 step 7 lifecycle rules and licence-store exclusion, required before any install sends IP/origin.
- **Residual risk**: up to 35 days of backup copies after deletion; documented in the policy.

#### Wrongly flagging a customer as unlicensed
- **Scenario**: Someone sends forged check-ins with a competitor's origin, or a staging install of a licensed customer runs without the key.
- **Severity**: Medium (commercial/reputational).
- **Affected area**: licence compliance process.
- **Mitigation**: IP + AS org and DNS check shown with the origin, `environment` filter, local hosts withheld, review states, "same host has a licensed install" hint; nobody acts on the view without manual review.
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

Privacy and legal questions live in the privacy draft (Q1–Q10) and are not repeated here. These are the implementation questions this spec leaves open.

1. **Should `development` installs (local `yarn dev`) send data?** Recommended: yes, tagged `environment: development`, excluded from the licence view by default. They are the adoption signal; their origins are mostly local and therefore `null` anyway. CI and `NODE_ENV=test` never send.
2. **Licence registry: table import or signed keys?** Recommended: start with the hashed `om_licences` table (Phase 5, no change to how keys are issued). Later, signed keys (Ed25519) let OM validate offline and show licence status in the admin UI; that is a separate spec.
3. **HMAC signature for enterprise check-ins in v1?** Recommended: yes, it is cheap and lets the licence view trust the `enterprise` mode; it needs the key-derivation scheme agreed with whoever issues licence keys. If that is not ready, ship without it and treat `mode` as a claim.
4. **Verify URL ownership actively (Telemetry fetches `{appOrigin}/api/call_home/verify`)?** Recommended: not in v1. The DNS check on review covers most cases without Telemetry calling into customer networks, which would need its own privacy review.
5. **Show the telemetry state in the OM admin UI (System status page)?** Recommended: yes, small read-only card in a later iteration (state, source, last check-in, docs link). Not required for v1; the CLI covers it.
6. **Capture `window.onerror` / `unhandledrejection` in the browser?** Recommended: no in v1; boundaries only. Add later behind the same flag with a same-origin stack filter if boundary data proves too thin.
7. **Where does the Telemetry admin import licence keys from?** Recommended: a CSV export from the billing/CRM system, uploaded by an admin; automate once the source system is known.
8. **Should the OM Core Telemetry service id be secret?** Recommended: no. It is public by design in Telemetry; protection comes from rate limits, token binding, signatures and the licence table.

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
| root AGENTS.md | Validate inputs with zod | Compliant | All three bodies, strict |
| root AGENTS.md | Boolean parsing via shared helper | Compliant | `parseBooleanWithDefault` |
| root AGENTS.md | Never hard-code user-facing strings | Compliant | CLI strings via CLI i18n; runtime lines are operator logs |
| root AGENTS.md | Mirror `apps/mercato` app/env changes into create-app | Compliant | Listed in Phases 1 and 4 |
| packages/telemetry AGENTS.md | Never add sampling to `reportError` | Compliant | Funnel unchanged; downstream sink with counted drops |
| packages/telemetry AGENTS.md | Never expose the collector endpoint/credential to the browser | Compliant | Browser posts same-origin only |
| packages/telemetry AGENTS.md | Keep `@open-mercato/telemetry` default-unloaded | Compliant | Separate package; the new `./redact` subpath is pure and loads no runtime or OTel code |
| packages/core AGENTS.md | API routes export `openApi` | Compliant | Browser intake route |
| BACKWARD_COMPATIBILITY.md | Additive contract changes | Compliant | New module, route, subpath export, env vars, CLI command; `OM_ENABLE_TELEMETRY` never shipped |

### Verdict
Ready for implementation of Phases 1–5 behind the default-off gate. Phase 6 is blocked on the privacy draft's open questions (Phase 0).

## Changelog
### 2026-12-11 (rev 2)
- Aligned with the privacy rules draft (PR #12323): app origin via `readConfiguredAppOrigins()` (`APP_URL` → `NEXT_PUBLIC_APP_URL`), origin only, `null` for local/private hosts; IP/origin storage scope made switchable for privacy draft Q1 on both client and server; R2 backup lifecycle and deletion-on-request added to the Telemetry phase; event names, dimensions, custom-module counting, error caps and scrubbing taken from the draft; browser errors limited to the backend UI pending Q5; privacy blockers now point at the draft's open questions; list of places where the draft still differs.

### 2026-12-11
- Initial specification. Supersedes `2026-06-04-usage-telemetry-phone-home.md`: target is the existing Telemetry system, opt-out default, IP + `APP_URL` for licence checks, errors added, package renamed to `@open-mercato/call-home` to avoid the `telemetry` module id clash.
