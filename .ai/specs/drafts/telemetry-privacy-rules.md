# OM Core Call-Home Telemetry — Privacy Rules (draft for review)

**Date:** 2026-12-11
**Status:** Draft — for review and agreement by Piotr Karwatka
**Related spec:** [`.ai/specs/enterprise/2026-06-04-usage-telemetry-phone-home.md`](../enterprise/2026-06-04-usage-telemetry-phone-home.md) ("phone-home spec" below)
**Receiving system:** the Telemetry stack (`telemetry-ingest` / `telemetry-api` / `telemetry-panel` on Cloudflare Workers)

This document sets the privacy rules that the call-home implementation in OM Core and the Telemetry
service must follow. It is not legal advice; points marked **[legal]** need confirmation by counsel
before the privacy policy text is published.

## 1. TL;DR

- Call-home telemetry is **on by default (opt-out)** in both OSS and enterprise mode, disclosed on first
  run and in the docs, and switched off with one env var, a `package.json` key or a CLI command.
- **Disabled means silent**: no request, no DNS lookup, no "opted out" ping.
- Everything is keyed by a random **install id**. No end-user data, no customer records, no request
  payloads, no secrets ever leave the instance.
- The **instance IP and app URL** are personal data under GDPR. We propose to keep them only in a
  separate, access-restricted **licence store**, and — as data minimisation — to store them for OSS
  instances **only when enterprise features are in use** (the only case licence enforcement needs).
- Legal basis: **legitimate interest** (Art. 6(1)(f) GDPR) for product analytics and for licence
  enforcement; **contract** (Art. 6(1)(b)) for licensed enterprise customers.
- Telemetry already enforces 90-day raw events and 30-day error reports, but has **no authentication on
  ingestion, no place to store IP/URL, and unbounded R2 backups** — all three need work before launch
  (section 8).

## 2. Terms and actors

| Term | Meaning |
|------|---------|
| Instance | One running OM installation (app + workers), self-hosted by an operator |
| Operator | The company or developer running the instance — the data subject for IP/URL when the operator is an individual or a sole trader |
| End user | A staff user, customer or portal user of the operator's OM instance — **never a telemetry data subject** |
| OSS mode | No `OM_LICENSE_KEY` set |
| Enterprise mode | `OM_LICENSE_KEY` set |
| Install id | Random UUID generated once per instance and stored locally (`installId` in the phone-home spec) |
| Controller | The Open Mercato legal entity (**[legal]** exact entity name for the policy) |
| Processor | Cloudflare (Workers, D1, Analytics Engine, R2, Workers Logs, Email Sending) |

`TELEMETRY_BACKEND` / `OTEL_*` (OM's existing OpenTelemetry export to the **operator's own** backend,
`packages/telemetry`) is a different feature. Call-home must not read from it, send through it, or be
switched by it, and the docs must keep the two apart ("usage information" vs "observability").

## 3. Inventory: what is collected

### 3.1 Common envelope (every event and error report)

| Field | Value | OSS | Enterprise |
|-------|-------|-----|-----------|
| `service` | Telemetry service id of "Open Mercato Core" (fixed UUIDv7) | ✓ | ✓ |
| `indexKey` / `user.id` | Install id (random UUID; **never** an end-user or account id) | ✓ | ✓ |
| `version` | OM version (`@open-mercato/core` package version) | ✓ | ✓ |
| `platform` | OS family (`linux`, `darwin`, `win32`) | ✓ | ✓ |
| `runtime` | Which part sent it: `app`, `worker`, `cli`, `web` (relayed browser error) | ✓ | ✓ |
| Request metadata seen by Cloudflare | Source IP (transient), `country` and `user_agent` in Workers Logs | ✓ | ✓ |

### 3.2 Usage events (Telemetry `POST /track/:event`)

Sent from server-side code only, aggregated, at most once per day per event/label unless noted.

| Event | `label` | `value` | When | OSS | Enterprise |
|-------|---------|---------|------|-----|-----------|
| `instance_started` | `oss` / `enterprise` | 1 | Process start of app/worker (one per process start) | ✓ | ✓ |
| `module_enabled` | module id from the module registry (e.g. `sales`) | 1 | Daily, one per enabled module | ✓ | ✓ |
| `enterprise_feature_used` | enterprise module/feature id | number of uses that day (local counter) | Daily, only for features used that day | ✓ (if enterprise modules enabled) | ✓ |
| `runtime_info` | Node major version, DB engine (`postgres`), queue/cache provider id | 1 | Daily | ✓ | ✓ |

