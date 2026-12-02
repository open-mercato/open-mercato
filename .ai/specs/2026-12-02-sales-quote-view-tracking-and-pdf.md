# Sales Quote View Tracking, Printable PDF and Portal Quote Links

- **Scope:** OSS. The owner is `packages/core/src/modules/sales`. There are narrow, additive changes in `directory` (Phase 2), `customer_accounts` (one label), and in `portal` plus the app/template `(frontend)` catch-all (Phase 4).
- **Status:** Draft. Design only, not implemented.
- **Risk / Priority (proposed):** `risk-medium` (new anonymous write endpoints, privacy-sensitive data) · `priority-medium`
- **Related specs:** [`2026-11-03-sales-quote-cc-recipients.md`](2026-11-03-sales-quote-cc-recipients.md), [`2026-11-04-sales-quote-send-refresh.md`](2026-11-04-sales-quote-send-refresh.md), [`2026-11-04-issue-8140-default-quote-validity.md`](2026-11-04-issue-8140-default-quote-validity.md), [`2026-06-08-organization-sidebar-logo.md`](2026-06-08-organization-sidebar-logo.md), [`2026-08-10-document-generators.md`](2026-08-10-document-generators.md), [`enterprise/2026-11-13-per-tenant-branding.md`](enterprise/2026-11-13-per-tenant-branding.md), [`2026-04-21-portal-page-nav-metadata.md`](2026-04-21-portal-page-nav-metadata.md)

## TLDR

**Key Points:**
- A seller sends a quote. The customer opens it through the existing public token link (`/quote/{token}`). If the recipient has a customer-portal account linked to the quote's customer, they open it through a new portal quote page instead.
- Both surfaces record **when** a person viewed the quote and **for how long** (active, visible time). Both let the customer **save the quote as a PDF** that carries the seller organization's logo.
- Sellers see a **Customer views** tab under the quote. After conversion the same tab appears under the resulting order. It shows KPIs (visits, total active time, first/last view, scroll depth, printed) and one row per visit.

**Scope:**
- **Phase 1: view tracking on the public link.**
  - Per-organization tracking mode: `off` (default), `notice` or `consent`.
  - Visitor classification: human / bot / own. Only humans are recorded.
  - Cumulative, replay-safe pulses.
  - `sales_quote_views` table, backoffice tab, and retention purge.
- **Phase 2: customer-facing quote document.**
  - Shows the organization's *document logo* and has a print stylesheet.
  - "Save as PDF" uses the browser's print-to-PDF.
  - Print events are recorded.
  - `directory` gains a small, anonymously readable logo asset.
- **Phase 3: portal pages.** Quote list, detail and accept pages for portal users, tracked with channel `portal` and the viewer's identity.
- **Phase 4: portal routing at send time.**
  - The send route links to the portal for recipients who have a linked portal account.
  - Portal password login honours a validated `returnTo`.
- **Phase 5 (optional, deferrable): attention by section.** Per-line-item dwell time and an attention chart.

**Concerns:**
- Recording an external person's viewing behaviour is personal data and may fall under ePrivacy Art. 5(3). The feature mitigates this as follows:
  - It is off by default and set per organization.
  - It is disclosed to the visitor, with an opt-out per visit.
  - It offers a consent-first mode.
  - It stores minimal data: no IP, no user agent, no cookies, no local storage.
  - Data is purged after a configurable retention window.
- Durations are estimates, with limits documented in § Duration measurement and accuracy limits.
- In the default design, "Save as PDF" is the browser's print-to-PDF, not a server-generated file (see Q2).

## Open Questions

Each question has a proposed default, and the rest of the spec already applies it. A different answer changes only the sections the question names.

- **Q1: one spec or several?**
  - View tracking (Phases 1 and 5), the printable document (Phase 2) and the portal variant (Phases 3 and 4) can each be deployed on their own. The seams are `QuoteDocumentView` and the tracker hook.
  - Per the spec checklist, the split is a maintainer decision.
  - **Default: one spec with phased PRs**, because the client requirement ties the three together and they share one tracking contract.
  - **Author recommendation if maintainers prefer a split: three specs**:
    - A = Phases 1 + 5
    - B = Phase 2
    - C = Phases 3 + 4, depending on A and B
  - Each phase section is written so it can be lifted out verbatim.
- **Q2: PDF mechanism.**
  - A server-rendered PDF file would need one of two things:
    - the `document-generators` engine (`@react-pdf/renderer`), which is not yet implemented;
    - or `pdf-lib`, already a core dependency, plus `@pdf-lib/fontkit` and a bundled Unicode font, both new production dependencies. `pdf-lib`'s standard fonts only encode WinAnsi, so `ą`, `ł` and `ő` fail.
  - **Default: browser print-to-PDF from a print-optimized page.** It needs no new dependency, is Unicode-safe, and works the same on both surfaces.
  - If a downloadable server file is mandatory, Phase 2 instead registers a customer-facing `sales.offer` template once `document-generators` ships, and depends on that spec.
- **Q3: document logo storage.**
  - Neither attachment shape works for both audiences:
    - A scoped attachment in a public partition returns 401 to anonymous viewers (`attachments/lib/access.ts` `checkAttachmentAccess`).
    - An unscoped one returns 404 to signed-in staff, because the read routes add tenant/org filters (`attachments/api/image/[id]/[[...slug]]/route.ts`).
  - **Default: `directory` stores a write-once, size-capped *document logo* asset in its own table and serves it from an anonymous route.** This follows the design of the enterprise per-tenant branding spec, Q4. The sidebar logo (`logoUrl`) is unchanged.
  - Alternative: allow only external `https` logo URLs on customer-facing documents.
- **Q4: privacy defaults.**
  - **Default:**
    - Tracking mode is `off` until an organization chooses `notice` or `consent`.
    - Retention is 365 days, within a range of 30–1095.
    - The notice is always shown when tracking is on.
    - `notice` mode offers "Don't record this visit".
    - `consent` mode sends nothing until the visitor clicks "Allow".
  - The settings page recommends `consent` for organizations serving EU visitors without a documented exemption.
- **Q5: portal deep link through login.**
  - **Default: Phase 4 adds `returnTo` to the catch-all redirect and to the portal password login only.**
  - The magic-link flow keeps landing on the dashboard in v1. Carrying `returnTo` through it changes the `customer_accounts` magic-link request contract, the job payload and the email builder; that is listed as future work.
- **Q6: who "has a portal account"?** **Default: a link goes to the portal only when all of these hold:**
  - The portal user is active, not deleted, and belongs to the quote's organization.
  - Their email equals the quote's primary recipient, case-insensitive, via `customerUserService.findByEmail`.
  - They are linked to the quote's customer: `personEntityId` or `customerEntityId` equals `quote.customerEntityId`.
  - They hold `portal.quotes.view`.
  - The tenant has `portal_enabled` on.
- **Q7: fallback link in portal emails.**
  - **Default: portal-routed emails carry only the portal link, with no bearer token in the mailbox.**
  - The send still rotates the stored acceptance token, as every send does today (`send/route.ts`). The effect is that public links from earlier sends stop working, which is the existing behaviour. No public link is issued for that send.
- **Q8: identity on the public link.** See § Viewer identity. **Default: the public link stays anonymous; identity exists only in the portal channel.** Per-recipient view links are future work.

---

## Overview

