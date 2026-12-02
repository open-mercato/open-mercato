# Sales Quote View Tracking, Printable PDF and Portal Quote Links

- **Scope:** OSS — `packages/core/src/modules/sales` (owner), with narrow, additive touches in `directory` (Phase 2), `customer_accounts` + `portal` + the app/template `(frontend)` catch-all (Phases 3–4)
- **Status:** Draft — design only, not implemented
- **Risk / Priority (proposed):** `risk-medium` (new anonymous write endpoints, privacy-sensitive data) · `priority-medium`
- **Related specs:** [`2026-11-03-sales-quote-cc-recipients.md`](2026-11-03-sales-quote-cc-recipients.md), [`2026-11-04-sales-quote-send-refresh.md`](2026-11-04-sales-quote-send-refresh.md), [`2026-11-04-issue-8140-default-quote-validity.md`](2026-11-04-issue-8140-default-quote-validity.md), [`2026-06-08-organization-sidebar-logo.md`](2026-06-08-organization-sidebar-logo.md), [`2026-08-10-document-generators.md`](2026-08-10-document-generators.md), [`enterprise/2026-11-13-per-tenant-branding.md`](enterprise/2026-11-13-per-tenant-branding.md), [`2026-04-21-portal-page-nav-metadata.md`](2026-04-21-portal-page-nav-metadata.md)

## TLDR

**Key Points:**
- When a seller sends a quote, the customer opens it either through the existing public token link (`/quote/{token}`) or — when the recipient has a customer-portal account linked to the quote's customer — through a new portal quote page. Both surfaces record **when** the quote was viewed and **for how long** (active, visible time), and both let the customer **save the quote as a PDF** that carries the seller organization's logo.
- Sellers see a **Customer views** tab under the quote (and, after conversion, under the resulting order): first/last view, total viewing time, and one row per visit.

**Scope:**
- Phase 1 — View tracking on the public link: per-organization opt-in setting (default **off**), visitor notice, heartbeat-based duration measurement, `sales_quote_views` table, backoffice tab, retention purge.
- Phase 2 — Customer-facing quote document with the organization logo and a print stylesheet; "Save as PDF" uses the browser's print-to-PDF. `directory` gains an anonymously-readable logo upload so the logo renders for unauthenticated viewers.
- Phase 3 — Portal quote list + detail + accept pages for portal users, tracked with channel `portal`.
- Phase 4 — The send route routes the email link to the portal for recipients with a linked portal account; portal login honors a validated `returnTo` so the deep link survives sign-in.

**Concerns:**
- Recording an external person's viewing behaviour is personal data. It is opt-in per organization, disclosed on the page, minimised (no IP, no user agent, no cookies/local storage), and purged after a configurable retention window.
- Durations are an estimate (±1 heartbeat interval, no tracking without JavaScript, link forwarding is indistinguishable from the recipient). The UI labels them accordingly.
- "Save as PDF" in the default design is the browser's print-to-PDF, not a server-generated file (see Q2).

## Open Questions

Each question has a proposed default that the rest of the spec already applies. Answering differently changes only the sections named in the question.