Rules: `label` holds only values from a fixed, code-reviewed list (module ids, provider ids, feature
ids) — never free text, never anything derived from data, tenants or URLs. Custom app modules
(`apps/*/src/modules/*`) are reported as a count (`custom_modules_enabled`, `value` = count), not by
name, because module names in a private app can reveal the customer's business.

### 3.3 Errors (Telemetry `POST /track/error`)

| Field | Content | Notes |
|-------|---------|-------|
| `error.type` | Error class name | |
| `error.code` | `module.reason` code from `reportError` | Already enforced shape, low cardinality |
| `error.message` | Scrubbed message (section 6.2) | ≤ 2048 chars |
| `error.stack` | Scrubbed frames: function + file basename only | Only frames from `@open-mercato/*` packages; app-local frames become `<app>` |
| `context` | Allow-listed keys only: `module`, `code`, `runtime`, `route` (route **shape**, e.g. `/backend/sales/orders/:id`), `kind` (`server`, `boundary`, `unhandled`) | No other attributes |
| `user.id` | Install id | Never the signed-in OM user |

Sources: the `reportError` funnel on the server (via a `TelemetryProvider.reportError` hook, so the
existing redaction runs first) and the backend UI error boundary. **Browser errors are relayed through
the OM server** (same-origin endpoint), never posted from the browser to Telemetry — otherwise every
end user's browser IP and user agent would reach Telemetry. Rate limit per instance: at most 10 reports
per fingerprint per hour and 100 per hour in total; the rest are counted, not sent.

Errors thrown in custom app modules are sent as type + code only (no message, no stack), since their
messages are outside our review.

### 3.4 Aggregated counters and daily report (phone-home spec `TelemetryReport`)

Daily, from the queue worker, under the phone-home spec's fail-safe contract (100 ms budget, fail-open).

| Field | OSS | Enterprise | Personal data? |
|-------|-----|-----------|----------------|
| `installId`, `mode`, `sentAt` | ✓ | ✓ | Pseudonymous id (see 4) |
| `licenseKey` | — | ✓ (hashed on arrival; raw key never stored) | Not personal; identifies the licensee company |
| `instance.version`, `instance.edition` | ✓ | ✓ | No |
| `health.status` | ✓ | ✓ | No |
| `counts.users / organizations / tenants` | ✓ | ✓ | No (global `COUNT(*)` only) |
| `counts.customers / salesOrders / catalogProducts` | ✓ | ✓ | No (global `COUNT(*)` only) |
| `enabledModules` | ✓ (custom modules as count only) | ✓ | No |
| `instance.url` | See 3.5 | ✓ | **Yes** |
| `instance.serverIpHint` | **Dropped** — the client does not send it | **Dropped** | — |
| Observed source IP | See 3.5 | ✓ | **Yes** |

### 3.5 Instance IP and app URL

**App URL source.** OM resolves its public base URL in `getAppBaseUrl()`
(`packages/shared/src/lib/url.ts`): `NEXT_PUBLIC_APP_URL`, then `APP_URL` (documented in
`apps/mercato/.env.example` as "Public URL used in emails and onboarding flows"). The worker has no
request, so the report uses `OM_TELEMETRY_INSTANCE_URL` (phone-home spec override) → `NEXT_PUBLIC_APP_URL`
→ `APP_URL` → `null`.

**Minimisation applied on the client before sending:**
- Send the **origin only** (`scheme://host[:port]`): no path, query, fragment or `user:pass@`.
- Hosts that are `localhost`, `*.local`, `*.localhost`, loopback or private ranges (RFC 1918, ULA) are
  sent as `null` with `instance.local = true`. Development machines are the bulk of OSS installs and
  their URLs carry no licence signal.

**IP source.** The client sends no IP. Telemetry takes the observed source IP from the request
(`CF-Connecting-IP`) at ingestion, only for the daily report.

**When IP and URL are stored (proposal):**