Open Mercato already lets a seller send a quote by email (`POST /api/sales/quotes/send`):
- The email carries a bearer link to an unauthenticated page (`frontend/quote/[token]`), backed by `GET /api/sales/quotes/public/[token]`.
- On that page the customer can accept the quote (`POST /api/sales/quotes/accept`), which converts it into an order.
- CC recipients get a copy without the link (#8460).

Missing today:
- The seller cannot tell whether, when or for how long the customer looked at the quote.
- The customer cannot keep a branded copy of the quote: the page has no logo and no print layout.
- Customers with a portal account are still sent to the anonymous page. The portal has no quote pages at all, although the default `buyer` portal role already holds `portal.quotes.view`.

This spec adds these capabilities in the `sales` module. It does not depend on customer type: direct customers, distributors and any other CRM classification are treated alike, and routing depends only on whether a portal account exists.

> **Market Reference:** proposal tools PandaDoc, Qwilr and Proposify; open-source Odoo portal quotations and Dolibarr public proposals; an internal prior-art app (a document-reading tracker built on Open Mercato).
>
> **Adopted:**
> - A per-visit log with active time, scroll depth and print events (PandaDoc/Qwilr).
> - Portal-first delivery for known customers and a public link for everyone else (Odoo).
> - Cumulative, max-merged pulses bounded by the session's age.
> - Human/bot/own visitor classification.
> - Optional per-section attention.
>
> **Rejected:**
> - Email open pixels: image proxies make them meaningless, and they are a stronger privacy intrusion.
> - Cursor, selection or IP/device storage.
> - Always-on tracking without opt-in.
> - Tracking every recipient through shared links.

## Problem Statement

1. **No engagement signal.** Sellers follow up blind. They cannot prioritise quotes the customer actually read, nor notice that a quote was never opened.
2. **No branded copy.** Customers routinely need to file or forward a PDF of the offer internally. Today they can only screenshot an unbranded page.
3. **Portal users are treated as strangers.** A customer who already signs in to the portal receives an anonymous link and cannot find their quotes in the portal.
4. **Privacy.** In an OSS platform, a feature that records viewing behaviour must be safe by default for every tenant, including EU tenants.

## Proposed Solution

1. **Tracking contract (Phase 1).**
   - A *visit* is one page load of a quote surface that reached at least 3 s of active time.
   - The browser ticks once per second and keeps cumulative `activeSeconds`, `tabSeconds` and `maxScrollPercent`. It reports them through a start call and then cumulative *pulses* every 10 s, plus a final pulse when the tab is hidden.
   - The server max-merges the counters and bounds them by the visit's wall-clock age, so replayed, reordered or forged pulses cannot add time.
   - After the start call, pulses authenticate with a per-visit secret. The quote's bearer token is never repeated in tracking URLs.
2. **Visitor classification (Phase 1).** At start, the request is classified:
   - **bot**: link scanners, prefetchers, headless browsers;
   - **own**: a signed-in staff member of the same tenant previewing;
   - **human**: everyone else.
   Only human visits are stored.
3. **Backoffice tab (Phase 1).** An injected tab widget on `sales.document.detail.quote:tabs` and `…order:tabs` shows `KpiCard`s and a visits `DataTable`. It polls while someone is viewing.
4. **Printable quote document (Phase 2).**
   - The public page's markup moves into a reusable `QuoteDocumentView`, with the organization's name and document logo in the header and Tailwind `print:` variants.
   - "Save as PDF" calls `window.print()`. A `beforeprint` listener marks the visit as printed.
5. **Portal pages (Phase 3).** `sales` contributes `/{orgSlug}/portal/quotes` and `/{orgSlug}/portal/quotes/{id}`. They reuse `QuoteDocumentView`, the tracker (channel `portal`) and a shared acceptance helper.
6. **Portal routing (Phase 4).** At send time, `resolveQuotePortalLink` chooses between the portal URL (built with `urlForCustomerOrg`) and the public token URL. Portal password login gains a validated `returnTo`.
7. **Attention by section (Phase 5, optional).** Each active second is credited to the quote section crossing the middle of the viewport: header, each line, adjustments, totals, acceptance.

### Viewer identity (Q8)

- **The public link has exactly one addressee.** `sales_quotes.acceptance_token` is one column per quote. CC copies are sent without the link (`sendCcCopies` in `api/quotes/send/route.ts`, spec 2026-11-03), so the public link only ever reaches the primary recipient.
- **What the public channel cannot see.** Forwarding is unobservable. The public channel therefore records "someone with the link" and never claims who it was.
- **Alternatives considered:**
  - **Per-recipient view-only links.** One token per recipient (primary and CC) in a new `sales_quote_recipient_links` table. The acceptance token stays primary-only, so the #8460 contract holds. Rejected for now: it changes what CC recipients receive, which is a product decision outside this brief, and the email address is still only a proxy for identity. It can be added later as a new `channel` value without schema breakage.
  - **Email-gated public page.** Rejected: friction, and still not identity.
  - **Chosen: identity only in the portal channel.** There, the viewer is an authenticated portal user.

### Design Decisions

| # | Decision | Rationale |
|---|----------|-----------|
| D1 | A separate `sales_quote_views` table; nothing is written to `sales_quotes` | Pulses every 10 s would bump `sales_quotes.updated_at`. That causes false optimistic-lock 409s for sellers editing the quote, and CRUD cache churn. |
| D2 | Cumulative counters, server max-merge, bounded by `now() - started_at + 15 s` | Idempotent and replay-safe, so no deduplication is needed. Delta reporting would double-count retries. Client-only numbers are forgeable. |
| D3 | `quote_id` is a plain UUID with no FK constraint; `order_id` is nullable | Deletion and conversion hard-delete `sales_quotes` rows (`commands/documents.ts`). Visit history must survive conversion. Orphans are purged by retention. |
| D4 | Tracking mode lives in the existing org-scoped `SalesSettings` | `SalesSettings` is where sales configuration lives. The organization is the controller unit a tenant admin manages. |
| D5 | No IP, user agent, referrer, cookie or local/session storage is stored. The UA is read transiently to classify, then discarded | Data minimisation. A unit test pins the column whitelist. |
| D6 | Visit writes are not commands and are not audit-logged | They are telemetry from an anonymous actor, not business mutations. There is no actor to attribute, nothing to undo, and audit rows per pulse would flood the action log. Settings and logo changes are commands. |
| D7 | Tracking endpoints do not run route mutation guards | Guards (record locks, approvals) protect seller edits of business resources and need an authenticated `userId`. A seller's record lock must not stop the customer from reading. No business record is mutated. |
| D8 | Custom read route instead of `makeCrudRoute` for the backoffice list | Rows change every 10 s while someone views, so the CRUD list cache would be stale or invalidated per pulse. The route also returns aggregates. |
| D9 | Print-to-PDF (Q2 default) | No new dependency, full Unicode, one rendering path, works offline. |
| D10 | `sales` owns all portal glue | `sales` is the optional consumer of `customer_accounts`/`portal`. It resolves their services with `tryResolve` and falls back to the public link. `customer_accounts` never imports `sales`. |
| D11 | Per-visit secret for pulses and discard | Keeps the quote token out of repeated URLs and logs. One capability is shared by the public and portal channels, so there is one pulse endpoint. |
| D12 | Lazy start: a visit row exists only after ≥ 3 s active time | Bounce opens and scanner detonations are never stored. This is minimisation and accuracy at once. |

### Alternatives Considered

| Alternative | Why rejected |
|-------------|-------------|
| Email open pixel | Image proxies (Gmail, Apple Mail Privacy Protection) pre-fetch pixels, so "opened" means nothing. It is also a stronger privacy intrusion. |
| Record a view on `GET /api/sales/quotes/public/[token]` | GET must stay free of side effects. Link scanners would create false views, and there would be no duration. |
| `first_viewed_at`/`view_count` columns on `sales_quotes` | Ruled out by D1. A quote list column can later read aggregates through a response enricher. |
| Delta heartbeats | Not idempotent (D2). |
| `navigator.sendBeacon` for the final pulse | `apiCall` passes `RequestInit` through, so `keepalive: true` gives the same delivery guarantee through the mandated HTTP helper. |
| Server-side PDF via `puppeteer-core` (from `packages/documents`) | Needs a Chromium binary on every deployment and a `core` → `documents` dependency. |
| Store the document logo as a public attachment | Neither attachment shape serves both anonymous and staff viewers (Q3). |

## User Stories / Use Cases

- **US1:** A sales admin (has `sales.settings.manage`) chooses tracking mode `consent` and sets retention, so sellers get engagement data and the organization stays within its privacy policy.
- **US2:** A customer opening the public link sees a short notice. In `consent` mode, nothing is recorded until they click "Allow". In `notice` mode, they can click "Don't record this visit".
- **US3:** A seller (has `sales.quote_views.view`) opens a sent quote and sees KPIs and a list of visits. After the customer accepts, the same history is visible on the order.
- **US4:** A customer clicks "Save as PDF" and gets a print-ready A4 document with the seller's logo and name, the line items and the totals. Buttons and the notice are not printed. The seller sees "Printed / saved" on that visit.
- **US5:** A portal user opens Quotes in the portal, sees quotes sent to their company or person, opens one, saves it as PDF and accepts it.
- **US6:** A seller sends a quote to a recipient who is a portal user linked to the quote's customer. The email links to the portal quote page. After signing in with a password, the user lands on that quote.
- **US7:** A seller sends a quote to a recipient without a portal account. Behaviour is unchanged: they get the public token link.
- **US8 (Phase 5):** A seller sees which lines the customer spent the most time on.

## Architecture

```
Customer browser                                   sales module (server)                        soft-optional peers
────────────────                                   ─────────────────────                        ───────────────────
/quote/{token}  ─GET public/[token]──────────────▶ serializePublicQuote + viewTracking{mode}
 (QuoteDocumentView + useQuoteViewTracker)
  ≥3 s active ─POST /api/sales/quote-views {token}▶ classify (human/bot/own), gate, insert ──▶ emit sales.quote.viewed
  every 10 s  ─POST /api/sales/quote-views/{id}/pulse {secret, cumulative counters}
  hidden      ─same, keepalive
  opt-out     ─POST /api/sales/quote-views/{id}/discard {secret}

/{orgSlug}/portal/quotes/{id}  (Phase 3)
  ─GET  /api/sales/portal/quotes/{id}────────────▶ customer auth, scope by tenant+org+customer entity ids
  ─POST /api/sales/portal/quotes/{id}/views──────▶ start (channel portal) → same pulse/discard routes
  ─POST /api/sales/portal/quotes/{id}/accept─────▶ acceptSentQuote() (shared with public accept)

Backoffice detail tab sales.injection.quote-views ─GET /api/sales/quote-views?documentKind&documentId─▶ KPIs + page

POST /api/sales/quotes/send (Phase 4) ─▶ resolveQuotePortalLink() ─tryResolve─▶ customerUserService, customerRbacService,
                                                                               featureTogglesService, urlForCustomerOrg
Worker sales:quote-view-retention ◀─ daily system schedule (schedulerService, if present)
                                  ◀─ opportunistic enqueue (≤ 1 per org per 24 h) from start/list calls
```

### Duration measurement and accuracy limits

**Client** (`useQuoteViewTracker`, in `sales/components/quote-view-tracking/`):
- **Tick.** Every 1 s, while `document.visibilityState === 'visible'`:
  - `tabSeconds += 1`;
  - if there was any `scroll`, `wheel`, `keydown`, `pointerdown`, `pointermove` or `touchstart` in the last 30 s (`IDLE_AFTER_S = 30`), then `activeSeconds += 1`.
  - `maxScrollPercent` tracks the deepest point of the document shown in the viewport, from 0 to 100.
- **Start.**
  - The start call fires once `activeSeconds ≥ 3` (`READ_THRESHOLD_S = 3`, D12).
  - It never fires when `navigator.webdriver === true`.
  - In `consent` mode, it fires only after the visitor clicks "Allow"; counting also starts at that click.
- **Pulses.** While visible, a pulse is sent every 10 s (`PULSE_S = 10`) with the cumulative counters. A final pulse is sent with `keepalive: true` on `visibilitychange → hidden` and on `pagehide`.
- **Server answers.**
  - Start answers `204` (not recorded): the hook stops for this page load.
  - Pulse answers `{ accepted: false }` (visit expired after 30 min hidden, or tracking switched off): the hook resets its counters and starts a new visit on the next active period. If the page payload now says `mode = 'off'`, it stops.
- **State.** The visit id and secret live only in memory (D5). The hook is a no-op when `viewTracking.mode = 'off'`.

**Server merge.** One statement per pulse:
- `active = GREATEST(old, LEAST(:active, age_s + 15, 14400))`
- `tab = GREATEST(old_tab, LEAST(:tab, age_s + 15, 14400), active)`
- `scroll = LEAST(100, GREATEST(old, :scroll))`

Here `age_s = ceil(now() - started_at)` in seconds. The merge applies only while all of these hold:
- the visit is ≤ 4 h old;
- it was seen within the last 30 min;
- the organization's mode is not `off`.

**Accuracy limits.** Shown as a tooltip in the backoffice tab and documented in the user guide:
- A lost final pulse (crash, mobile OS kill, network loss) undercounts by up to 10 s.
- Reading without any interaction for more than 30 s counts toward `tab` time, not `active` time. The tab shows both.
- Two tabs open at once produce two visits whose times overlap. The summary sums them.
- **Missed views:**
  - Without JavaScript, nothing is tracked.
  - Headless clients that hide `navigator.webdriver` and a scanner-like user agent, and that simulate 3 s of interaction, can still create a visit.
  - In `consent` mode, visitors who decline are invisible.
- On the public link the viewer is anonymous (§ Viewer identity).
- Seller previews are never recorded (`own`).

### Visitor classification

Decided once, in the start call. The user agent is read transiently and never stored (D5).
- **own:** the request carries a staff session, via `getAuthFromRequest`, whose effective tenant (`resolveEffectiveTenantId`) equals the quote's tenant. Not recorded, and `GET public/[token]` reports `viewTracking.mode = 'off'` to that browser.
- **bot:** any of these:
  - an empty `User-Agent`;
  - a `User-Agent` containing an entry of `QUOTE_VIEW_BOT_UA_MARKERS` (a constant in `sales/lib/quoteViewClassifier.ts`, seeded with common link-scanner/crawler/headless markers, e.g. `bot`, `crawler`, `spider`, `preview`, `headless`, `python-requests`, `curl`, `wget`, `safelinks`, `proofpoint`, `mimecast`, `barracuda`);
  - `Sec-Purpose` or `Purpose` containing `prefetch`;
  - the client flag `webdriver: true` in the body.
  Not recorded.
- **human:** everyone else.

Classification answers `204` either way, so it gives no oracle.

### Commands & Events

- **Command `sales.settings.quote_view_tracking.save`** (new, narrow, in `sales/commands/settings.ts`).
  - **Input:** `{ mode, retentionDays }` plus scope.
  - **Execute:** in one transaction, load the org's `SalesSettings` with a pessimistic write lock, creating it with the module defaults if it is missing (as `loadSalesSettings` does). Enforce the optimistic lock on `updatedAt`, then set the two fields.
  - **Undo payload:** written via the standard log entry, read with `extractUndoPayload()`. Shape:
    `{ settingsId, before: { mode, retentionDays }, after: { mode, retentionDays }, createdRow: boolean }`
  - **Undo:**
    - Lock the row.
    - If the current values differ from `after`, raise a 409 conflict; a later change wins.
    - Otherwise restore `before`.
    - When `createdRow` is true, `before` is the column defaults (`off`, 365). The row is never deleted, because other settings may have been written to it in the meantime.
  - **Redo:** re-executes with `after`.
- **Command `directory.organization.document_logo.set`** (Phase 2, in `directory`).
  - Sets or clears `organizations.document_logo_asset_id`.
  - Undo restores the previous asset id. Assets are write-once, so undo never needs the bytes.
- **Event `sales.quote.viewed`** (`category: 'lifecycle'`, `entity: 'quote'`).
  - Emitted once per human visit, when the visit row is created.
  - **Payload:** ids only, no PII: `{ quoteId, orderId, viewId, channel, isFirstView, organizationId, tenantId }`.
  - Not `clientBroadcast`: the browser event stream filters by tenant/org/role, not by feature, so broadcasting would show viewing activity to users without `sales.quote_views.view` (`packages/events/AGENTS.md`).
  - Consumers must tolerate a visit that was later discarded by the visitor.
- **No events for pulses.** No commands for visit rows (D6). Opt-out, erasure and retention deletes are irreversible by design.
- Phase 3 adds no command: portal acceptance runs the same conversion command as public acceptance.

### Module coupling (cross-module touchpoints)

| Touchpoint | Mechanism | Owner | Module-absent behaviour |
|---|---|---|---|
| Organization name, document logo, `logoUrl` for the document header | FK id (`quote.organizationId`), read of `directory` `Organization` via `findOneWithDecryption`. No ORM relation; sales already depends on directory scope utilities | sales (read) | n/a: directory is a core dependency |
| Document logo asset (Phase 2) | `directory` entity, routes and command | directory | n/a |
| Portal auth on portal routes (Phase 3) | Import `getCustomerAuthFromRequest`/`requireCustomerFeature` from `@open-mercato/core/modules/customer_accounts/lib/customerAuth` (precedent: `warranty_claims/api/portal/*`) | sales | With `customer_accounts` disabled, routes answer 401 and the pages are unreachable (no portal shell) |
| Portal-link decision at send time (Phase 4) | `tryResolve` of `customerUserService`, `customerRbacService`, `featureTogglesService`, then `urlForCustomerOrg` | sales | Any of these means the public token link (today's behaviour), logged at `info`: a service is absent, a call throws, or `PLATFORM_PORTAL_BASE_URL` is unset in production |
| Portal user deletion (Phase 3) | Subscriber `sales/subscribers/deleteQuoteViewsOnCustomerUserDeleted.ts` on `customer_accounts.user.deleted` | sales | The subscriber never fires; rows age out through retention |
| Retention schedule | `schedulerService.register` system schedule, resolved soft-optionally (precedent: `customer_accounts/setup.ts`), plus the opportunistic enqueue | sales | Without a scheduler, the opportunistic enqueue still purges |
| `returnTo` after login (Phase 4) | Edit in the `portal` login page and the `(frontend)` catch-all | portal / app | n/a |

## Data Models

### SalesSettings (existing, additive columns, Phase 1)

| Column | Type | Default | Notes |
|---|---|---|---|
| `quote_view_tracking_mode` | `text not null` | `'off'` | `'off' \| 'notice' \| 'consent'` (zod enum; DB `check`) |
| `quote_view_retention_days` | `integer not null` | `365` | Validated 30–1095 |
| `quote_view_purged_at` | `timestamptz null` | `null` | Last purge for this org; throttles the opportunistic enqueue |

`SalesSettings` already has `updated_at`. The settings route returns it for optimistic locking.

### SalesQuoteView (new, table `sales_quote_views`, Phase 1)

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid pk default gen_random_uuid()` | `viewId` |
| `tenant_id`, `organization_id` | `uuid not null` | Copied from the quote |
| `quote_id` | `uuid not null` | Plain UUID, no FK constraint (D3) |
| `order_id` | `uuid null` | Set by the convert command |
| `channel` | `text not null` | `'public_link' \| 'portal'` (DB `check`) |
| `customer_user_id` | `uuid null` | Portal only. FK id into `customer_accounts`, no relation |
| `viewer_label` | `text null` | Portal only. Snapshot of the portal user's display name. **Encrypted** |
| `secret_hash` | `text not null` | `hashAuthToken(secret)`. The secret is returned once, at start |
| `started_at` | `timestamptz not null` | Server time at start |
| `last_pulse_at` | `timestamptz not null` | Server time of the last accepted pulse |
| `active_seconds` | `integer not null default 0` | Max-merged, ≤ 14 400 |
| `tab_seconds` | `integer not null default 0` | Max-merged, ≥ `active_seconds` |
| `max_scroll_percent` | `smallint not null default 0` | 0–100 |
| `printed_at` | `timestamptz null` | First print in this visit (Phase 2); deduplicated by column |
| `created_at`, `updated_at` | `timestamptz not null` | Standard |

- **No `deleted_at`:** rows are not user-editable and are hard-deleted by opt-out, erasure and retention.
- **Indexes:**
  - `(tenant_id, organization_id, quote_id, started_at desc)`;
  - `(tenant_id, organization_id, order_id) where order_id is not null`;
  - `(organization_id, started_at)` for retention batches;
  - `(customer_user_id) where customer_user_id is not null` for erasure.
- **Conversion:** `convertQuoteToOrderCommand` (same module) runs `nativeUpdate(SalesQuoteView, { quoteId, tenantId, organizationId }, { orderId })` inside its existing transaction. Its undo sets `orderId` back to `null`. The order tab queries `quote_id = :id OR order_id = :id`, which also covers the default conversion, where the order reuses the quote id.
- **Bounding:** a soft cap of 500 visit rows per quote (`MAX_VISITS_PER_QUOTE`), checked in the start insert. It is approximate under concurrent starts, which is acceptable because it only bounds storage. When over the cap, start answers `204` and logs `sales.quote_view.cap_reached`.

### SalesQuoteViewSection (new, table `sales_quote_view_sections`, Phase 5 only)

| Column | Type | Notes |
|---|---|---|
| `view_id` | `uuid not null` | Same module; FK with `on delete cascade` |
| `tenant_id`, `organization_id` | `uuid not null` | |
| `anchor` | `text not null` | `header`, `line:<quoteLineId>`, `adjustments`, `totals`, `acceptance` |
| `position` | `smallint not null` | Render order |
| `seconds` | `integer not null` | Max-merged, ≤ the parent visit's `active_seconds` |

- Unique key `(view_id, anchor)`.
- Line anchors are accepted only for line ids that belong to the visit's quote (validated in the pulse statement). Unknown anchors are dropped, so a token holder cannot plant labels.
- At most 300 sections per visit.
- No titles are stored; labels are resolved from the quote's current lines when read.

### Directory document logo (new, Phase 2)

- **`organizations.document_logo_asset_id`**: `uuid null`, an additive column on `Organization`.
- **Table `directory_organization_logo_assets`** (entity `OrganizationLogoAsset`, write-once):

  | Column | Type |
  |---|---|
  | `id` | `uuid` |
  | `tenant_id` | `uuid` |
  | `organization_id` | `uuid` |
  | `content_type` | `text` (`image/png`, `image/jpeg` or `image/webp`) |
  | `byte_size` | `integer`, ≤ 262 144 |
  | `width`, `height` | `integer`, ≤ 2048 |
  | `sha256` | `text` |
  | `data` | `bytea` (precedent: `forms` attachments) |
  | `created_at` | `timestamptz` |

- No encryption: these are public brand assets.
- **Garbage collection:** an upload deletes that organization's unreferenced assets older than 30 days, at most 20 per call. The 30 days keep undo targets alive.

### Encryption

- `sales/encryption.ts` gains an entry for `sales:sales_quote_view` with field `viewer_label`. There is no `hashField`, because the field is never queried by value.
- Every read of `SalesQuoteView` goes through `findWithDecryption`/`findOneWithDecryption`. Raw SQL is used only for the pulse/aggregate statements, and they never select `viewer_label`.
- `secret_hash` is a one-way hash; it is never returned.
- The other columns are ids, timestamps and integers.
- A unit test pins the exact column whitelist of `sales_quote_views`, so a future change cannot add IP, user agent or referrer without failing review (D5).

### Privacy, legal basis, retention (GDPR / ePrivacy)

- **Roles.** The tenant organization is the controller; the platform operator is the processor. The feature ships `off`, and enabling it is the controller's decision.
- **Legal basis.**
  - The settings page explains the two modes and does not claim exemption. Collecting interaction signals from the visitor's device can fall under ePrivacy Art. 5(3) (EDPB Guidelines 2/2023) even without storage.
  - `consent` mode records nothing before an explicit "Allow".
  - `notice` mode relies on the controller's own assessment, for example legitimate interest plus an objection right.
  - The user guide states that this is not legal advice.
- **Transparency (Art. 13).**
  - Whenever the mode is not `off`, both surfaces show a non-dismissable notice: "{Organization} records when and for how long this quote is viewed, to follow up on it."
  - The notice links to the organization's privacy policy when one is configured (`content` legal pages, soft-optional); otherwise it shows text only.
- **Objection.**
  - In `notice` mode, "Don't record this visit" calls `discard`, which deletes the row, and stops the tracker for this page load.
  - In `consent` mode, "Don't allow" means nothing is sent.
  - Neither choice persists across page loads (D5), and the notice says so.
- **Minimisation.** No IP, user agent, geolocation, referrer, cursor, selection or device model is stored (D5).
- **Retention.** The worker deletes:
  - rows with `started_at < now() - retention_days` for each organization (organizations without a settings row use 365);
  - orphans older than 30 days that have no `sales_quotes` row with `quote_id` and no `sales_orders` row with `order_id`/`quote_id`.
  Batches of 1000 use a `MATERIALIZED` CTE with tenant/org predicates (lesson: materialize prune batches).
- **Retention triggers.**
  - A daily system schedule, when `schedulerService` is registered.
  - The start call and the backoffice list call enqueue a purge job for the organization when `quote_view_purged_at` is older than 24 h. A conditional `UPDATE … RETURNING` claims the slot, so at most one job is enqueued per org per day.
  - The settings save enqueues one too.
  - Manual: `yarn mercato sales worker sales-quote-view-retention`.
  - Without a scheduler, an organization with no tracking traffic and no backoffice reads is purged only when next used. This residual is documented.
- **Erasure.** Deleting a portal user deletes their portal-channel visits (subscriber). Public-link visits carry no viewer identity beyond the quote's customer; erasing the customer follows the quote's own retention.
- **Disabling** (mode `off`) stops new visits and pulses immediately, because the gate is evaluated on every write. Existing rows age out under retention. The settings page says so.
- **Database usage reporting.** `sales/di.ts` registers a `databaseUsageRetentionProviderKey('sales')` provider describing the `sales.SalesQuoteView` policy (`triggerKind: 'scheduled_worker'`, with retention days as the rule).

## API Contracts

All routes:
- export `openApi` and per-method `metadata`;
- validate inputs with zod schemas in `sales/data/validators.ts` (or `directory/data/validators.ts`);
- return errors as `{ error: string }` with translated messages.

The "not found" message is identical for unknown, foreign-tenant and wrong-token cases.

**Shared rules for the anonymous tracking routes:**
- **Cross-site check:** `isCrossSiteBrowserRequest` from `@open-mercato/shared/lib/url`. It accepts `Sec-Fetch-Site: same-origin` and host-matched origins, so it works on portal custom domains (precedent: portal login).
- **Rate limits:** `readEndpointRateLimitConfig` + `checkRateLimit`, keyed by client IP.
- **Body size:** ≤ 8 KB in Phases 1–4, ≤ 32 KB in Phase 5. Read with `readJsonSafe`; anything larger gets 413.
- **Headers:** `Cache-Control: no-store`.
- **Request cost:** one request container, `getAuthFromRequest` at most once (start only), and no `em.fork()` unless a transaction needs it.

### Phase 1

#### `GET /api/sales/quotes/public/[token]` (changed, additive)
- The response gains `viewTracking: { mode: 'off' | 'notice' | 'consent' }`.
- It reports `off` when the setting is off or the request is classified `own`.
- It stays free of side effects.

#### `POST /api/sales/quote-views` (new): start a public-link visit
- `metadata: { POST: { requireAuth: false } }`. Rate limit `SALES_QUOTE_VIEW_START` (30/min/IP, block 300 s).
- **Request:** `{ token: uuid, activeSeconds: int 0..60, tabSeconds: int 0..3600, maxScrollPercent: int 0..100, webdriver?: boolean }`
- **Flow:**
  - Resolve the token to a quote via `hashAuthToken` + `findOneWithDecryption` (unique index).
  - `isForeignTenantActor` → 404.
  - Classify (§ Visitor classification).
- **`204`, nothing recorded,** when any of these hold:
  - the classification is not human;
  - the mode is `off`;
  - the quote is deleted or has `sentAt = null`;
  - the cap is reached.
- **Otherwise:**
  - Insert one row (`channel: 'public_link'`) with counters bounded to 15 s / 60 s.
  - Emit `sales.quote.viewed`.
  - Maybe enqueue a purge.
  - Respond `201 { viewId, secret, pulseSeconds: 10 }`.
- **Cost:** 3 statements: quote by token; settings by org; insert guarded by the cap. Plus an occasional purge-slot update.

#### `POST /api/sales/quote-views/[viewId]/pulse` (new): public and portal
- `requireAuth: false`. Rate limit `SALES_QUOTE_VIEW_PULSE` (120/min/IP).
- **Request:** `{ secret: string(43), activeSeconds: int ≥0, tabSeconds: int ≥0, maxScrollPercent: int 0..100, printed?: true, final?: boolean }`. Phase 5 adds `sections?: Array<{ anchor, position, seconds }>` (≤ 300).
- **Behaviour:** one parameterized `UPDATE sales_quote_views v … FROM sales_settings s` (Kysely query builder, no interpolation) with this WHERE clause:
  - `v.id = :viewId AND v.secret_hash = :hash`
  - `s.tenant_id = v.tenant_id AND s.organization_id = v.organization_id`
  - `s.deleted_at IS NULL AND s.quote_view_tracking_mode <> 'off'`
  - the age and expiry predicates
  It applies the merge from § Duration measurement and sets `printed_at = COALESCE(printed_at, now())` when `printed`.
- **Response:** `200 { accepted: boolean }`. A wrong id/secret pair yields `{ accepted: false }`, with no oracle about which part was wrong.

#### `POST /api/sales/quote-views/[viewId]/discard` (new): visitor opt-out
- `requireAuth: false`. Same rate limit. Body `{ secret }`.
- Deletes the row when the id and secret match. Always answers `204`.

#### `GET /api/sales/quote-views` (new): backoffice
- `metadata: { GET: { requireAuth: true, requireFeatures: ['sales.quote_views.view'] } }`. In addition, the route checks `sales.quotes.view` for `documentKind=quote` or `sales.orders.view` for `order`, using the wildcard-aware RBAC helper.
- **Query:** `{ documentKind: 'quote' | 'order', documentId: uuid, page: int ≥1 = 1, pageSize: int 1..100 = 20 }`
- **Scope:**
  - Tenant plus a concrete selected organization, from `resolveOrganizationScopeForRequest` / `resolveSingleOrganizationIdOrDeny`.
  - The document must exist in scope; otherwise 404.
  - Rows match `quote_id = :id` for a quote, or `quote_id = :id OR order_id = :id` for an order.
- **Response:**
```ts
{
  trackingMode: 'off' | 'notice' | 'consent',
  summary: { visitCount: number, firstViewedAt: string | null, lastViewedAt: string | null,
             totalActiveSeconds: number, totalTabSeconds: number, maxScrollPercent: number,
             printedCount: number, viewingNow: boolean },   // viewingNow: last_pulse_at within 25 s
  items: Array<{ id: string, channel: 'public_link' | 'portal', startedAt: string, lastPulseAt: string,
                 activeSeconds: number, tabSeconds: number, maxScrollPercent: number,
                 printedAt: string | null, viewerLabel: string | null }>,
  total: number, page: number, pageSize: number
}
```
- **Cost:** 4 statements: document scope check, settings, aggregate, page. Plus an occasional purge-slot update. No cache (D8).

#### `GET | PUT /api/sales/settings/quote-view-tracking` (new)
- Both methods require `sales.settings.manage`, matching the `/backend/config/sales` page guard.
- **Response:** `{ mode, retentionDays, updatedAt: string | null }`
- **`PUT` body:** `{ mode: enum, retentionDays: int 30..1095 }`.
- **`PUT` flow:**
  - `runRouteMutationGuards` (resource `sales.settings`, operation `update`), merging `modifiedPayload`.
  - Execute `sales.settings.quote_view_tracking.save` through the command bus, sending the optimistic-lock header value.
  - Run the `afterSuccess` callbacks, catching and logging failures.
  - A version conflict answers `409`.

### Phase 2

#### `GET /api/sales/quotes/public/[token]` (changed, additive)
The response gains:
```ts
seller: { name: string, logoUrl: string | null, logoPreserveAspectRatio: boolean }
```
`logoUrl` resolution:
1. `/api/directory/organization-logos/{document_logo_asset_id}` when that column is set.
2. Otherwise `Organization.logoUrl` when it is an absolute `https:` URL.
3. Otherwise `null`.

Private attachment URLs and plain `http:` URLs are never exposed publicly.

#### `POST /api/directory/organization-branding/document-logo` (new, `directory`)
- `requireAuth: true`, `requireFeatures: ['directory.organizations.manage']`. A concrete selected organization is required.
- **Multipart `file`:**
  - PNG/JPEG/WebP only, checked by magic bytes. No SVG.
  - ≤ 256 KB, ≤ 2048 px per side.
  - Uses the image-safety helpers from `attachments/lib/imageSafety.ts`, as `forms/api/[id]/theme-logo` does.
- **Flow:**
  - Runs `runRouteMutationGuards` (resource `directory.organization`, operation `update`).
  - Inserts an `OrganizationLogoAsset` row.
  - Executes `directory.organization.document_logo.set`.
  - Runs garbage collection.
- **Response:** `{ assetId, url }`.
- `DELETE` on the same path clears the pointer through the same command.

#### `GET /api/directory/organization-logos/[assetId]` (new, `directory`)
- `requireAuth: false`. Answers 404 unless the asset is the *current* `document_logo_asset_id` of its organization.
- **Response:** the bytes, with these headers:
  - `Content-Type` from the stored, sniffed type;
  - `X-Content-Type-Options: nosniff`;
  - `Content-Security-Policy: default-src 'none'`;
  - `Cache-Control: public, max-age=86400`.
- Asset ids are random UUIDs. Logos are public brand assets.

#### Pulse `printed` flag
Phase 2 starts sending `printed: true` from the `beforeprint` listener. The flag fires for the "Save as PDF" button and for Ctrl/Cmd+P.

### Phase 3 (portal)

**Rules for all portal routes:**
- **Auth:** `metadata: { <METHOD>: { requireAuth: false } }`. The customer is authenticated with `getCustomerAuthFromRequest`, and features are checked with `requireCustomerFeature(auth, [...], customerRbacService)`. Without a customer session the route answers `401`; without the feature, `403`.
- **Cross-site check:** POSTs use `isCrossSiteBrowserRequest`.
- **Query filters:**
  - `tenant_id = auth.tenantId`
  - `organization_id = auth.orgId`
  - `deleted_at IS NULL`
  - `sent_at IS NOT NULL`
  - `customer_entity_id IN (auth.customerEntityId, auth.personEntityId)`, with nulls removed. If both are null, lists are empty and detail answers 404.
- **Execution context:** `runWithDatabaseExecutionContext({ kind: 'tenant', source: 'portal', tenantId: auth.tenantId, operation: '<route-id>' }, …)` (precedent: `warranty_claims/api/portal/claims/route.ts`).

| Route | Feature | Contract |
|---|---|---|
| `GET /api/sales/portal/quotes` | `portal.quotes.view` | Query `page`, `pageSize ≤ 50`. Items: `{ id, quoteNumber, status, sentAt, validUntil, grandTotalGrossAmount, currencyCode, isExpired }`, ordered by `sent_at desc` |
| `GET /api/sales/portal/quotes/[id]` | `portal.quotes.view` | Same body as the public route (`serializePublicQuote`, extracted to `sales/lib/publicQuoteSerializer.ts`) plus `{ id, canAccept }`. `canAccept` = `status === 'sent'`, not expired, and the user has `portal.quotes.accept` |
| `POST /api/sales/portal/quotes/[id]/accept` | `portal.quotes.accept` | Rate limit `SALES_QUOTES_PORTAL_ACCEPT`. Calls `acceptSentQuote()`, extracted from `api/quotes/accept/route.ts` into `sales/lib/quoteAcceptance.ts` with identical behaviour. Response `{ orderId, orderNumber }`. Errors are identical to the public accept |
| `POST /api/sales/portal/quotes/[id]/views` | `portal.quotes.view` | Start with the same body (minus `token`) and response as the public start. Sets `channel: 'portal'`, `customer_user_id = auth.sub`, and `viewer_label` = the portal user's display name. Classification: `bot` checks apply; `own` does not |

Pulses and discards use the Phase 1 routes with the per-visit secret.

**New portal feature `portal.quotes.accept`:**
- Declared in `sales/setup.ts` `defaultCustomerRoleFeatures: { buyer: ['portal.quotes.accept'] }`. `portal_admin` already holds `portal.*`.
- Its label is added to the `PORTAL_FEATURES` list in `customer_accounts/backend/customer_accounts/roles/[id]/page.tsx` (precedent: `portal.tasks.*`).
- Existing tenants run `yarn mercato customer_accounts sync-customer-role-acls`.

### Phase 4

#### `POST /api/sales/quotes/send` (changed, additive)
- After commit, `resolveQuotePortalLink({ container, quote, recipientEmail })` returns `{ url }` or `null` (Q6). `null` means the existing `${APP_URL}/quote/{token}` link.
- The portal URL is `urlForCustomerOrg(quote.organizationId, '/quotes/{quoteId}', { container })`.
- The success response becomes `{ ok: true, linkTarget: 'portal' | 'public' }` (additive). Error responses are unchanged. CC copies are unchanged: they carry no link.
- **Portal email copy:**
  - CTA "Open in customer portal".
  - The line "Sign in as {recipientEmail} to view and accept this quote."
  - `QuoteSentEmailCopy` gains an optional `signInHint?: string`.

#### Portal `returnTo` (changed, `portal` + app catch-all)
- **Redirect.** For pages with `requireCustomerAuth`, the catch-all's unauthenticated redirect becomes `/{orgSlug}/portal/login?returnTo=<encoded portal-relative path>`. The path is what follows `/{orgSlug}/portal`, e.g. `/quotes/{id}`.
- **Validation.** Password login navigates to `/{orgSlug}/portal{returnTo}` only when `returnTo`:
  - matches `^/[A-Za-z0-9._~/-]{1,512}$`;
  - contains no `//`, `\`, `..` segment or scheme;
  - does not start with `/login`.
  Otherwise it navigates to the dashboard, as today.
- **Mirroring.** The change is mirrored into `packages/create-app/template/src/app/(frontend)/[...slug]/page.tsx` (`yarn template:sync:fix`).
- **Magic link.** The magic-link flow is unchanged (Q5).

## Internationalization (i18n)

New keys, for all locales `sales` ships. `en` is authoritative; the other locales are translated in the same PR.
- **`sales.quotes.views.*`:**
  - tab label;
  - KPI titles (`visits`, `totalActive`, `firstViewed`, `lastViewed`, `scrollDepth`, `printed`), `viewingNow`;
  - column headers;
  - channel labels: `channel.publicLink` "Link", `channel.portal` "Customer portal";
  - `anonymousViewer` "Someone with the link";
  - empty states: `notSent`, `noViews`, `trackingOff`;
  - `accuracyHint`.
- **`sales.quotes.public.tracking.*`:** notice text with `{organization}`, privacy-policy link label, `allow`, `deny`, `optOut`, `optedOut`, `notRemembered`.
- **Document:** `sales.quotes.public.saveAsPdf`, `sales.quotes.public.preparedBy`.
- **`sales.settings.quoteViewTracking.*`:** section title, mode labels and help text, retention label/help, controller-responsibility hint, disable hint.
- **Email:** `sales.quotes.email.ctaPortal`, `sales.quotes.email.signInHint`, `sales.quotes.send.sentViaPortal`.
- **`sales.portal.quotes.*`:** nav label, titles, list columns, empty state, accept button and confirmation.
- **Portal feature label:** `customer_accounts.admin.portalFeatures.quotes.accept(.description)`.
- **`directory.branding.documentLogo.*`:** section title, help ("Shown on quotes your customers open. Publicly readable."), errors.
- **Phase 5:** `sales.quotes.views.attention.*`.

Durations and dates are formatted with the shared `@open-mercato/shared/lib/time` helpers.

## UI/UX

### Sales configuration (Phase 1)
- A "Quote view tracking" section on `/backend/config/sales`, next to `OrderEditingSettings`, built with `CrudForm`.
  - `initialValues.updatedAt` drives the optimistic-lock header. Conflicts go through `surfaceRecordConflict`.
- **Fields:**
  - A radio group "Off / Notice with opt-out / Ask for consent first", with help text per option.
  - A number field "Keep view data for (days)".
- An `<Alert variant="info">` explains controller responsibility and that switching off keeps existing data until retention removes it.
- The page already requires `sales.settings.manage`.

### Backoffice "Customer views" tab (Phase 1)
- **Registration.** Widget `sales.injection.quote-views` (`widget.ts` + `widget.client.tsx`), registered in `sales/widgets/injection-table.ts` on:
  - `sales.document.detail.quote:tabs`
  - `sales.document.detail.order:tabs`
  with `kind: 'tab'`, `groupLabel: 'sales.quotes.views.tabLabel'`, priority 40. Gated by `sales.quote_views.view`.
- **KPIs.** A `KpiCard` row: visits, total active time (secondary line: total tab time), first viewed, last viewed, deepest scroll, printed. A `<StatusBadge>` "Viewing now" uses the success status variant.
- **Visits table.** `<DataTable entityId="sales.quote_view" extensionTableId="sales.quote_views">` with columns Started, Active time, Tab time, Scroll, Printed, Channel, Viewer. Page size 20.
- **States.**
  - `<LoadingMessage>` while loading, `<ErrorMessage>` on errors.
  - `<TabEmptyState>` for "not sent yet" and "no views yet".
  - `<Alert variant="info">` "View tracking is off", with a link to the configuration page for users who have `sales.settings.manage`.
- **Accuracy hint.** An `Info` icon button (lucide, with `aria-label`) shows the accuracy hint.
- **Refresh.**
  - The tab refetches when it is opened and on window focus.
  - While the page is visible and `viewingNow` is true, it polls every 20 s.
  - It stops polling once `viewingNow` turns false.
  - No browser event broadcast is used (§ Commands & Events).

### Public quote page (Phases 1–2)
- **Phase 1 notice.** When `viewTracking.mode` is not `off`, an `<Alert variant="info">` notice appears above the document.
  - In `consent` mode it has the buttons **Allow** and **Don't allow**.
  - In `notice` mode it has **Don't record this visit**.
  - After a choice, it switches to a confirmation that says the choice applies to this visit only.
- **Phase 2 document.** `QuoteDocumentView` renders a header, the items and the totals. The header contains:
  - the logo: `<img>` with `alt` = organization name and `referrerPolicy="no-referrer"`, `object-contain` when `logoPreserveAspectRatio`, height from the DS spacing scale. On load error the image is hidden and the name stays;
  - the organization name, the quote number and the validity.
- **Phase 2 actions.** An action row with "Save as PDF" (`Printer` icon, `window.print()`) and Accept.
- **Print rules.** Tailwind `print:` variants hide the actions, the notice and the app chrome (`print:hidden`). The document prints full width.
- **Boy Scout.** Touched lines move to DS primitives and tokens.

### Directory branding page (Phase 2)
- A new "Document logo" section on `/backend/directory/branding`.
- Upload with the same validation messages, a preview, a remove action, and help text that the file is publicly readable.
- The sidebar logo section is unchanged.

### Portal (Phase 3)
- **List page** `/{orgSlug}/portal/quotes`. A `DataTable` with number, sent, valid until, total and a status badge. `page.meta.ts`:
  - `requireCustomerAuth: true`
  - `requireCustomerFeatures: ['portal.quotes.view']`
  - `nav: { group: 'main', order: 30, labelKey: 'sales.portal.quotes.nav' }`
- **Detail page** `/{orgSlug}/portal/quotes/{id}`. `QuoteDocumentView` plus the notice, Save as PDF and Accept.
  - Accept opens a confirmation dialog: `Cmd/Ctrl+Enter` confirms, `Escape` cancels.
  - `page.meta.ts` has the same guards and no `nav`.

### Attention (Phase 5)
- A horizontal `BarChart` (from `@open-mercato/ui/backend/charts`, `chart-*` colours) of seconds per section, aggregated over human visits. Line labels come from the quote's current lines; deleted lines show as "Removed line".
- A per-visit drawer shows the same chart for one visit.
- Section verdicts: "read" ≥ 3 s, "skimmed" > 0, "not reached" = 0.

## Configuration

- Rate-limit overrides, through `readEndpointRateLimitConfig`:
  - `SALES_QUOTE_VIEW_START_*`
  - `SALES_QUOTE_VIEW_PULSE_*`
  - `SALES_QUOTES_PORTAL_ACCEPT_*`
- `SALES_QUOTE_VIEW_RETENTION_INTERVAL_SECONDS`, default `86400`.
- No new required env vars. Phase 4 relies on the existing `PLATFORM_PORTAL_BASE_URL`.
- The optional variables are documented in `apps/mercato/.env.example` and in the create-app template (template sync).

## Frontend Architecture Contract

### Server/Client boundary map

| Route / surface | Server root | Client islands | Data owner | Notes |
|---|---|---|---|---|
| `/quote/[token]` | Existing `page.tsx` is `"use client"` (root unchanged) | `QuoteDocumentView`, `QuoteViewTrackingNotice`, `useQuoteViewTracker` | `GET /api/sales/quotes/public/[token]` | Converting the root to a server component is out of scope. No new heavy deps |
| `/{orgSlug}/portal/quotes` | Client page (portal convention) | `DataTable` | `GET /api/sales/portal/quotes` | |
| `/{orgSlug}/portal/quotes/[id]` | Client page | `QuoteDocumentView`, notice, tracker, `AcceptQuoteDialog` | `GET /api/sales/portal/quotes/[id]` | |
| Quote/order detail tab | Injected widget | `widget.client.tsx` | `GET /api/sales/quote-views` | Loaded only when the tab is active |
| `/backend/config/sales` | Existing page | `QuoteViewTrackingSettings` | Settings route | |
| `/backend/directory/branding` | Existing page | `DocumentLogoSection` | Directory routes | |

### `"use client"` ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
|---|---|---|---|---|---|
| `sales/components/quote-view-tracking/useQuoteViewTracker.ts` | `visibilitychange`/activity listeners, 1 s interval, `beforeprint`, `keepalive` requests | Public and portal pages | No | Listeners and intervals are removed on unmount; no SSR output | Server-only tracking cannot observe visibility |
| `sales/components/quote-view-tracking/QuoteViewTrackingNotice.tsx` | Consent/opt-out buttons | Public and portal pages | No | — | — |
| `sales/components/quote-document/QuoteDocumentView.tsx` | `window.print()` handler, image `onError` fallback | Public and portal pages | No | Pure render from props | A server component would still need client children for both handlers |
| `sales/widgets/injection/quote-views/widget.client.tsx` | DataTable, polling, `KpiCard` | Injection runtime | DataTable/charts, already loaded in the backend | The polling timer is cleared on unmount | — |
| `sales/components/QuoteViewTrackingSettings.tsx` | `CrudForm` | Config page | No | — | — |
| `directory/components/DocumentLogoSection.tsx` | File input, preview | Branding page | No | Object URL is revoked | — |
| `sales/frontend/[orgSlug]/portal/quotes/page.tsx`, `…/[id]/page.tsx` | Portal client pages | Portal catch-all | No | — | Same convention as other portal pages |

### Budgets

| Budget | Target | Spec value |
|---|---|---|
| New generated backend page-root `"use client"` | 0 | 0 |
| Touched client files over 300 LOC | 0 | 0. The public page shrinks once its markup moves into `QuoteDocumentView` |
| Heavy browser libraries at page/provider root | 0 | 0 |
| Hydration smoke test | Per changed interactive route | Public quote, portal list, portal detail, detail tab, settings section, branding section |
| Performance evidence | Static check + one runtime signal | `yarn check:client-boundaries`; the TC-SALES-QV-005 network log shows ≤ 1 pulse per 10 s |

### Provider / bootstrap scope
No provider or global bootstrap changes. The tracker hook is route-local.

## Migration & Compatibility

Contract surfaces from `BACKWARD_COMPATIBILITY.md`:

| # | Surface | Change | Class |
|---|---|---|---|
| 1 | Auto-discovery files | New widget, worker, subscriber, portal pages and API routes, all in existing conventions | Additive |
| 2/3 | Types / signatures | `QuoteSentEmailCopy.signInHint?` is optional. `QuoteSentEmailProps` is unchanged | Additive |
| 4 | Import paths | None changed. New libs only | None |
| 5 | Event IDs | `sales.quote.viewed` | Additive |
| 6 | Spot IDs | Uses the existing `sales.document.detail.{quote,order}:tabs`. None added | None |
| 7 | API routes | New routes. `GET /api/sales/quotes/public/[token]` adds `viewTracking` and `seller`. `POST /api/sales/quotes/send` adds `linkTarget` | Additive |
| 8 | DB schema | New tables `sales_quote_views`, `sales_quote_view_sections` (Phase 5) and `directory_organization_logo_assets`. New columns on `sales_settings` and `organizations`, all with defaults or nullable | Additive |
| 9 | DI names | None new. The retention provider uses the documented key | None |
| 10 | ACL features | `sales.quote_views.view` (`dependsOn: ['sales.quotes.view']`), `portal.quotes.accept` | Additive |
| 13 | CLI | None. The worker runs through the generic worker command | None |
| 14 | Generated files | Regenerated by `yarn generate` (events, widgets, workers, routes, pages). No hand edits | Additive |

- **Migrations:** one `sales` migration (and Phase 5 a second) plus the updated `sales` `.snapshot-open-mercato.json`; one `directory` migration (Phase 2) plus its snapshot. All `down()`s are reversible.
- **Defaults** keep behaviour identical for every existing tenant: tracking is `off`, existing links are unchanged, and portal routing happens only when every Q6 condition holds.
- **`UPGRADE_NOTES.md`** documents:
  - the Phase 4 delivery change: linked portal users receive a portal link;
  - the ACL sync commands;
  - the new document-logo setting.
- **ACL grants:** `sales.quote_views.view` is added to `setup.ts` `defaultRoleFeatures` for `admin` and `employee`. Existing tenants run `yarn mercato auth sync-role-acls`.

## Implementation Plan

### Phase 1: view tracking on the public link (PR 1)
1. Add the `SalesQuoteView` entity and the `SalesSettings` columns. Run `yarn db:generate`, keep only the sales migration, and update the snapshot.
2. Add the `encryption.ts` entry and the validators (start, pulse, discard, list query, settings).
3. Add the libs:
   - `sales/lib/quoteViewClassifier.ts`;
   - `sales/lib/quoteViewTracking.ts` (gate, constants, insert/merge/discard/aggregate statements, purge-slot claim).
4. Add the routes: `POST /api/sales/quote-views`, `…/[viewId]/pulse`, `…/[viewId]/discard`, `GET /api/sales/quote-views`, and settings GET/PUT.
5. Add the command `sales.settings.quote_view_tracking.save`, with undo and its tests.
6. Add `viewTracking` to `GET public/[token]`.
7. Set and clear `order_id` in the convert command.
8. Add the event `sales.quote.viewed` and the ACL feature `sales.quote_views.view` with its `setup.ts` grants.
9. Add the worker `workers/quote-view-retention.ts` (queue `sales-quote-view-retention`, concurrency 1), the system schedule in `setup.ts` (soft-optional, fixed UUID), and the DB-usage retention provider in `di.ts`.
10. Add the client pieces: `useQuoteViewTracker`, `QuoteViewTrackingNotice` on the public page, the settings section and the tab widget.
11. Add the i18n keys and run `yarn generate`. Add the tests below and the user-guide page `apps/docs/docs/user-guide/sales/quote-view-tracking.mdx`.

### Phase 2: printable quote with logo (PR 2)
1. Extract `serializePublicQuote` and `QuoteDocumentView`. The public page uses them.
2. Add `seller` to the public response.
3. Add the print stylesheet, the "Save as PDF" action and the `beforeprint` → `printed` pulse.
4. In `directory`: the `OrganizationLogoAsset` entity, the `document_logo_asset_id` column, the command, the upload/delete/public-read routes, and the branding page section.
5. Tests and docs.

### Phase 3: portal quote pages (PR 3)
1. Extract `acceptSentQuote` into `sales/lib/quoteAcceptance.ts`. The public accept route delegates to it with identical behaviour; the existing TC-SALES-039 must stay green.
2. Add the portal API routes: list, detail, accept, views start.
3. Add the portal pages and their `page.meta.ts` guards.
4. Add the `portal.quotes.accept` grant and label, and the subscriber on `customer_accounts.user.deleted`.
5. Tests and docs.

### Phase 4: email routing to the portal + login deep link (PR 4)
1. Add `sales/lib/quotePortalLink.ts#resolveQuotePortalLink` with the Q6 rules. The send route uses it and returns `linkTarget`, and the send dialog's flash message reflects it.
2. Add the `QuoteSentEmail` portal CTA and `signInHint`.
3. Add `returnTo` to the `(frontend)` catch-all and the portal password login, and run the template sync.
4. `UPGRADE_NOTES.md`, tests, docs.

### Phase 5 (optional): attention by section (PR 5)
1. Add the `SalesQuoteViewSection` entity and migration.
2. Add section anchors to `QuoteDocumentView` (`data-quote-section`) and crediting to the tracker: each active second goes to the section crossing the vertical middle of the viewport.
3. Accept `sections` in the pulse: a GREATEST upsert, validated anchors, Σ ≤ active.
4. Add attention aggregates to the list route (`?include=attention`) and the chart in the tab.

**Phase dependencies.** Phases 1 and 2 are independent. Phase 3 depends on 1 (the tracker) and 2 (`QuoteDocumentView`). Phase 4 depends on 3. Phase 5 depends on 1 and 2.

**Why five phases instead of the brief's three.** The brief's "portal variant" bundled two risks that need different reviewers:
- portal pages inside `sales` (Phase 3). They are self-contained and immediately useful, because `buyer` already holds `portal.quotes.view`;
- a change to email delivery, the shared portal login flow and the app template (Phase 4).
Section attention (Phase 5) is a differentiator, not a requirement, so it can be deferred without blocking the client's needs.

### File Manifest (main files)

| File | Action | Phase |
|---|---|---|
| `sales/data/entities.ts`, `sales/data/validators.ts`, `sales/encryption.ts`, `sales/migrations/*` | Modify / Create | 1, 5 |
| `sales/lib/{quoteViewClassifier,quoteViewTracking}.ts` | Create | 1 |
| `sales/api/quote-views/route.ts` (POST start, GET list), `sales/api/quote-views/[viewId]/pulse/route.ts`, `…/[viewId]/discard/route.ts` | Create | 1 |
| `sales/api/settings/quote-view-tracking/route.ts` | Create | 1 |
| `sales/commands/settings.ts`, `sales/commands/documents.ts` (convert) | Modify | 1 |
| `sales/events.ts`, `sales/acl.ts`, `sales/setup.ts`, `sales/di.ts` | Modify | 1 (and 3 for setup) |
| `sales/workers/quote-view-retention.ts` | Create | 1 |
| `sales/components/quote-view-tracking/*`, `sales/components/QuoteViewTrackingSettings.tsx`, `sales/backend/config/sales/page.tsx` | Create / Modify | 1 |
| `sales/widgets/injection/quote-views/*`, `sales/widgets/injection-table.ts` | Create / Modify | 1 |
| `sales/frontend/quote/[token]/page.tsx`, `sales/api/quotes/public/[token]/route.ts` | Modify | 1, 2 |
| `sales/lib/publicQuoteSerializer.ts`, `sales/components/quote-document/QuoteDocumentView.tsx` | Create | 2 |
| `directory/data/entities.ts`, `directory/migrations/*`, `directory/commands/*`, `directory/api/organization-branding/document-logo/route.ts`, `directory/api/organization-logos/[assetId]/route.ts`, `directory/components/DocumentLogoSection.tsx`, `directory/backend/directory/branding/page.tsx` | Create / Modify | 2 |
| `sales/lib/quoteAcceptance.ts`, `sales/api/quotes/accept/route.ts` | Create / Modify | 3 |
| `sales/api/portal/quotes/**`, `sales/frontend/[orgSlug]/portal/quotes/**` | Create | 3 |
| `sales/subscribers/deleteQuoteViewsOnCustomerUserDeleted.ts`, `customer_accounts/backend/customer_accounts/roles/[id]/page.tsx` | Create / Modify | 3 |
| `sales/lib/quotePortalLink.ts`, `sales/api/quotes/send/route.ts`, `sales/emails/QuoteSentEmail.tsx` | Create / Modify | 4 |
| `apps/mercato/src/app/(frontend)/[...slug]/page.tsx`, its create-app template copy, `portal/frontend/[orgSlug]/portal/login/page.tsx` | Modify | 4 |

### Testing Strategy

**Unit tests (Jest):**
- **Merge statement builder and constants:** age bound, caps, monotonicity, idempotent replay, an expired visit, mode `off`.
- **Classifier:** UA markers, empty UA, `Sec-Purpose: prefetch`, `webdriver`, a same-tenant staff session (own), a foreign-tenant staff session (404 path).
- **`useQuoteViewTracker`**, with fake timers and mocked visibility and activity:
  - 1 s tick semantics and the 30 s idle cutoff;
  - lazy start at 3 s and the consent gate;
  - pulses every 10 s and the final `keepalive` pulse;
  - stop on `204`, restart on `{ accepted:false }`;
  - `discard` stops the tracker;
  - `beforeprint` sends `printed`.
- **Column whitelist** of `sales_quote_views` (D5).
- **Settings command:** execute, undo (including `createdRow`), the undo conflict when values changed, redo.
- **`resolveQuotePortalLink`:** each Q6 condition false gives `null`; unregistered services give `null`; `urlForCustomerOrg` throwing gives `null`.
- **`returnTo` validator:** open-redirect payloads are rejected (`//evil`, `/\evil`, `https:`, `/../`, percent-encoded variants).

**Integration tests (Playwright, in `sales/__integration__/` or `directory/__integration__/`):**
- Fixtures are self-contained, through `salesFixtures`, `customerAccountsFixtures` and `dbFixtures`.
- Tracked quotes are prepared by writing `hashAuthToken(token)`, `status = 'sent'` **and `sent_at`** to the fixture quote.
- Cleanup happens in `finally`.

| ID | Phase | Covers |
|---|---|---|
| TC-SALES-QV-001 | 1 | Off by default: `GET public/[token]` reports `mode=off`; start answers 204; the list reports `trackingMode=off` with no items |
| TC-SALES-QV-002 | 1 | Settings API: GET/PUT, enum and 30–1095 validation, 403 without `sales.settings.manage`, 409 on a stale `updatedAt`, undo restores the previous values |
| TC-SALES-QV-003 | 1 | `notice` mode: start answers 201 with a secret; cumulative pulses merge; a replayed or reordered pulse does not add time; an oversized value is bounded by age; summary values; `discard` removes the row; switching off mid-visit gives `{ accepted:false }`; an unsent quote answers 204 |
| TC-SALES-QV-004 | 1 | Security: wrong token 404; another visit's id with this secret, or a wrong secret, gives `{ accepted:false }`; foreign-tenant superadmin 404; same-tenant staff session gives 204 and `mode=off`; a bot UA or `Sec-Purpose: prefetch` gives 204; a cross-site POST gives 403; 413 on an oversized body; the list answers 403 without `sales.quote_views.view` and 404 for another organization's document |
| TC-SALES-QV-005 | 1 | UI, `consent` mode: an anonymous context opens `/quote/{token}`; nothing is sent before Allow; after Allow a visit appears; the seller sees it in the Customer views tab (KPIs and row); polling updates `viewingNow`; ≤ 1 pulse per 10 s is observed |
| TC-SALES-QV-006 | 1 | UI, `notice` mode: "Don't record this visit" removes the visit; the settings section persists the mode and retention |
| TC-SALES-QV-007 | 1 | Retention: old and orphaned rows (DB fixture), purged via `drainIntegrationQueue('sales-quote-view-retention')`; only expired and orphaned rows of the target org are removed, with exact batch counts; the opportunistic enqueue fires at most once per 24 h |
| TC-SALES-QV-008 | 1 | Conversion: accept a tracked quote; the order's Customer views tab shows the visit; undoing the conversion clears `order_id` |
| TC-SALES-QV-009 | 2 | `seller` in the public response; logo and name render; print emulation (`page.emulateMedia({ media: 'print' })`) hides the actions and the notice; a broken logo falls back to the name; triggering print records `printed_at` |
| TC-DIR-LOGO-001 | 2 | Document-logo API: PNG accepted, then readable anonymously **and** by a signed-in staff user; SVG and oversize rejected; 403 without `directory.organizations.manage`; a replaced asset answers 404; undo restores the previous logo; the branding page section uploads and removes; the sidebar logo is unchanged |
| TC-SALES-QV-010 | 3 | Portal API: list and detail scoped to `customerEntityId`/`personEntityId`; another customer's quote 404; unsent quote hidden; 401 without a session; 403 without `portal.quotes.view`; accept requires `portal.quotes.accept`; portal start records `channel=portal` with `viewer_label`; another portal user cannot pulse or discard that visit without its secret |
| TC-SALES-QV-011 | 3 | Portal UI: nav entry, list → detail, Save as PDF present, accept dialog keyboard (`Cmd/Ctrl+Enter`, `Escape`), the portal visit appears in the backoffice tab with the viewer label; deleting the portal user removes it |
| TC-SALES-QV-012 | 4 | Send to a linked portal user gives `linkTarget: 'portal'`, and the captured email contains the portal URL and no `/quote/` URL. Each of these gives `public`: an unlinked recipient, a missing feature, `portal_enabled` off, or `PLATFORM_PORTAL_BASE_URL` unset. CC behaviour unchanged |
| TC-SALES-QV-013 | 4 | Deep link: an anonymous visit to `/{orgSlug}/portal/quotes/{id}` redirects to login with `returnTo`; password login lands on the quote; a malicious `returnTo` lands on the dashboard |
| TC-SALES-QV-014 | 5 | Section pulses: unknown anchors dropped, Σ ≤ active, chart renders per-line seconds |
| TC-SALES-039, TC-SALES-8460 | 3, 4 | Existing suites stay green (public accept refactor, CC copies) |

## Risks & Impact Review

### Data Integrity Failures
- Pulses are single atomic, idempotent statements. A crash loses at most the last 10 s. Start is one insert. The cap is soft.
- Two tabs write different rows. Duplicate or reordered delivery is harmless (D2).
- Conversion sets `order_id` inside the convert transaction; a rollback leaves visits untouched.
- Document-logo assets are write-once, and the pointer changes through an undoable command.

### Cascading Failures & Side Effects
- Tracking failures never affect viewing or acceptance. The hook swallows errors (logged at `debug`), and the page renders independently.
- `sales.quote.viewed` subscribers run asynchronously.
- Portal routing failures degrade to the public link (D10).
- A failure in the opportunistic purge enqueue is logged and does not fail the start or list call.

### Tenant & Data Isolation Risks
- Public start resolves the tenant only from the token's quote. Pulse and discard are bound to the visit row's own tenant/org and to the visit secret. Foreign-tenant staff sessions are rejected exactly as on the existing public route.
- The backoffice list requires a concrete selected organization and checks the document in scope before reading rows.
- Portal routes scope by `auth.tenantId`, `auth.orgId` and the user's linked entity ids. No request parameter can widen the scope.
- The retention worker deletes with explicit tenant/org predicates in every batch.
- The public logo route serves only assets that are currently referenced.

### Migration & Deployment Risks
- Migrations are additive, new columns have defaults, and there is no backfill. Safe to roll back.

### Operational Risks
- **Write volume:** one write per 10 s per active viewer. 1 000 simultaneous viewers ≈ 100 small updates/s. Per-IP rate limits cap abuse.
- **Storage:** about 200 bytes per visit, a soft cap of 500 visits per quote, bounded by retention. Phase 5 adds at most 300 small rows per visit.
- **Monitoring:** logger events `sales.quote_view.start_failed`, `…pulse_failed`, `…cap_reached` and `…retention_purged` (counts only). Unexpected failures also go to `reportError`.

### Risk Register

#### Inflated or fabricated viewing time
- **Scenario:** a scripted client inflates time, or link scanners create visits.
- **Severity:** Medium
- **Affected area:** backoffice views data and seller decisions.
- **Mitigation:**
  - max-merge bounded by the visit's age plus 15 s, a 4 h cap, and the soft visit cap;
  - lazy start at 3 s of active time, and bot/own classification;
  - rate limits, and the accuracy hint in the UI.
- **Residual risk:** a determined client holding the token can fake plausible visits. Acceptable, because the data is advisory.

#### Privacy non-compliance by a tenant
- **Scenario:** a tenant enables `notice` mode without a legal basis.
- **Severity:** Medium
- **Affected area:** the tenant's legal exposure and the platform's reputation.
- **Mitigation:**
  - off by default, with a consent mode available and recommended in the settings help;
  - a mandatory notice, opt-out or decline, and minimised data;
  - retention with a scheduler-independent trigger;
  - the user-guide section.
- **Residual risk:** the legal basis remains the tenant's responsibility (documented).

#### Bearer token exposure
- **Scenario:** the quote token leaks through logs or referrers.
- **Severity:** Medium
- **Affected area:** quote confidentiality.
- **Mitigation:**
  - New endpoints never carry the token in the URL: start sends it in the body, and pulses use a per-visit secret (D11).
  - Browsers default to `strict-origin-when-cross-origin`, so the `/quote/{token}` path is not sent cross-origin.
  - The logo `<img>` and the privacy-policy link set `referrerPolicy="no-referrer"`.
  - Phase 4 removes the token from portal-routed emails.
- **Residual risk:** the same as today's public link.

#### Open redirect through `returnTo`
- **Scenario:** a crafted login link redirects to an external site.
- **Severity:** High if unmitigated.
- **Affected area:** portal login.
- **Mitigation:** only a portal-relative suffix is accepted, with a strict character whitelist and no `//`, `\`, `..` or scheme. It is always prefixed with `/{orgSlug}/portal`. Covered by unit and integration tests.
- **Residual risk:** low.

#### Portal routing mismatch
- **Scenario:** the recipient email matches a portal user who is not entitled to the quote.
- **Severity:** Medium
- **Affected area:** email delivery.
- **Mitigation:** the portal link is used only when every Q6 condition holds. Portal routes re-check scope on every request, so a wrong link cannot disclose data; the worst case is a 404.
- **Residual risk:** low.

#### Public document logo
- **Scenario:** a tenant considers its document logo confidential.
- **Severity:** Low
- **Affected area:** directory branding.
- **Mitigation:** the help text states that the file is public. The sidebar logo stays private.
- **Residual risk:** accepted.

## Final Compliance Report — 2026-12-02

### AGENTS.md Files Reviewed
- `AGENTS.md` (root), `BACKWARD_COMPATIBILITY.md`
- `packages/core/AGENTS.md` (API Routes, Module Setup, Cross-Module Coupling, Events, Encryption, Widgets, Portal Pages)
- `packages/core/src/modules/sales/AGENTS.md`, `packages/core/src/modules/customer_accounts/AGENTS.md`
- `packages/ui/AGENTS.md` (Portal Extension, CrudForm, DataTable), `.ai/ui-backend-components.md`
- `packages/events/AGENTS.md` (clientBroadcast audience)
- `.ai/qa/AGENTS.md`, `.ai/lessons/materialize-locking-prune-batches.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root | No direct ORM relationships between modules | Compliant | FK ids only |
| root | Filter by `organization_id`; no cross-tenant exposure | Compliant | Every route and the worker |
| root | zod validation in `data/validators.ts` | Compliant | |
| root | `findWithDecryption` for reads | Compliant | Raw SQL only for merge/aggregate, never selecting encrypted columns |
| root | No hard-coded user-facing strings | Compliant | |
| root | Optimistic locking on new user-editable entities/forms | Compliant | Settings form; visits and logo assets are not user-editable records |
| root | DS tokens and shared primitives | Compliant | `KpiCard`, `BarChart`, `DataTable`, `Alert`, `StatusBadge`, `TabEmptyState` |
| root | `pageSize ≤ 100` | Compliant | |
| root | Mirror `(frontend)` changes to the create-app template | Compliant | Phase 4 |
| core | `openApi` + per-method `metadata` | Compliant | |
| core | Custom write routes use mutation guards | Compliant, with a justified exception | Settings and logo routes run guards; anonymous telemetry routes are excluded (D7) |
| core | Mutations as undoable commands | Compliant, with a justified exception | Settings and logo pointer are commands; telemetry is not (D6) |
| core | Events via `createModuleEvents` | Compliant | |
| core | Optional peers via `tryResolve` with graceful degradation | Compliant | D10 |
| core | New features added to `setup.ts` roles | Compliant | |
| core | Encryption maps for PII | Compliant | `viewer_label` |
| events | `clientBroadcast` only for audience-safe events | Compliant | Not broadcast |
| sales | Document flow and workflow states unchanged | Compliant | Acceptance logic is extracted unchanged |
| customer_accounts | Portal RBAC and grants | Compliant | |
| ui | Portal pages have guarded `page.meta.ts`; detail pages omit `nav` | Compliant | |
| qa | Integration coverage for every new API/UI path, self-contained fixtures | Compliant | |

### Internal Consistency Check

| Check | Status |
|---|---|
| Data models match API contracts | Pass |
| API contracts match UI/UX section | Pass |
| Risks cover all write operations | Pass |
| Commands defined for all mutations | Pass (D6 exception) |
| Cache strategy covers all read APIs | Pass (no cache by design, D8) |

### Non-Compliant Items
None.

### Verdict
**Fully compliant** for design review. Open Questions Q1–Q8 carry defaults and must be confirmed before implementation.

## Changelog

### 2026-12-02
- Initial specification.
- Review round 1 (0 Critical / 1 High / 12 Medium / 9 Low). Fixes:
  - **Document logo:** moved to a directory-owned asset, because the reviewer's public-partition suggestion fails for staff or for anonymous viewers.
  - **Tracking routes:** per-visit secret, `isCrossSiteBrowserRequest` (works on custom domains), no `clientBroadcast`, tab polling.
  - **Settings:** read-only claim dropped; full undo contract for the settings command.
  - **Portal:** guarded portal `page.meta.ts`; `returnTo` limited to password login.
  - **Privacy:** `consent` mode and reworded ePrivacy text; retention no longer depends on the scheduler.
  - **Q1** sharpened; test gaps closed; Lows fixed.
- Incorporated prior-art ideas: cumulative max-merge pulses, 1 s tick with a 30 s idle cutoff, human/bot/own classification, print events, column-whitelist test, optional per-section attention (Phase 5), and the viewer-identity decision (Q8).