- **Q1 — One spec or three?** View tracking, the printable PDF and the portal variant are independently deployable. **Default: one spec, four phases, one PR per phase**, because all three share one customer-facing quote surface (`QuoteDocumentView`) and one tracking contract, and the client requirement ties them together. If maintainers prefer, Phases 2 and 3–4 can be lifted into their own specs without design changes.
- **Q2 — PDF mechanism.** A server-rendered PDF file needs either the not-yet-implemented `document-generators` engine (`@react-pdf/renderer`) or `pdf-lib` + `@pdf-lib/fontkit` + a bundled Unicode font (new production dependency; `pdf-lib`'s standard fonts cannot encode characters outside WinAnsi such as `ą`, `ł`, `ő`). **Default: browser print-to-PDF from a print-optimized page** (no new dependency, Unicode-safe, identical on both surfaces). If a downloadable server file is mandatory, Phase 2 becomes "register a customer-facing `sales.offer` template once `document-generators` ships" and depends on that spec.
- **Q3 — Anonymously readable logo.** Organization logos uploaded through `/backend/directory/branding` land in the private attachments partition, which returns 401 to anonymous viewers. **Default: Phase 2 adds `POST /api/directory/organization-branding/logo`, storing the logo in a new public, unscoped `organizationLogos` partition (same pattern as `forms` `formLogos`).** External `https` logo URLs keep working unchanged. Alternative: wait for the enterprise per-tenant branding provider.
- **Q4 — Privacy defaults.** **Default: tracking is off until an organization enables it; retention 365 days (range 30–1095); the visitor notice is always shown while tracking is on and cannot be disabled; each visit offers a "Don't record this visit" control that deletes the current visit's row.** Alternative: also allow a tenant-level instance default through env.
- **Q5 — Portal deep link through login.** Today the portal login always lands on the dashboard. **Default: Phase 4 adds a validated `returnTo` (portal-relative path) to the catch-all redirect and the portal login/magic-link flows.** This touches `portal`, `apps/mercato/src/app/(frontend)/[...slug]/page.tsx` and the create-app template.
- **Q6 — Who "has a portal account"?** **Default: an active, non-deleted portal user in the quote's organization whose email equals the quote's primary recipient (case-insensitive, via `customerUserService.findByEmail`), who is linked to the quote's customer (`personEntityId` or `customerEntityId` equals `quote.customerEntityId`), who holds `portal.quotes.view`, and the tenant has `portal_enabled` on.** Alternative: any portal user linked to the customer, regardless of email.
- **Q7 — Fallback link in portal emails.** **Default: portal-routed emails carry only the portal link** (no bearer token in the mailbox). The token is still generated and stored so a later resend or a seller switching off the portal keeps working.

---

## Overview

Open Mercato already lets a seller send a quote by email (`POST /api/sales/quotes/send`). The email carries a bearer link to an unauthenticated page (`frontend/quote/[token]`) backed by `GET /api/sales/quotes/public/[token]`, where the customer can accept the quote (`POST /api/sales/quotes/accept`), which converts it into an order. CC recipients get a copy without the link (#8460).

Missing today:
- The seller cannot tell whether, when, or for how long the customer looked at the quote.
- The customer cannot keep a branded copy of the quote; the page has no logo and no print layout.
- Customers with a portal account are still sent to the anonymous page; the portal has no quote pages at all although the default `buyer` portal role already holds `portal.quotes.view`.

This spec adds those three capabilities in the `sales` module, independent of customer type (direct customer, distributor, or any other CRM classification — routing depends only on portal-account existence).

> **Market Reference:** Proposal tools (PandaDoc, Qwilr, Proposify; open-source: Odoo's portal quotations, Dolibarr's public proposal page). **Adopted:** per-visit view log with duration (PandaDoc/Qwilr "viewed for 3m 12s"), portal-first delivery for known customers with a public link for everyone else (Odoo), a print-friendly quote document. **Rejected:** per-section/per-page heatmaps and scroll-depth analytics (disproportionate data collection for B2B quotes), tracking pixels in the email itself (opens are unreliable due to image proxies and are a stronger privacy intrusion), always-on tracking without tenant opt-in.

## Problem Statement

1. **No engagement signal.** Sellers follow up blind; they cannot prioritise quotes the customer actually read, nor notice that a quote was never opened.
2. **No branded copy.** Customers routinely need to file or forward a PDF of the offer internally; today they can only screenshot an unbranded page.
3. **Portal users are treated as strangers.** A customer who already signs in to the portal receives an anonymous link and cannot find their quotes in the portal.
4. **Privacy.** Any viewing-behaviour feature in an OSS platform must be safe by default for every tenant, including those in the EU.

## Proposed Solution

1. **Tracking contract (Phase 1).** A visit is one page load of a quote surface. The browser accumulates *active time* (tab visible **and** user activity within the last 60 s) and reports it through a start call and periodic heartbeats. The server stores one row per visit in `sales_quote_views` and clamps every reported delta against its own clock, so a client cannot inflate durations. Tracking is gated by `SalesSettings.quoteViewTrackingEnabled` (default false).
2. **Backoffice tab (Phase 1).** An injected tab widget on `sales.document.detail.quote:tabs` (and `…order:tabs`) lists visits and a summary.
3. **Printable quote document (Phase 2).** The public page's markup moves into a reusable `QuoteDocumentView` with the organization's name and logo in the header and Tailwind `print:` variants. "Save as PDF" calls `window.print()`.
4. **Portal pages (Phase 3).** `sales` contributes `/{orgSlug}/portal/quotes` and `/{orgSlug}/portal/quotes/{id}`, reusing `QuoteDocumentView`, the tracker (channel `portal`), and a shared acceptance helper.
5. **Portal routing (Phase 4).** At send time, `resolveQuotePortalLink` decides between the portal URL (built with `urlForCustomerOrg`) and the public token URL; portal login gains a validated `returnTo`.

### Design Decisions

| # | Decision | Rationale |
|---|----------|-----------|
| D1 | Separate `sales_quote_views` table; nothing is written to `sales_quotes` | Heartbeats every 15 s would bump `sales_quotes.updated_at`, causing false optimistic-lock 409s for sellers editing the quote and CRUD cache churn. |
| D2 | Duration = server-clamped sum of client-reported *active* time | Wall-clock between first and last request overstates time in background tabs; pure client numbers are forgeable. |
| D3 | `quote_id` is a plain UUID column without an FK constraint; nullable `order_id` | Quote deletion and conversion hard-delete `sales_quotes` rows (`commands/documents.ts` convert/delete). Visit history must survive conversion so the order shows what the customer read; orphans are purged by the retention worker. |
| D4 | Opt-in per organization in the existing `SalesSettings` | `SalesSettings` is the org-scoped home of sales configuration (numbering, editing, quote validity). The organization is the data controller unit a tenant admin manages. |
| D5 | No IP address, user agent, cookie or local/session storage | Data minimisation; avoids ePrivacy consent requirements for terminal-device storage. The visit id lives only in page memory. |
| D6 | Tracking writes are not commands and are not audit-logged | They are telemetry from an anonymous actor, not business mutations: there is no actor to attribute, nothing to undo, and audit rows per heartbeat would flood the action log. Settings changes are commands. |
| D7 | Public tracking endpoints do not run route mutation guards | Guards (record locks, approval guards) protect seller edits of business resources and require an authenticated `userId`. A record lock held by a seller must not block the customer from reading. The quote row is never mutated. |
| D8 | Custom read route for the backoffice list instead of `makeCrudRoute` | Rows change every 15 s while a viewer is active; the CRUD list cache would be stale or invalidated per heartbeat. The route also returns an aggregate summary. |
| D9 | Print-to-PDF (Q2 default) | No new production dependency, full Unicode, one rendering path for both surfaces, offline. The `document-generators` engine remains the place for server-rendered documents. |
| D10 | `sales` owns all portal glue | `sales` is the optional consumer of `customer_accounts`/`portal`; it resolves their services with `tryResolve` and falls back to the public link when they are absent. `customer_accounts` never imports `sales`. |

### Alternatives Considered

| Alternative | Why rejected |
|-------------|-------------|
| Email open pixel | Image proxies (Gmail, Apple MPP) pre-fetch pixels, making "opened" meaningless; stronger privacy intrusion. |
| Record a view on `GET /api/sales/quotes/public/[token]` | GET must stay side-effect free; link scanners (Safe Links, Mimecast) and prefetchers would create false views; no duration. |
| Columns `first_viewed_at`/`view_count` on `sales_quotes` | Rejected by D1. A list column can later read an aggregate from `sales_quote_views` through a response enricher. |
| `navigator.sendBeacon` for the final beat | `apiCall` accepts `RequestInit`, so `keepalive: true` gives the same delivery guarantee through the mandated HTTP helper and keeps JSON + same-origin semantics. |
| Server-side PDF via `puppeteer-core` (from `packages/documents`) | Requires a Chromium binary on every deployment and a dependency from `core` on `documents`. |

## User Stories / Use Cases

- **US1** A sales admin (has `sales.settings.manage`) enables quote view tracking for their organization and sets retention, so that sellers get engagement data and the organization stays within its privacy policy.
- **US2** A customer opening the public link sees a short notice that the visit is recorded, and can choose "Don't record this visit".
- **US3** A seller (has `sales.quote_views.view`) opens a sent quote and sees first viewed, last viewed, total viewing time, number of visits and a per-visit list; after the customer accepts, the same history is visible on the order.
- **US4** A customer clicks "Save as PDF" and gets a print-ready A4 document with the seller organization's logo and name, line items and totals; buttons and the tracking notice are not printed.
- **US5** A portal user opens Quotes in the portal, sees quotes sent to their company or person, opens one, saves it as PDF, and accepts it.
- **US6** A seller sends a quote to a recipient who is a portal user linked to the quote's customer; the email links to the portal quote page; after signing in the user lands on that quote, not on the dashboard.
- **US7** A seller sends a quote to a recipient without a portal account; behaviour is unchanged (public token link).

## Architecture

```
Customer browser                                   sales module (server)                       other modules (soft-optional)
────────────────                                   ─────────────────────                       ─────────────────────────────
/quote/{token}  ─GET public/[token]──────────────▶ serializePublicQuote + viewTracking flag
 (QuoteDocumentView + useQuoteViewTracker)
   ≥3 s visible ─POST public/[token]/views───────▶ start: settings gate, staff gate, insert ──▶ emit sales.quote.viewed
   every 15 s   ─POST …/views/{viewId}/heartbeat─▶ single clamped UPDATE (gate re-checked)
   pagehide     ─POST …/heartbeat {final} keepalive
   opt-out      ─DELETE …/views/{viewId}─────────▶ delete row

/{orgSlug}/portal/quotes/{id}  (Phase 3)
   ─GET  /api/sales/portal/quotes/{id}───────────▶ customer auth (customer_accounts lib), scope by
   ─POST /api/sales/portal/quotes/{id}/views…────▶ tenant + org + customer entity ids
   ─POST /api/sales/portal/quotes/{id}/accept────▶ acceptSentQuote() (shared with public accept)

Backoffice quote/order detail
   tab widget sales.injection.quote-views ─GET /api/sales/quotes/{id}/views─▶ summary + page of rows

POST /api/sales/quotes/send (Phase 4) ─▶ resolveQuotePortalLink() ─tryResolve─▶ customerUserService,
                                                                                customerRbacService,
                                                                                featureTogglesService,
                                                                                urlForCustomerOrg
Worker sales:quote-view-retention (daily system schedule via schedulerService, soft-optional)
```

### Duration measurement and accuracy limits

Client (`useQuoteViewTracker`, a hook in `sales/components/quote-view-tracking/`):
- **Active** means `document.visibilityState === 'visible'` and at least one `pointermove`/`pointerdown`/`keydown`/`scroll`/`touchstart` within the last 60 s (`IDLE_AFTER_MS = 60_000`). Timing uses `performance.now()` deltas, so clock changes do not matter.
- The visit is **started lazily** after 3 s of active time (`MIN_ACTIVE_MS = 3_000`), and never when `navigator.webdriver === true`. This drops scanner/headless detonations and accidental bounce opens.
- While active, a heartbeat is sent every 15 s (`HEARTBEAT_MS = 15_000`) with the active milliseconds accrued since the last acknowledged beat. Hidden/idle periods send nothing.
- On `visibilitychange → hidden` and `pagehide`, a final beat is sent with `keepalive: true`.
- If the server answers `{ accepted: false }` (visit expired), the hook starts a new visit on the next active period.
- The hook holds the visit id in memory only (D5). It is a no-op when the page payload says `viewTracking.enabled = false`.

Server clamp (one statement per beat):
`applied = LEAST(:reportedMs, 20_000, GREATEST(0, now() - last_seen_at) + 2_000 ms)`; the update applies only when the visit is ≤ 4 h old (`started_at`), was seen within the last 30 min (`last_seen_at`), and tracking is still enabled for the organization. `active_duration_ms` is capped at 4 h.

Accuracy limits (shown as a tooltip in the backoffice tab and documented in the user guide):
- A lost final beat (crash, mobile OS kill, network loss) undercounts by up to one interval (≤ 15 s).
- Reading without interaction for more than 60 s is not counted (e.g. a printed screen read silently).
- Two tabs open at the same time produce two visits whose time overlaps; the summary sums them.
- No JavaScript ⇒ no tracking. Headless clients that hide `navigator.webdriver` and stay "active" for 3 s can still create a visit.
- On the public link the viewer is anonymous: a forwarded link is indistinguishable from the recipient. Only the portal channel identifies the viewer.
- Signed-in staff of the same tenant opening the public link are never recorded (seller previews).

### Commands & Events

- **Command** `sales.settings.quote_view_tracking.save` — narrow settings command (pattern of `sales.settings.quote_validity.save`); undo restores the previous `{ enabled, retentionDays }` from `extractUndoPayload()`.
- **Event** `sales.quote.viewed` (`category: 'lifecycle'`, `entity: 'quote'`, `clientBroadcast: true`) — emitted once per visit when the visit row is created. Payload: `{ quoteId, orderId: null, viewId, channel, isFirstView, organizationId, tenantId }` (ids only, no PII). Used by the backoffice tab (`useAppEvent`) to refresh live and available to workflows/notifications later. Heartbeats emit nothing.
- No command for visit rows (D6). Retention purge and opt-out deletes are irreversible by design.
- Phase 3 adds no new commands: portal acceptance calls the same conversion command as public acceptance.

### Module coupling (cross-module touchpoints)

| Touchpoint | Mechanism | Owner | Module-absent behaviour |
|---|---|---|---|
| Organization name + `logoUrl` for the document header | FK id (`quote.organizationId`) + read of `directory` `Organization` through `findOneWithDecryption` (sales already depends on directory scope utils) | sales | n/a (directory is a core dependency) |
| Public logo upload (Phase 2) | New `directory` route, attachments `createScoped`-equivalent public unscoped storage as in `forms/api/[id]/theme-logo` | directory | Existing private logos simply fail to load on public pages; header falls back to the organization name |
| Portal auth on portal routes (Phase 3) | Import `getCustomerAuthFromRequest` from `@open-mercato/core/modules/customer_accounts/lib/customerAuth` (precedent: `warranty_claims/api/portal/*`) | sales | Pages are only reachable through the portal catch-all; with `customer_accounts` disabled the routes answer 401 and no nav entry exists |
| Portal-link decision at send time (Phase 4) | `tryResolve` of `customerUserService`, `customerRbacService`, `featureTogglesService`, then `urlForCustomerOrg` | sales | Any service absent, any throw, or `PLATFORM_PORTAL_BASE_URL` unset ⇒ public token link (today's behaviour), logged at `info` |
| Portal user deletion (Phase 3) | Subscriber `sales/subscribers/deleteQuoteViewsOnCustomerUserDeleted.ts` on `customer_accounts.user.deleted` | sales | Subscriber never fires; rows age out via retention |
| `returnTo` after login (Phase 4) | Edit in `portal` login page + `(frontend)` catch-all | portal / app | n/a |

`packages/core/src/__tests__/module-decoupling.test.ts` gains a case: `sales` registered without `customer_accounts` → send route still builds the public link; portal routes return 401.

## Data Models

### SalesSettings (existing, additive columns — Phase 1)

| Column | Type | Default | Notes |
|---|---|---|---|
| `quote_view_tracking_enabled` | `boolean not null` | `false` | Opt-in gate (Q4). |
| `quote_view_retention_days` | `integer not null` | `365` | Validated 30–1095. |

`SalesSettings` already has `updated_at`; the settings route returns it for optimistic locking.

### SalesQuoteView (new — table `sales_quote_views`, Phase 1)

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid pk default gen_random_uuid()` | Returned to the browser as `viewId`. |
| `tenant_id` | `uuid not null` | Copied from the quote. |
| `organization_id` | `uuid not null` | Copied from the quote. |
| `quote_id` | `uuid not null` | Plain UUID, no FK constraint (D3). |
| `order_id` | `uuid null` | Set by the convert command (see below). |
| `channel` | `text not null` | `'public_link' \| 'portal'` (zod enum; DB `check`). |
| `customer_user_id` | `uuid null` | Portal only; FK id into `customer_accounts.customer_users`, no ORM relation. |
| `viewer_label` | `text null` | Portal only; snapshot of the portal user's display name at visit start. **Encrypted** (see below). |
| `started_at` | `timestamptz not null` | Server time of the start call. |
| `last_seen_at` | `timestamptz not null` | Server time of the last accepted beat. |
| `active_duration_ms` | `integer not null default 0` | Clamped sum (≤ 14 400 000). |
| `heartbeat_count` | `integer not null default 0` | Diagnostic. |
| `created_at` / `updated_at` | `timestamptz not null` | Standard. |

No `deleted_at`: rows are not user-editable and are hard-deleted by opt-out, erasure and retention. No `is_active`.

Indexes:
- `sales_quote_views_quote_idx` on `(tenant_id, organization_id, quote_id, started_at desc)` — tab list + summary.
- `sales_quote_views_order_idx` on `(tenant_id, organization_id, order_id)` `where order_id is not null`.
- `sales_quote_views_retention_idx` on `(organization_id, started_at)` — purge batches.
- `sales_quote_views_customer_user_idx` on `(customer_user_id)` `where customer_user_id is not null` — erasure.

Conversion: `convertQuoteToOrderCommand` (same module) runs `nativeUpdate(SalesQuoteView, { quoteId, tenantId, organizationId }, { orderId })` inside its existing transaction; its undo sets `orderId` back to `null`. The order's tab queries `quote_id = :id OR order_id = :id`, which also covers the default conversion that reuses the quote id as the order id.

Bounding: at most 500 visit rows per quote (`MAX_VISITS_PER_QUOTE`); further start calls answer `204` without recording and log `sales.quote_view.cap_reached` once per quote per day.

### Encryption

`sales/encryption.ts` gains an entry for `sales:sales_quote_view` with field `viewer_label` (no `hashField`; never queried by value). All reads of `SalesQuoteView` go through `findWithDecryption`/`findOneWithDecryption`. The remaining columns are ids, timestamps and integers; they identify behaviour only together with the quote's customer, which is already protected by the quote's own encryption map.

### Privacy, legal basis, retention (GDPR)

- **Roles.** The tenant organization is the controller; the platform operator is the processor. The feature ships **off**; enabling it is the controller's decision, and the settings page states that the organization is responsible for its legal basis (typically legitimate interest, Art. 6(1)(f)) and its privacy notice.
- **Transparency (Art. 13).** While enabled, both surfaces show a non-dismissable notice: "{Organization} records when and for how long this quote is viewed." with a link to the organization's privacy policy when `content`/legal pages expose one (otherwise text only), and a "Don't record this visit" button.
- **Objection.** "Don't record this visit" deletes the current visit row (`DELETE …/views/{viewId}`) and stops the tracker for this page load. It is not persisted across loads (D5); the notice explains this.
- **Minimisation.** No IP, user agent, geolocation, referrer, scroll depth or per-section timing is stored (D5).
- **Retention.** The worker deletes rows with `started_at < now() - retention_days` per organization, plus orphans (no `sales_quotes` row with `quote_id` and no `sales_orders` row with `order_id`/`quote_id`) older than 30 days (grace for undoing a quote deletion).
- **Erasure.** Deleting a portal user deletes their portal-channel visits (subscriber). For public-link visits there is no viewer identity beyond the quote's customer; erasure of the customer follows the quote's own retention.
- **Disabling** stops new visits and heartbeats immediately (the gate is evaluated on every write); existing rows age out under retention. The settings page says so.
- **Database usage reporting.** `sales/di.ts` registers a `databaseUsageRetentionProviderKey('sales')` provider describing the `sales.SalesQuoteView` policy (`triggerKind: 'scheduled_worker'`, rule: retention days).

## API Contracts

All routes export `openApi` and per-method `metadata`. All inputs are validated with zod schemas in `sales/data/validators.ts`. Errors use `{ error: string }` with translated messages; the "not found" message is identical for unknown, foreign-tenant and wrong-token cases.

### Phase 1

#### `GET /api/sales/quotes/public/[token]` (changed, additive)
Response gains:
```ts
viewTracking: { enabled: boolean }
```
`enabled` is false when the setting is off **or** the request carries a same-tenant staff session (seller preview). No other change; still side-effect free.

#### `POST /api/sales/quotes/public/[token]/views` (new) — start a visit
- `metadata: { POST: { requireAuth: false } }`
- Guards, in order: same-origin (`validateSameOriginMutationRequest`, moved from `api/quotes/accept/originGuard.ts` to `sales/lib/originGuard.ts` with a re-export left in place); rate limit `readEndpointRateLimitConfig('SALES_QUOTE_VIEW_START', { points: 30, duration: 60, blockDuration: 300 })` keyed by client IP; token → quote via `hashAuthToken` + `findOneWithDecryption` (unique index); `isForeignTenantActor` ⇒ 404.
- Request: `{ activeMs: z.number().int().min(0).max(60_000) }`
- Behaviour: if tracking disabled, quote not in a viewable state (deleted, or `sentAt` null), staff same-tenant session, or visit cap reached ⇒ `204` (nothing recorded, no body). Otherwise insert one row (`channel: 'public_link'`, `active_duration_ms = LEAST(activeMs, 15_000)`), emit `sales.quote.viewed`, respond `201 { viewId: uuid, heartbeatSeconds: 15 }`.
- Request-path cost: 1 container, auth via `getAuthFromRequest` once, 3 statements (quote by token, settings by org, insert + `count` folded into one `INSERT … SELECT … WHERE (SELECT count(*) …) < 500`).

#### `POST /api/sales/quotes/public/[token]/views/[viewId]/heartbeat` (new)
- `requireAuth: false`; same-origin guard; rate limit `SALES_QUOTE_VIEW_HEARTBEAT` (`points: 120, duration: 60`).
- Request: `{ activeMs: z.number().int().min(0).max(60_000), final: z.boolean().optional() }`
- Behaviour: one parameterized `UPDATE sales_quote_views v SET … FROM sales_quotes q, sales_settings s WHERE v.id = :viewId AND q.acceptance_token = :hash AND q.id = v.quote_id AND q.tenant_id = v.tenant_id AND q.organization_id = v.organization_id AND s.organization_id = v.organization_id AND s.tenant_id = v.tenant_id AND s.quote_view_tracking_enabled AND <age/expiry predicates>` applying the clamp from § Duration measurement. Built with the query builder (Kysely), no string interpolation.
- Response: `200 { accepted: boolean }`. A wrong token/viewId pair returns `{ accepted: false }` (no oracle about which part is wrong).

#### `DELETE /api/sales/quotes/public/[token]/views/[viewId]` (new) — visitor opt-out
- `requireAuth: false`; same-origin; shares the heartbeat rate limit.
- Deletes the row when token and viewId match; always `204`.

#### `GET /api/sales/quotes/[id]/views` (new) — backoffice
- `metadata: { GET: { requireAuth: true, requireFeatures: ['sales.quote_views.view'] } }`
- Query: `{ page: int ≥1 = 1, pageSize: int 1..100 = 20, documentKind: 'quote' | 'order' = 'quote' }`
- Scope: tenant + selected organization from `resolveOrganizationScopeForRequest` (reject ambiguous "all organizations"); `id` must match a quote (or, for `documentKind=order`, an order) in scope, else 404. Rows: `quote_id = :id` (quote) or `quote_id = :id OR order_id = :id` (order).
- Response:
```ts
{
  trackingEnabled: boolean,
  summary: { visitCount: number, firstViewedAt: string | null, lastViewedAt: string | null,
             totalActiveSeconds: number, viewingNow: boolean },   // viewingNow: last_seen_at within 45 s
  items: Array<{ id: string, channel: 'public_link' | 'portal', startedAt: string, lastSeenAt: string,
                 activeSeconds: number, viewerLabel: string | null }>,
  total: number, page: number, pageSize: number
}
```
- Cost: 3 statements (document scope check, aggregate, page) + settings read; no cache (D8).

#### `GET | PUT /api/sales/settings/quote-view-tracking` (new)
- `GET` requires `sales.settings.view`; `PUT` requires `sales.settings.manage`.
- Response: `{ enabled: boolean, retentionDays: number, updatedAt: string | null }`
- `PUT` body: `{ enabled: boolean, retentionDays: z.number().int().min(30).max(1095) }`; runs `runRouteMutationGuards` (resource `sales.settings`, operation `update`), merges `modifiedPayload`, executes `sales.settings.quote_view_tracking.save` through the command bus, honours the optimistic-lock header (`enforceCommandOptimisticLock` on `updatedAt`), runs `afterSuccess` callbacks. `409` on version conflict.

### Phase 2

#### `GET /api/sales/quotes/public/[token]` (changed, additive)
Response gains:
```ts
seller: { name: string, logoUrl: string | null, logoPreserveAspectRatio: boolean }
```
Values come from `Organization` (`name`, `logoUrl`, `logoPreserveAspectRatio`). `logoUrl` is passed through only if it is an absolute `https:` URL or a same-origin `/api/attachments/(image|file)/…` path (the validator's accepted forms); anything else becomes `null`.

#### `POST /api/directory/organization-branding/logo` (new, `directory`)
- `requireAuth: true`, `requireFeatures: ['directory.organizations.manage']`; selected organization required.
- Multipart `file`: PNG/JPEG/WebP only (magic-byte check, no SVG), ≤ 512 KB, ≤ 2048 px per side — same validation helpers as `forms/api/[id]/theme-logo`.
- Stores in the public, unscoped partition `organizationLogos` (declared in `attachments/lib/partitions.ts` alongside `formLogos`), records the owning organization in attachment metadata for cleanup, returns `{ url }` (`buildAttachmentFileUrl`). The branding page then saves the URL through the existing `PUT /api/directory/organization-branding` (unchanged), so commands, audit and cache invalidation stay on the existing path.
- Logos are brand assets intended for public display; the URL contains an unguessable attachment id.

### Phase 3 (portal)

All portal routes: `metadata: { <METHOD>: { requireAuth: false } }` with customer auth resolved via `getCustomerAuthFromRequest` and `requireCustomerFeature(auth, [...], customerRbacService)`; `401` without a customer session, `403` without the feature. Every query filters `tenant_id = auth.tenantId`, `organization_id = auth.orgId`, `deleted_at IS NULL`, `sent_at IS NOT NULL`, and `customer_entity_id IN (auth.customerEntityId, auth.personEntityId)` (nulls removed; both null ⇒ empty list / 404). Requests run inside `runWithDatabaseExecutionContext({ kind: 'tenant', source: 'portal' })`.

| Route | Feature | Contract |
|---|---|---|
| `GET /api/sales/portal/quotes` | `portal.quotes.view` | Query `page`, `pageSize ≤ 50`. Items `{ id, quoteNumber, status, sentAt, validUntil, grandTotalGrossAmount, currencyCode, isExpired }`, ordered by `sent_at desc`. |
| `GET /api/sales/portal/quotes/[id]` | `portal.quotes.view` | Same body as the public route (`serializePublicQuote`, extracted to `sales/lib/publicQuoteSerializer.ts`) + `{ id, canAccept: boolean }` (`status === 'sent'`, not expired, user has `portal.quotes.accept`). |
| `POST /api/sales/portal/quotes/[id]/accept` | `portal.quotes.accept` | Same-origin guard + rate limit `SALES_QUOTES_PORTAL_ACCEPT`. Calls `acceptSentQuote()` (extracted, behaviour-identical, from `api/quotes/accept/route.ts` into `sales/lib/quoteAcceptance.ts`). Response `{ orderId, orderNumber }`; errors identical to public accept. |
| `POST /api/sales/portal/quotes/[id]/views` | `portal.quotes.view` | As the public start call; `channel: 'portal'`, `customer_user_id = auth.sub`, `viewer_label` = portal user display name. |
| `POST /api/sales/portal/quotes/[id]/views/[viewId]/heartbeat` | `portal.quotes.view` | As public; the update predicate also requires `customer_user_id = auth.sub`. |
| `DELETE /api/sales/portal/quotes/[id]/views/[viewId]` | `portal.quotes.view` | As public opt-out, same ownership predicate. |

New portal feature `portal.quotes.accept` (declared in `sales/setup.ts` `defaultCustomerRoleFeatures: { buyer: ['portal.quotes.accept'] }`; `portal_admin` already holds `portal.*`). Label added to the `PORTAL_FEATURES` list in `customer_accounts/backend/customer_accounts/roles/[id]/page.tsx` (precedent: `portal.tasks.*`). Existing tenants: `yarn mercato customer_accounts sync-customer-role-acls`.

### Phase 4

#### `POST /api/sales/quotes/send` (changed, additive)
- After commit, `resolveQuotePortalLink({ container, quote, recipientEmail })` returns `{ url, target: 'portal' }` or `null` (Q6 rules). `null` ⇒ the existing `${APP_URL}/quote/{token}` link.
- Portal URL: `urlForCustomerOrg(quote.organizationId, '/quotes/{quoteId}', { container })` — honours custom domains and `PLATFORM_PORTAL_BASE_URL`.
- Success response becomes `{ ok: true, linkTarget: 'portal' | 'public' }` (additive). Error responses unchanged. CC copies unchanged (no link).
- Email copy for `portal`: CTA "Open in customer portal", plus the line "Sign in as {recipientEmail} to view and accept this quote." `QuoteSentEmailCopy` gains optional `signInHint?: string` (additive).

#### Portal `returnTo` (changed, `portal` + app catch-all)
- The catch-all's unauthenticated redirect for portal pages becomes `/{orgSlug}/portal/login?returnTo=<encoded portal-relative path>` (path after `/{orgSlug}/portal`, e.g. `/quotes/{id}`).
- Login (password and magic-link completion) navigates to `/{orgSlug}/portal{returnTo}` when `returnTo` matches `^/[A-Za-z0-9._~/-]{1,512}$`, contains no `//`, `\`, `..` segment or scheme, and does not start with `/login`; otherwise to the dashboard (today's behaviour).
- Mirrored into `packages/create-app/template/src/app/(frontend)/[...slug]/page.tsx` (`yarn template:sync:fix`).

## Internationalization (i18n)

New keys (all locales shipped by `sales`; `en` authoritative, others translated in the same PR):
- `sales.quotes.views.*` — tab label, summary labels (`firstViewed`, `lastViewed`, `totalTime`, `visits`, `viewingNow`), column headers, channel labels (`channel.publicLink` "Link", `channel.portal` "Customer portal"), `anonymousViewer` "Anyone with the link", empty states (`notSent`, `noViews`, `trackingOff`), `accuracyHint`.
- `sales.quotes.public.tracking.*` — notice text with `{organization}`, privacy-policy link label, `optOut` button, `optedOut` confirmation.
- `sales.quotes.public.saveAsPdf`, `sales.quotes.public.preparedBy`.
- `sales.settings.quoteViewTracking.*` — section title, toggle label, retention label/help, controller-responsibility hint, disable hint.
- `sales.quotes.email.ctaPortal`, `sales.quotes.email.signInHint`, `sales.quotes.send.sentViaPortal`.
- `sales.portal.quotes.*` — nav label, page titles, list columns, empty state, accept button/confirmation.
- `customer_accounts.admin.portalFeatures.quotes.accept(.description)`.
- `directory.branding.publicLogoHint` (Phase 2: "Re-upload the logo to show it on customer-facing documents").

Durations are formatted client-side with `Intl.NumberFormat`/`Intl.RelativeTimeFormat` via the shared time helpers; dates with `formatDateTime`.

## UI/UX

### Sales configuration (Phase 1)
A "Quote view tracking" section on `/backend/config/sales` (beside `OrderEditingSettings`), built with `CrudForm` (`initialValues.updatedAt` drives the optimistic-lock header; conflicts via `surfaceRecordConflict`). Fields: switch "Record when customers view sent quotes" (`FormField`), number "Keep view data for (days)". An `<Alert variant="info">` explains controller responsibility and that disabling keeps existing data until retention removes it. Read-only for users with `sales.settings.view` only.

### Backoffice "Customer views" tab (Phase 1)
Widget `sales.injection.quote-views` (`widget.ts` + `widget.client.tsx`) registered in `sales/widgets/injection-table.ts` on `sales.document.detail.quote:tabs` and `sales.document.detail.order:tabs` (`kind: 'tab'`, `groupLabel: 'sales.quotes.views.tabLabel'`, priority 40), gated by `sales.quote_views.view`.
- Summary strip: four stat items (first viewed, last viewed, total time, visits) and a `<StatusBadge>` "Viewing now" using the success status token when `viewingNow`.
- `<DataTable entityId="sales.quote_view" extensionTableId="sales.quote_views" …>`: Started, Duration, Channel, Viewer. `pageSize` 20.
- States: `<LoadingMessage>`; `<ErrorMessage>`; `<EmptyState>` for "not sent yet" / "no views yet"; `<Alert variant="info">` "View tracking is off" with a link to the configuration page when the user has `sales.settings.manage`.
- A lucide `Info` icon button (with `aria-label`) shows the accuracy hint.
- Live refresh via `useAppEvent('sales.quote.viewed', …)` filtered by `quoteId`.

### Public quote page (Phases 1–2)
- Phase 1: when `viewTracking.enabled`, an `<Alert variant="info">` notice above the document with the "Don't record this visit" button; after opting out the alert switches to a confirmation.
- Phase 2: `QuoteDocumentView` renders: header with logo (`<img>` with `alt` = organization name, `object-contain` when `logoPreserveAspectRatio`, max height token-scaled; on load error the image is hidden and the name stays), organization name, quote number, validity; items; totals. Action row: "Save as PDF" (`Printer` icon, `window.print()`) and Accept. Print rules use Tailwind `print:` variants: actions, notice and app chrome `print:hidden`; document full width; no backgrounds required. Existing touched lines migrate to DS tokens (Boy Scout: `text-destructive` stays; raw `rounded-lg border` sections become the shared section primitive).

### Portal (Phase 3)
- `/{orgSlug}/portal/quotes` — `DataTable` list (number, sent, valid until, total, status badge), nav entry `{ group: 'main', order: 30, labelKey: 'sales.portal.quotes.nav' }` via `page.meta.ts`.
- `/{orgSlug}/portal/quotes/{id}` — `QuoteDocumentView` + notice + Save as PDF + Accept (confirmation dialog: `Cmd/Ctrl+Enter` confirms, `Escape` cancels). No `nav` (detail page).

## Configuration

- `SALES_QUOTE_VIEW_START_*`, `SALES_QUOTE_VIEW_HEARTBEAT_*`, `SALES_QUOTES_PORTAL_ACCEPT_*` rate-limit overrides through the existing `readEndpointRateLimitConfig` convention.
- `SALES_QUOTE_VIEW_RETENTION_INTERVAL_SECONDS` (default `86400`) for the system schedule.
- No new required env vars. Phase 4 relies on the existing `PLATFORM_PORTAL_BASE_URL`; when unset in production, routing falls back to the public link.
- `apps/mercato/.env.example` and the create-app template `.env.example` document the optional variables (template sync).

## Frontend Architecture Contract

### Server/Client boundary map

| Route / surface | Server root | Client islands | Data owner | Notes |
|---|---|---|---|---|
| `/quote/[token]` | existing `page.tsx` is `"use client"` (unchanged root) | `QuoteDocumentView` (presentational, no browser APIs), `useQuoteViewTracker` | `GET /api/sales/quotes/public/[token]` | Converting the root to a server component is out of scope; no new heavy deps. |
| `/{orgSlug}/portal/quotes` | `page.tsx` client page (portal convention) | `PortalQuotesTable` | `GET /api/sales/portal/quotes` | |
| `/{orgSlug}/portal/quotes/[id]` | `page.tsx` client page | `QuoteDocumentView`, `useQuoteViewTracker`, `AcceptQuoteDialog` | `GET /api/sales/portal/quotes/[id]` | |
| Quote/order detail tab | injected widget | `widget.client.tsx` | `GET /api/sales/quotes/[id]/views` | Loaded only when the tab is active. |
| `/backend/config/sales` | existing page | `QuoteViewTrackingSettings` | settings route | |

### `"use client"` ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
|---|---|---|---|---|---|
| `sales/components/quote-view-tracking/useQuoteViewTracker.ts` | `visibilitychange`, activity listeners, timers, `keepalive` request | public + portal quote pages | No | Listeners/timers removed on unmount; no SSR output | Server-only tracking cannot observe visibility |
| `sales/components/quote-document/QuoteDocumentView.tsx` | `window.print()` handler, image `onError` fallback | public + portal pages | No | Pure render from props | Server component would need a client child for both handlers anyway |
| `sales/widgets/injection/quote-views/widget.client.tsx` | DataTable, `useAppEvent` | injection runtime | DataTable (already loaded on detail page) | Unsubscribes on unmount | — |
| `sales/components/QuoteViewTrackingSettings.tsx` | `CrudForm` | config page | No | — | — |
| `sales/frontend/[orgSlug]/portal/quotes/page.tsx`, `…/[id]/page.tsx` | Portal client pages (data fetch, dialog) | portal catch-all | No | — | Same convention as other portal pages |

### Budgets

| Budget | Target | Spec value |
|---|---|---|
| New generated backend page-root `"use client"` | 0 | 0 |
| Touched client files over 300 LOC | 0 | 0 — the public page shrinks once markup moves into `QuoteDocumentView` |
| Heavy browser libraries at page/provider root | 0 | 0 |
| Hydration smoke test | per changed interactive route | public quote, portal list, portal detail, detail tab, settings section |
| Performance evidence | static check + one runtime signal | `yarn check:client-boundaries`; network log in TC-SALES-QV-004 shows ≤ 1 beat per 15 s |

### Provider / bootstrap scope
No provider or global bootstrap changes. The tracker hook is route-local.

## Migration & Compatibility

Contract surfaces (`BACKWARD_COMPATIBILITY.md`):

| # | Surface | Change | Class |
|---|---|---|---|
| 1 | Auto-discovery files | New widget, worker, subscriber, portal pages, API routes in existing conventions | Additive |
| 2/3 | Types / signatures | `QuoteSentEmailCopy.signInHint?` optional; `QuoteSentEmailProps` unchanged; `validateSameOriginMutationRequest` moved with re-export kept at the old path | Additive |
| 5 | Event IDs | `sales.quote.viewed` | Additive |
| 6 | Spot IDs | Uses existing `sales.document.detail.{quote,order}:tabs`; none added | None |
| 7 | API routes | New routes; `GET /api/sales/quotes/public/[token]` adds `viewTracking`, `seller`; `POST /api/sales/quotes/send` adds `linkTarget` | Additive |
| 8 | DB schema | New table `sales_quote_views`; two `sales_settings` columns with defaults | Additive |
| 9 | DI names | None new (retention provider uses the documented key) | None |
| 10 | ACL features | `sales.quote_views.view`, `portal.quotes.accept` | Additive |
| 13 | CLI | None (worker runnable through the generic worker command) | None |

- Migration: one `sales` migration (table + columns + indexes) and the updated `sales` `.snapshot-open-mercato.json`; Phase 2 adds no schema (partition is code-declared). Reversible `down()`.
- Defaults keep behaviour identical for every existing tenant: tracking off, existing links unchanged, portal routing only when every Q6 condition holds.
- Behaviour change worth announcing (Phase 4): recipients who are linked portal users receive a portal link instead of a token link. Documented in `UPGRADE_NOTES.md` together with the ACL sync commands and the logo re-upload hint (Phase 2).
- `acl.ts` features are added to `setup.ts` `defaultRoleFeatures` (`admin`, `employee` get `sales.quote_views.view`); existing tenants: `yarn mercato auth sync-role-acls`.

## Implementation Plan

### Phase 1 — View tracking on the public link (PR 1)
1. Entities: `SalesQuoteView`; `SalesSettings` columns. `yarn db:generate`, keep only the sales migration, update the snapshot.
2. `encryption.ts` entry; validators (start, heartbeat, list query, settings).
3. `sales/lib/originGuard.ts` (move + re-export), `sales/lib/quoteViewTracking.ts` (gate check, clamp constants, insert/update/delete queries, summary query).
4. Routes: public start/heartbeat/delete; `GET /api/sales/quotes/[id]/views`; settings GET/PUT + command `sales.settings.quote_view_tracking.save`.
5. `GET public/[token]`: add `viewTracking`.
6. Convert command: set/clear `order_id`.
7. Event `sales.quote.viewed`; ACL `sales.quote_views.view` + `setup.ts` grants.
8. Worker `workers/quote-view-retention.ts` (queue `sales-quote-view-retention`, concurrency 1, MATERIALIZED-CTE batches of 1000 with tenant/org predicates); system schedule registration in `setup.ts` (soft-optional `schedulerService`, fixed UUID); DB-usage retention provider in `di.ts`.
9. Client: `useQuoteViewTracker`, notice + opt-out on the public page, settings section, injected tab widget.
10. i18n, `yarn generate`, unit + integration tests (below), user-guide page `apps/docs/docs/user-guide/sales/quote-view-tracking.mdx`.

### Phase 2 — Printable quote with logo (PR 2)
1. Extract `serializePublicQuote` and `QuoteDocumentView`; public page uses them (no visual regression beyond the header).
2. `seller` in the public response.
3. Print stylesheet via `print:` variants; "Save as PDF" action.
4. `directory`: partition `organizationLogos`, `POST /api/directory/organization-branding/logo`, branding page uploads through it, hint for legacy private logos.
5. Tests, docs update.

### Phase 3 — Portal quote pages (PR 3)
1. Extract `acceptSentQuote` into `sales/lib/quoteAcceptance.ts`; public accept route delegates (behaviour-identical; existing TC-SALES-039 must stay green).
2. Portal API routes (list, detail, accept, views start/heartbeat/delete).
3. Portal pages + `page.meta.ts` (nav for list only).
4. `portal.quotes.accept` grant + label; subscriber on `customer_accounts.user.deleted`.
5. Decoupling test case; tests; docs.

### Phase 4 — Email routing to the portal + login deep link (PR 4)
1. `sales/lib/quotePortalLink.ts#resolveQuotePortalLink` with the Q6 rules; send route uses it; `linkTarget` in the response; send dialog flash message reflects it.
2. `QuoteSentEmail` portal CTA + `signInHint`.
3. `returnTo` in the `(frontend)` catch-all, portal login and magic-link completion; template sync.
4. `UPGRADE_NOTES.md`; tests; docs.

Phasing rationale (deviation from the brief's three phases): the brief's "portal variant" bundled two risks with different reviewers — new portal pages in `sales` (Phase 3, self-contained, immediately useful because `buyer` already holds `portal.quotes.view`) and a change to email delivery plus the shared portal login flow and app template (Phase 4). Splitting keeps each PR reviewable and lets Phase 3 ship even if Q5 needs more discussion. Phases 1 and 2 are independent of each other; 3 depends on 1 (tracker) and 2 (`QuoteDocumentView`); 4 depends on 3.

### File Manifest (main files)

| File | Action | Phase |
|---|---|---|
| `sales/data/entities.ts`, `sales/data/validators.ts`, `sales/encryption.ts`, `sales/migrations/*` | Modify / Create | 1 |
| `sales/lib/{originGuard,quoteViewTracking}.ts` | Create | 1 |
| `sales/api/quotes/public/[token]/views/route.ts`, `…/views/[viewId]/route.ts`, `…/views/[viewId]/heartbeat/route.ts` | Create | 1 |
| `sales/api/quotes/[id]/views/route.ts`, `sales/api/settings/quote-view-tracking/route.ts` | Create | 1 |
| `sales/commands/settings.ts`, `sales/commands/documents.ts` (convert) | Modify | 1 |
| `sales/events.ts`, `sales/acl.ts`, `sales/setup.ts`, `sales/di.ts` | Modify | 1 (+3 setup) |
| `sales/workers/quote-view-retention.ts` | Create | 1 |
| `sales/components/quote-view-tracking/useQuoteViewTracker.ts`, `sales/components/QuoteViewTrackingSettings.tsx`, `sales/backend/config/sales/page.tsx` | Create / Modify | 1 |
| `sales/widgets/injection/quote-views/*`, `sales/widgets/injection-table.ts` | Create / Modify | 1 |
| `sales/frontend/quote/[token]/page.tsx`, `sales/api/quotes/public/[token]/route.ts` | Modify | 1, 2 |
| `sales/lib/publicQuoteSerializer.ts`, `sales/components/quote-document/QuoteDocumentView.tsx` | Create | 2 |
| `directory/api/organization-branding/logo/route.ts`, `directory/backend/directory/branding/page.tsx`, `attachments/lib/partitions.ts` | Create / Modify | 2 |
| `sales/lib/quoteAcceptance.ts`, `sales/api/quotes/accept/route.ts` | Create / Modify | 3 |
| `sales/api/portal/quotes/**`, `sales/frontend/[orgSlug]/portal/quotes/**` | Create | 3 |
| `sales/subscribers/deleteQuoteViewsOnCustomerUserDeleted.ts`, `customer_accounts/backend/customer_accounts/roles/[id]/page.tsx` | Create / Modify | 3 |
| `sales/lib/quotePortalLink.ts`, `sales/api/quotes/send/route.ts`, `sales/emails/QuoteSentEmail.tsx` | Create / Modify | 4 |
| `apps/mercato/src/app/(frontend)/[...slug]/page.tsx`, create-app template copy, `portal/frontend/[orgSlug]/portal/login/page.tsx`, magic-link page | Modify | 4 |

### Testing Strategy

Unit (Jest):
- Clamp arithmetic and constants (`quoteViewTracking.ts`), including negative/huge deltas and expiry predicates.
- `useQuoteViewTracker` with fake timers and mocked `document.visibilityState`: lazy start at 3 s, no beats while hidden/idle, final `keepalive` beat, restart after `{ accepted: false }`, no-op when disabled, opt-out stops timers.
- `resolveQuotePortalLink`: each Q6 condition false ⇒ `null`; services unregistered ⇒ `null`; `urlForCustomerOrg` throws ⇒ `null`.
- `returnTo` validator: open-redirect payloads (`//evil`, `/\evil`, `https:`, `/../`, encoded variants) rejected.
- Retention worker against PostgreSQL in the integration suite (see below), not mocks (lesson: materialize prune batches).

Integration (Playwright, `sales/__integration__/`, self-contained fixtures via `salesFixtures` / `customerAccountsFixtures` / `dbFixtures`, raw token injected by writing `hashAuthToken(token)` to the fixture quote as in TC-SALES-039, cleanup in `finally`):

| ID | Phase | Covers |
|---|---|---|
| TC-SALES-QV-001 | 1 | Tracking off by default: `GET public/[token]` → `viewTracking.enabled=false`; start → 204; `GET /api/sales/quotes/[id]/views` → `trackingEnabled=false`, no items. |
| TC-SALES-QV-002 | 1 | Settings API: GET/PUT, 30–1095 validation, 403 without `sales.settings.manage`, 409 on stale `updatedAt`, undo restores previous values. |
| TC-SALES-QV-003 | 1 | Enabled: start → 201; heartbeats accumulate; oversized `activeMs` clamped; summary values; `DELETE` opt-out removes row; disabling mid-visit → `{ accepted:false }`. |
| TC-SALES-QV-004 | 1 | Security: wrong token 404; viewId of another quote → `{ accepted:false }`; foreign-tenant superadmin → 404; same-tenant staff session → 204 / `enabled=false`; cross-origin POST → 403; list route 403 without `sales.quote_views.view`, 404 for another organization's quote. |
| TC-SALES-QV-005 | 1 | UI: anonymous browser context opens `/quote/{token}`, notice visible, waits for start (network), seller opens quote detail → Customer views tab shows one visit; opt-out button removes it; ≤ 1 beat / 15 s observed. |
| TC-SALES-QV-006 | 1 | Settings UI section toggles and persists; read-only for view-only user. |
| TC-SALES-QV-007 | 1 | Retention: rows inserted with old `started_at` (DB fixture), plus orphan rows; `drainIntegrationQueue('sales-quote-view-retention')`; only expired/orphaned rows removed, other org's rows untouched, batch counts exact. |
| TC-SALES-QV-008 | 1 | Conversion: accept a tracked quote; order detail Customer views tab shows the visit (`order_id` set); undo of conversion clears it. |
| TC-SALES-QV-009 | 2 | `GET public/[token]` returns `seller`; page shows logo and name; print emulation (`page.emulateMedia({ media: 'print' })`) hides actions/notice; broken logo URL falls back to name. |
| TC-DIR-LOGO-001 | 2 | `POST /api/directory/organization-branding/logo`: PNG accepted and anonymously readable; SVG/oversize rejected; 403 without `directory.organizations.manage`. |
| TC-SALES-QV-010 | 3 | Portal API: list/detail scoped to `customerEntityId`/`personEntityId`; another customer's quote 404; unsent quote hidden; 401 without session; 403 without `portal.quotes.view`; accept requires `portal.quotes.accept`. |
| TC-SALES-QV-011 | 3 | Portal UI: nav entry, list → detail, Save as PDF button present, accept dialog keyboard (`Cmd/Ctrl+Enter`, `Escape`), portal visit appears in backoffice tab with viewer label; deleting the portal user removes it. |
| TC-SALES-QV-012 | 4 | Send to a linked portal user → `linkTarget: 'portal'` and captured email (test mail sink) contains the portal URL and no `/quote/` token URL; unlinked recipient / missing feature / `portal_enabled` off → `public`; CC behaviour unchanged. |
| TC-SALES-QV-013 | 4 | Deep link: anonymous visit to `/{orgSlug}/portal/quotes/{id}` → login with `returnTo` → lands on the quote; malicious `returnTo` lands on dashboard. |
| TC-SALES-039, TC-SALES-8460 | 3, 4 | Existing suites stay green (public accept refactor, CC copies). |

## Risks & Impact Review

### Data Integrity Failures
- Heartbeats are single atomic statements; a crash between beats loses at most one interval of duration. Start is one `INSERT … SELECT` that enforces the per-quote cap atomically.
- Concurrent heartbeats from two tabs target different rows. Duplicate delivery of the same beat (retry) is bounded by the server-clock clamp.
- Conversion sets `order_id` in the convert transaction; rollback leaves views untouched.

### Cascading Failures & Side Effects
- Tracking failures never affect quote viewing or acceptance: the hook swallows errors (logged at `debug`), and the page renders independently.
- `sales.quote.viewed` subscribers run asynchronously; failure does not block the start call.
- Portal routing failures degrade to the public link (D10).

### Tenant & Data Isolation Risks
- Public routes resolve the tenant only from the token's quote; every update/delete predicate joins on the token hash and copies tenant/org from the quote. Foreign-tenant staff sessions are rejected exactly like the existing public route.
- Backoffice list requires a concrete selected organization and checks the document in scope before reading rows.
- Portal routes scope by `auth.tenantId`, `auth.orgId`, and the user's linked entity ids; no request parameter can widen scope.
- The retention worker always deletes with explicit tenant/org predicates per batch.

### Migration & Deployment Risks
- Additive migration; new columns have defaults; no backfill. Safe to deploy before the code (columns unused) and to roll back (drop table/columns).

### Operational Risks
- Write volume: one write per 15 s per active viewer. Even 1 000 simultaneous viewers ⇒ ~67 small updates/s. Rate limits cap abuse per IP; the per-quote cap bounds rows.
- Storage: ~150 bytes/row; 500 rows/quote max; retention bounds growth.
- Monitoring: logger events `sales.quote_view.start_failed`, `…heartbeat_failed`, `…cap_reached`, `…retention_purged` (counts only) with `reportError` on unexpected failures.

### Risk Register

#### Inflated or fabricated viewing time
- **Scenario**: A scripted client (or the customer's tooling) sends heartbeats to inflate time, or link scanners create visits.
- **Severity**: Medium
- **Affected area**: Backoffice views data, seller decisions.
- **Mitigation**: Server clock clamp (≤ 20 s per beat, ≤ elapsed + 2 s), 4 h session cap, 500 visits/quote cap, lazy start after 3 s active time, `navigator.webdriver` skip, rate limits, accuracy hint in UI.
- **Residual risk**: Determined clients can still produce plausible fake visits; acceptable because data is advisory and only reachable with the bearer token.

#### Privacy non-compliance by a tenant
- **Scenario**: A tenant enables tracking without a legal basis or privacy notice.
- **Severity**: Medium
- **Affected area**: Tenant's legal exposure; platform reputation.
- **Mitigation**: Off by default; mandatory on-page notice; per-visit opt-out; minimised data; retention; settings hint on controller responsibility; user-guide section.
- **Residual risk**: Legal basis remains the tenant's responsibility (documented).

#### Bearer token exposure via new endpoints
- **Scenario**: Token-bearing tracking URLs leak in logs or referrers.
- **Severity**: Medium
- **Affected area**: Quote confidentiality.
- **Mitigation**: Token travels in the path exactly as on the existing public route; request logging already redacts the public quote path segment (verify in Phase 1 and extend the redaction pattern to `…/views…` if needed); `Referrer-Policy: same-origin` on the public page (existing app default checked in Phase 1). Phase 4 removes the token from portal-routed emails entirely.
- **Residual risk**: Same as today's public link.

#### Open redirect through `returnTo`
- **Scenario**: Crafted login link redirects to an external site.
- **Severity**: High if unmitigated
- **Affected area**: Portal login.
- **Mitigation**: Portal-relative suffix only, strict character whitelist, no `//`, `\`, `..`, scheme; always prefixed with `/{orgSlug}/portal`; unit + integration tests with payloads.
- **Residual risk**: Low.

#### Portal routing mismatch
- **Scenario**: Recipient email matches a portal user of the same organization who is not entitled to the quote.
- **Severity**: Medium
- **Affected area**: Email delivery.
- **Mitigation**: Link only when the user is linked to the quote's customer and holds `portal.quotes.view`; portal routes re-check the same scope on every request, so a wrong link cannot disclose data (worst case: 404 in the portal).
- **Residual risk**: A user who loses access after the send sees a 404; acceptable.

#### Logo made public
- **Scenario**: A tenant considers its logo confidential.
- **Severity**: Low
- **Affected area**: Directory branding.
- **Mitigation**: Logos are shown on customer-facing documents by definition; the upload hint says the file is publicly readable; external URLs remain an option.
- **Residual risk**: Accepted.

## Final Compliance Report — 2026-12-02

### AGENTS.md Files Reviewed
- `AGENTS.md` (root), `BACKWARD_COMPATIBILITY.md`
- `packages/core/AGENTS.md` (API Routes, Module Setup, Cross-Module Coupling, Events, Encryption, Widgets, Portal Pages)
- `packages/core/src/modules/sales/AGENTS.md`
- `packages/core/src/modules/customer_accounts/AGENTS.md`
- `packages/ui/AGENTS.md` (Portal Extension, CrudForm, DataTable)
- `.ai/qa/AGENTS.md`, `.ai/lessons/materialize-locking-prune-batches.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root | No direct ORM relationships between modules | Compliant | `customer_user_id`, `organization_id` are FK ids only |
| root | Filter by `organization_id`; no cross-tenant exposure | Compliant | Every route and the worker scope by tenant + org |
| root | zod validation in `data/validators.ts` | Compliant | All new inputs |
| root | `findWithDecryption` for reads | Compliant | `SalesQuoteView`, `SalesQuote`, `Organization` reads |
| root | No hard-coded user-facing strings | Compliant | i18n section |
| root | Optimistic locking on new user-editable entities/forms | Compliant | Settings form uses `updatedAt`; visit rows are not user-editable |
| root | DS tokens / shared primitives | Compliant | `Alert`, `StatusBadge`, `DataTable`, `EmptyState`, `LoadingMessage`; no raw status colours |
| root | `pageSize ≤ 100` | Compliant | 20 default, 100 max; portal 50 |
| root | Mirror app `(frontend)` changes to create-app template | Compliant | Phase 4 step 3 |
| core | API routes export `openApi` + per-method `metadata` | Compliant | |
| core | Custom write routes use mutation guards | Compliant with justified exception | Settings PUT runs guards; anonymous telemetry routes excluded (D7) |
| core | Mutations as undoable commands | Compliant with justified exception | Settings via command; telemetry not a command (D6) |
| core | Events via `createModuleEvents` | Compliant | `sales.quote.viewed` |
| core | Optional peers via `tryResolve`, graceful degradation | Compliant | D10, coupling table, decoupling test |
| core | New features added to `setup.ts` default roles | Compliant | Staff + customer role grants |
| core | Encryption maps for PII | Compliant | `viewer_label` |
| sales | Document flow/workflow states unchanged | Compliant | Acceptance logic extracted unchanged |
| customer_accounts | Portal RBAC via `requireCustomerFeature`, grants via `defaultCustomerRoleFeatures` | Compliant | |
| ui | Portal pages have `page.meta.ts`; detail pages omit `nav` | Compliant | |
| qa | Integration coverage for every new API/UI path, self-contained fixtures | Compliant | Testing Strategy table |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | |
| API contracts match UI/UX section | Pass | |
| Risks cover all write operations | Pass | start/heartbeat/delete/settings/purge/accept/logo upload |
| Commands defined for all mutations | Pass (with D6 exception) | |
| Cache strategy covers all read APIs | Pass | No caching by design (D8); public routes uncached as today |

### Non-Compliant Items
None.

### Verdict
- **Fully compliant** for design review; Open Questions Q1–Q7 carry defaults and must be confirmed before implementation.

## Changelog

### 2026-12-02
- Initial specification.