| Situation | URL stored | IP stored |
|-----------|-----------|-----------|
| Enterprise mode | ✓ | ✓ |
| OSS mode, enterprise modules enabled (`OM_ENABLE_ENTERPRISE_MODULES=true` or any enterprise module in `enabledModules`) | ✓ | ✓ |
| OSS mode, no enterprise modules | — (not stored, only `instance.local` flag) | — (not stored) |

The 2026-12-11 decision says the report carries IP and URL; the table above keeps that but stores them
only where the licence purpose applies. See open question Q1.

### 3.6 Summary by mode

| Data | OSS, no enterprise modules | OSS, enterprise modules on | Enterprise (`OM_LICENSE_KEY`) |
|------|----------------------------|----------------------------|-------------------------------|
| Usage events | ✓ | ✓ | ✓ |
| Errors | ✓ | ✓ | ✓ |
| Daily report counters | ✓ | ✓ | ✓ |
| Licence key (hashed) | — | — | ✓ |
| App URL (origin) | — | ✓ | ✓ |
| Instance IP | — | ✓ | ✓ |

## 4. Classification, purpose, legal basis, retention, access

Pseudonymous data (install id and everything keyed by it) is still personal data under GDPR when it can
be linked to an operator who is a natural person; we treat it as such, at low risk, since it is linked
to nothing else unless IP/URL are stored.

| Data point | Personal data? | Purpose | Legal basis | Retention (proposal) | Access |
|------------|---------------|---------|-------------|----------------------|--------|
| Install id | Pseudonymous | Count installs, dedupe | 6(1)(f) — product analytics | With the data it keys | Telemetry viewers of the OM Core service |
| Usage events (raw) | Pseudonymous | Product analytics: adoption, versions, modules | 6(1)(f) — product analytics | 90 days (Analytics Engine, existing) | Telemetry viewers of OM Core service |
| Daily rollups | No (no install id) | Long-term trends | 6(1)(f) | Indefinite (existing) | Telemetry viewers |
| Error reports | Pseudonymous; scrubbed | Find and fix OM bugs | 6(1)(f) — product quality | 30 days (D1, existing); Workers Logs per Cloudflare plan (**verify**, ≤ 7 days expected) | Telemetry editors/viewers of OM Core service |
| Daily report counters | Pseudonymous | Analytics; enterprise seat/usage verification | 6(1)(f); 6(1)(b) for licensees | Raw reports 13 months; latest snapshot while the install reports + 90 days | OM Core service members; licence store: licence role only |
| Licence key hash | Company data, not personal | Billing / licence verification | 6(1)(b) | Licence term + 12 months | Licence role only |
| App URL (origin) | **Yes** | Licence enforcement: find enterprise use without a valid licence | 6(1)(f) — licence enforcement / protection of IP rights; 6(1)(b) for licensees | Latest value, overwritten daily; history 90 days; deleted 90 days after the install's last report. If a licence case is opened: kept for the case, max. 3 years **[legal]** | Licence role only |
| Instance IP | **Yes** | Same as URL; corroborates URL | Same as URL | Same as URL | Licence role only |
| Cloudflare request metadata (IP in transit, `country`, `user_agent` in logs) | Yes (transient) | Delivery, abuse protection | 6(1)(f) — security | Workers Logs retention (**verify**) | Cloudflare account admins |

A legitimate interest assessment (LIA) should be written once for analytics and once for licence
enforcement **[legal]**. ePrivacy Art. 5(3) (storing the install id on the operator's server) is
treated as out of scope or covered by the first-run notice + opt-out, as Next.js, Strapi and Gatsby do
**[legal]**.

## 5. Opt-out rules (Strapi-style)

Strapi reference (from its usage-information docs; the page could not be re-fetched while drafting, so
re-check names): Strapi collects an anonymous project id and system info, and is turned off with
`"telemetryDisabled": true` in `package.json`, an env var, or the `telemetry:disable` CLI command.

### 5.1 How to turn it off

Any one of these disables **all** call-home telemetry (usage events, errors, daily report, IP/URL):

1. Env var `OM_TELEMETRY_DISABLED=true` (the phone-home spec's kill switch; parsed with
   `parseBooleanToken`).
2. `package.json` of the app: `"openMercato": { "telemetryDisabled": true }`.
3. CLI: `yarn mercato telemetry disable` (writes the `package.json` key), `yarn mercato telemetry enable`,
   `yarn mercato telemetry status` (prints mode, install id, what would be sent, and which setting
   decided it).
4. `DO_NOT_TRACK=1` (community convention, honoured as an alias).
5. Automatic: `NODE_ENV=test` and CI (`CI=true`) never send, to keep test runs out of the data.

### 5.2 Resolution order and interplay with the phone-home spec

The phone-home spec makes OSS mode opt-in (`OM_ENABLE_TELEMETRY=true`); the 2026-11-24 decision makes it
opt-out. Proposed resolution, first match wins:

1. Any disable setting from 5.1 → **disabled**.
2. `OM_ENABLE_TELEMETRY=false` → **disabled** (kept as a backward-compatible alias of the kill switch).
3. `OM_LICENSE_KEY` set → **enterprise mode**.
4. Otherwise → **OSS mode** (on by default; `OM_ENABLE_TELEMETRY=true` becomes a no-op).

The phone-home spec and `apps/mercato/.env.example` must be updated accordingly (default ON, documented
off switch). The kill switch wins in enterprise mode too; licence verification for an enterprise
instance that disables telemetry is a contract matter (open question Q3), not a technical override.

### 5.3 What is sent when disabled

**Nothing.** No usage event, no error, no daily report, no "opted out" event, no DNS lookup or
connection to the Telemetry host. The daily worker is not scheduled. The install id may stay on disk
but is never sent. Disabling is not reported to us — so we cannot count opt-outs; that is accepted.

### 5.4 First-run notice

Shown once per install (marker stored with the install id), on the first `yarn dev` / `yarn mercato`
start and in the `create-app` scaffold output; also logged at `info` on every app start in one line
(`Usage telemetry: on (oss). Disable: OM_TELEMETRY_DISABLED=true`). Not shown when disabled.

> **Open Mercato collects anonymous usage information**
> To improve Open Mercato, we collect anonymous usage data: the OM version, enabled modules, record
> counts, and errors with personal data removed. We never collect your customers' data, your users'
> data, or request contents. If enterprise modules or a licence key are in use, we also store this
> instance's public URL and IP address to verify licensing.
> Learn more: https://docs.openmercato.com/usage-information
> To turn it off, set `OM_TELEMETRY_DISABLED=true` or run `yarn mercato telemetry disable`.

## 6. What must never be sent, and how errors are scrubbed

### 6.1 Never sent

- Customer or business records: names, addresses, emails, phone numbers, orders, products, prices,
  documents, files, custom field values, search queries.
- Any end-user data: staff users, customers, portal users — ids, emails, names, IPs, user agents,
  sessions, roles.
- Tenant or organisation ids or names (counts only).
- Secrets: env values, licence keys in clear (only enterprise `licenseKey` over TLS, hashed on
  arrival), passwords, tokens, API keys, cookies, `Authorization` headers, DB/Redis URLs, KMS material.
- Request or response payloads, headers, query strings, SQL text or parameters, job payloads, event
  payloads.
- Full URLs or paths with ids (route shapes only); the app URL beyond its origin.
- Stack traces with absolute file paths (they contain OS user names), source lines, local variables or
  `cause` objects' properties.
- Anything from the operator's OTel pipeline, logs, or `.env`.
- IP from the client side (Telemetry observes it only for the daily report).

### 6.2 Error scrubbing pipeline (in OM, before sending)

1. Start from the `reportError` input that is already serialised and redacted by `redactPii` /
   `redactUrl` (`packages/telemetry/src/facade/redact.ts`: emails, auth headers, bearer tokens, query
   values, credential-like path segments).
2. **Message:** additionally replace quoted values, UUIDs, long digit runs and anything URL-shaped with
   placeholders; truncate to 2048. Errors from custom app modules: message dropped.
3. **Stack:** keep only `function (file basename)` for frames inside `@open-mercato/*`; replace other
   frames with `<app>` / `<dependency>`; drop line content, absolute paths and query strings; max 20
   frames.
4. **Context:** allow-list only (3.3); unknown keys are dropped, never forwarded.
5. **Fingerprint:** use `error.code` where present so grouping does not need message details.
6. A unit test suite asserts that crafted errors (emails, tokens, file paths with a user name, SQL
   with values, customer names in quotes) leave the scrubber clean; any change to the payload schema
   needs review by the privacy owner.

Telemetry's own grouping already strips line numbers, directories and query strings when fingerprinting;
that is defence in depth, not a substitute.

## 7. Proposed docs / privacy policy text

For `apps/docs/docs/.../usage-information.mdx`, linked from the README, the first-run notice and the
OM privacy policy.

> ## Usage information: what we collect and how to turn it off
>
> Open Mercato sends a small amount of usage information to the Open Mercato team. It helps us see which
> versions and modules are used, find and fix bugs, and verify enterprise licensing. It is on by
> default and you can turn it off at any time.
>
> **What we collect**
> - A random installation id created when Open Mercato first runs. It is not linked to you or your
>   users.
> - The Open Mercato version, operating system, Node.js version, database and queue type.
> - Which modules are enabled, and how often enterprise features are used each day.
> - Once a day: the number of users, organisations, tenants, customers, sales orders and products —
>   totals only, never the records themselves.
> - Errors raised by Open Mercato, with personal data, file paths and values removed.
> - If you use enterprise modules or have a licence key: your instance's public URL (domain only) and
>   the IP address it reports from, to verify licensing. Local development addresses (`localhost`,
>   private networks) are never stored.
>
> **What we never collect**
> Your customers' or users' data, business records, request contents, passwords, keys or other
> secrets, or your configuration.
>
> **How to turn it off**
> Do any one of these:
> - set `OM_TELEMETRY_DISABLED=true` in your environment;
> - add `"openMercato": { "telemetryDisabled": true }` to your app's `package.json`;
> - run `yarn mercato telemetry disable`.
>
> When it is off, Open Mercato sends nothing at all — not even a notice that you opted out.
> `DO_NOT_TRACK=1` is respected too, and nothing is sent from tests or CI.
>
> **How long we keep it**
> Raw usage events: 90 days; error reports: 30 days; daily totals without an installation id: kept
> for long-term trends. Instance URL and IP address: deleted 90 days after your instance last
> reported, unless needed for an open licensing matter.
>
> **Who can see it and where it is stored**
> Only the Open Mercato team, with access limited by role; URL and IP only by the people responsible
> for licensing. The data is processed on Cloudflare's infrastructure.
>
> **Your rights**
> The legal basis is our legitimate interest in improving Open Mercato and enforcing its licence
> (and, for enterprise customers, the licence agreement). You can object at any time by turning
> telemetry off. To access or delete data about your instance, contact [privacy contact] with the
> installation id shown by `yarn mercato telemetry status`.

The OM privacy policy needs a matching section (controller, purposes, legal bases, categories,
retention, Cloudflare as processor with international transfer basis, rights, contact) **[legal]**.

## 8. Telemetry-side storage rules

### 8.1 What exists today (read from the Telemetry repo)

- Ingestion (`telemetry-ingest`) is a public, **unauthenticated** endpoint; it accepts events for known
  service ids only (unknown ones are dropped with `202`).
- Raw events: Analytics Engine, 90 days. Daily rollups in D1: kept forever, keyed by service, event,
  version, platform, runtime, label (no `indexKey`).
- Error reports: D1, 30 days, pruned by the daily cron; full reports also in Workers Logs wide events
  (with `country`, `user_agent`).
- **No field or table holds IP or URL.** The metric `label` (≤ 64 chars, restricted charset) cannot
  carry a URL, and the source IP is not stored (only `country` in logs).
- Backups: daily D1 backup and Analytics Engine archives (including `indexKey`) to R2
  `telemetry-backups`, with **no retention set** — this defeats the 90-day raw-event retention.
- Access: panel sign-in by emailed code; roles viewer/editor/admin; per-service membership
  (`service_viewer/editor/admin`); global admins see every service; MCP access by personal token.
- Deletion: tombstones for events, group deletion for errors, service removal; exclusion of ids.

### 8.2 Rules to add

1. **Separate licence store.** A new D1 table (e.g. `om_instances`: `install_id`, `mode`,
   `license_key_hash`, `url_origin`, `observed_ip`, `first_seen_at`, `last_seen_at`, `case_hold`) fed
   only by the daily report endpoint. Not exposed through the Explorer, the generic data API, MCP or
   dashboards.
2. **Access control.** A dedicated permission (e.g. `licence_viewer`) granted per account; OM Core
   service membership does **not** imply it; global admin grants it explicitly. Every read of the
   licence view is logged with the actor (wide event `actor.email`).
3. **Retention jobs** (daily cron): overwrite latest IP/URL; delete history rows > 90 days; delete
   rows 90 days after `last_seen_at` unless `case_hold`; `case_hold` requires a reason and expires
   after 3 years max **[legal]**. Raw daily reports > 13 months deleted.
4. **Backups.** R2 lifecycle rule: D1 backups 35 days; licence-store tables either excluded from
   backups or covered by the same 35 days; Analytics Engine archives 13 months (or decide they hold no
   `indexKey`).
5. **Deletion on request.** Admin action: delete everything for an install id (licence store, error
   reports by `user.id`, tombstone for `indexKey`, exclusion going forward).
6. **Ingestion auth and anti-abuse.**
   - Enterprise reports: HMAC signature of the body with a key derived from the licence key (header
     `x-om-signature`), verified against the licence registry; unsigned enterprise reports are stored
     as OSS.
   - OSS: no secret is possible in open source, so treat all OSS data as untrusted: per-IP and
     per-install rate limits (Workers rate limiting, as the panel's sign-in already does), strict zod
     schemas and allow-listed labels, payload size caps, schema rejection of unknown fields.
   - Licence findings are leads, not proof: a URL can be spoofed by anyone posting a report. Before any
     licence action, verify the URL independently (DNS of the origin resolves to or near the observed
     IP; the site responds as OM). Never act on telemetry alone.
7. **Errors from OM Core** keep the existing 30-day store; access through OM Core service membership.
8. **Processor terms.** Cloudflare DPA and transfer mechanism recorded in the record of processing
   activities **[legal]**.

## 9. Open questions for Piotr (with recommendations)

| # | Question | Recommendation |
|---|----------|----------------|
| Q1 | Store IP/URL for **every** OSS instance, or only where enterprise modules are enabled? | Only where enterprise modules are enabled or a licence key is set. It serves the licence purpose fully, keeps most hobby/dev installs out of personal-data scope and makes the legitimate-interest case much stronger. |
| Q2 | Is OSS telemetry on by default, overriding the phone-home spec's opt-in `OM_ENABLE_TELEMETRY=true`? | Yes, opt-out as decided on 2026-11-24; keep `OM_ENABLE_TELEMETRY=false` as an alias of the kill switch and update the phone-home spec and `.env.example`. |
| Q3 | Can an enterprise licensee disable telemetry? | Yes, technically (kill switch always wins). The licence agreement requires either telemetry on or a periodic manual usage report — a contract term, not code. |
| Q4 | Retention for IP/URL? | 90 days after last report; up to 3 years only while a licence case is open (counsel to confirm the period). |
| Q5 | Frontend errors: backend admin only, or also storefront/portal? | Backend admin UI only for v1, relayed via the OM server; portal/storefront later after review, since those browsers belong to the operator's customers. |
| Q6 | Name the opt-out surfaces as `OM_TELEMETRY_DISABLED`, `"openMercato": { "telemetryDisabled": true }`, `yarn mercato telemetry disable/enable/status`? | Yes; also honour `DO_NOT_TRACK=1` and skip CI/test. |
| Q7 | Where do the first-run notice and docs live? | Notice: CLI first start + `create-app` output + one-line info log; docs: `apps/docs` "Usage information" page linked from README and the privacy policy. |
| Q8 | Who gets the licence-store permission? | Named people in licensing/legal (2–3 accounts), not all OM Core service members. |
| Q9 | Does the OM privacy policy need an update before launch? | Yes — IP/URL processing and the licence-enforcement purpose must be in it before the first release that sends them; telemetry ships disabled in code until the policy is live. |
| Q10 | Do we send counts of users/tenants in OSS mode? | Yes, they are not personal data and are the main adoption signal; never per-tenant. |

## Changelog

### 2026-12-11
- First draft for review.
