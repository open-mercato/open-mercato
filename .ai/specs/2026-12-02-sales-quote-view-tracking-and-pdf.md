# Sales Quote View Tracking, Printable PDF and Portal Quote Links

- **Scope:** OSS. The owner is `packages/core/src/modules/sales`. There are narrow, additive changes in `directory` (Phase 2: one read helper; the document-logo asset is a deferred follow-up, Q3), `customers` (one read-only reader method, Phase 3), `customer_accounts` (one label), `shared` (`formatDurationSeconds` in `lib/time.ts`), the shared integration helpers (`createHumanLikeContext`), and in `portal` plus the app/template `(frontend)` catch-all (Phase 4).
- **Status:** In progress. PR 1 (Phases 1 + 2) and PR 2 (Phases 3 + 4) implemented; Phase 5 and the Q3 follow-up pending.
- **Risk / Priority (proposed):** `risk-medium` (new anonymous write endpoints, privacy-sensitive data) · `priority-medium`
- **Related specs:** [`2026-11-03-sales-quote-cc-recipients.md`](2026-11-03-sales-quote-cc-recipients.md), [`2026-11-04-sales-quote-send-refresh.md`](2026-11-04-sales-quote-send-refresh.md), [`2026-11-04-issue-8140-default-quote-validity.md`](2026-11-04-issue-8140-default-quote-validity.md), [`2026-06-08-organization-sidebar-logo.md`](2026-06-08-organization-sidebar-logo.md), [`2026-08-10-document-generators.md`](2026-08-10-document-generators.md), [`enterprise/2026-11-13-per-tenant-branding.md`](enterprise/2026-11-13-per-tenant-branding.md), [`2026-04-21-portal-page-nav-metadata.md`](2026-04-21-portal-page-nav-metadata.md), [`2026-08-14-storefront-customer-account.md`](2026-08-14-storefront-customer-account.md) (spec 9: plans portal quote routes, see Q9), [`2026-09-22-assisted-selling.md`](2026-09-22-assisted-selling.md) (relies on spec 9's portal quote acceptance)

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
  - Shows the organization's logo when it is set as a public `https:` URL (Q3: the uploaded *document logo* asset is a deferred follow-up) and has a print stylesheet.
  - "Save as PDF" uses the browser's print-to-PDF.
  - Print events are recorded.
  - `directory` gains a read helper `resolveDocumentLogoUrl` (the uploaded logo asset is the Q3 follow-up).
- **Phase 3: portal pages.** Quote list, detail and accept pages for portal users, showing quotes addressed to them, tracked with channel `portal` and the viewer's identity.
- **Phase 4: portal routing at send time.**
  - When an organization opts in, the send route links to the portal for recipients who have a portal account the quote is addressed to.
  - Portal password login honours a validated `returnTo`.
- **Phase 5 (optional, deferrable): attention by section.** Per-line-item dwell time and an attention chart.

**Concerns:**
- Recording an external person's viewing behaviour is personal data and may fall under ePrivacy Art. 5(3). The feature mitigates this as follows:
  - It is off by default and set per organization.
  - It is disclosed to the visitor, with an objection that is stored server-side and stops recording for that quote.
  - It offers a consent-first mode, enforced by the server.
  - Visits can be erased per quote by staff (data-subject requests) and are erased automatically when the customer record is deleted.
  - It stores minimal data: no IP, no user agent, no cookies, no local storage.
  - Data is purged after a configurable retention window.
- Durations are estimates, with limits documented in § Duration measurement and accuracy limits.
- In the default design, "Save as PDF" is the browser's print-to-PDF, not a server-generated file (see Q2).

## Open Questions

All questions were decided on 2026-12-02 (marked **Decided**); the rest of the spec applies the decisions.

- **Q1: one spec or several?**
  - View tracking (Phases 1 and 5), the printable document (Phase 2) and the portal variant (Phases 3 and 4) can each be deployed on their own. The seams are `QuoteDocumentView` and the tracker hook.
  - Per the spec checklist, the split is a maintainer decision.
  - **Decided (2026-12-02): one spec, delivered in two PRs: PR 1 = Phases 1 + 2 (tracking on the public link, printable quote with logo), PR 2 = Phases 3 + 4 (portal pages and portal links in emails). Phase 5 is deferred** to a later PR; the client did not ask for it. Both PRs can land before one release.
  - **Author recommendation if maintainers prefer a split: three specs**:
    - A = Phases 1 + 5
    - B = Phase 2
    - C = Phases 3 + 4, depending on A and B
  - Each phase section is written so it can be lifted out verbatim.
  - The split has one cost: A and C share the tracker and the pulse routes, so C must land after A. B is independent except for its `printed` signal, which needs A's tracker; without A, B ships the print layout only. It could also converge with the enterprise per-tenant branding logo assets (`enterprise/2026-11-13-per-tenant-branding.md`) if maintainers prefer one logo store; this spec keeps the OSS asset small so that convergence stays possible.
- **Q2: PDF mechanism.**
  - A server-rendered PDF file would need one of two things:
    - the `document-generators` engine (`@react-pdf/renderer`), which is not yet implemented;
    - or `pdf-lib`, already a core dependency, plus `@pdf-lib/fontkit` and a bundled Unicode font, both new production dependencies. `pdf-lib`'s standard fonts only encode WinAnsi, so `ą`, `ł` and `ő` fail.
  - **Decided (2026-12-02): browser print-to-PDF from a print-optimized page.** It needs no new dependency, is Unicode-safe, and works the same on both surfaces.
  - If a downloadable server file is mandatory, Phase 2 instead registers a customer-facing `sales.offer` template once `document-generators` ships, and depends on that spec.
- **Q3: document logo storage.**
  - Neither attachment shape works for both audiences:
    - A scoped attachment in a public partition returns 401 to anonymous viewers (`attachments/lib/access.ts` `checkAttachmentAccess`).
    - An unscoped one returns 404 to signed-in staff, because the read routes add tenant/org filters (`attachments/api/image/[id]/[[...slug]]/route.ts`).
  - **Decided (2026-12-02): the simpler variant first.** PR 1 shows `Organization.logoUrl` only when it is an absolute `https:` URL outside `/api/attachments/…` (§ Phase 2 `logoUrl` resolution, step 2). A logo uploaded from disk on the branding page is a private attachment and is not shown on customer documents; the sales configuration section says so (§ UI/UX).
  - **Deferred follow-up:** `directory` stores a write-once, size-capped *document logo* asset in its own table and serves it from an anonymous route (§ Directory document logo). This follows the design of the enterprise per-tenant branding spec, Q4. It adds step 1 of the resolution inside the same helper, with no change to the public contract (`seller.logoUrl` stays a string) and no data migration. The sidebar logo (`logoUrl`) is unchanged.
- **Q4: privacy defaults.**
  - **Decided (2026-12-02):**
    - Tracking mode is `off` until an organization chooses `notice` or `consent`.
    - Retention is 180 days, within a range of 30–1095. Viewing data is useful during a sales cycle, which rarely exceeds a quarter plus follow-up; a shorter default is the data-minimising choice, and organizations with longer cycles can raise it.
    - The notice is always shown when tracking is on.
    - `notice` mode offers "Don't record visits of this quote". The objection is stored server-side per quote (and per portal user on the portal), so it survives reloads without any browser storage.
    - `consent` mode sends nothing until the visitor clicks "Allow". The start request carries `consent: true`, and the visit row records the mode it was recorded under (`recording_mode`).
  - The settings page recommends `consent` for organizations serving EU visitors without a documented exemption.
  - The notice is layered and neutrally worded: a compact bar plus a Details dialog, collapsing into a footer line after a decision (§ Privacy › Transparency).
- **Q5: portal deep link through login.**
  - **Decided (2026-12-02): Phase 4 adds `returnTo` to the catch-all redirect and to the portal password login only.**
  - The magic-link flow keeps landing on the dashboard in v1. Carrying `returnTo` through it changes the `customer_accounts` magic-link request contract, the job payload and the email builder; that is listed as future work.
- **Q6: who "has a portal account"?** **Decided (2026-12-02): a link goes to the portal only when all of these hold** (every miss falls back to the public link, as today):
  - The organization has switched on `portal_links_enabled` in its quote customer settings (default off, so existing tenants keep today's delivery until an admin opts in).
  - The tenant has `portal_enabled` on.
  - The portal user is active, not deleted, and belongs to the quote's organization.
  - The portal user can actually sign in with a password: `passwordHash` and `emailVerifiedAt` are set and `lockedUntil` is not in the future. Password login rejects anything else (`customer_accounts/api/login.ts`), and the routed email carries no public link (Q7), so an invited-but-unactivated or magic-link-only user gets the public link instead.
  - Their email equals the quote's primary recipient, case-insensitive, via `customerUserService.findByEmail`.
  - The quote is *addressed to them* by the portal visibility predicate (§ Portal quote visibility). The send route and the portal routes call the same function, so a routed link opens for its recipient.
  - The organization has a resolvable portal root (`resolveCustomerPortalRoot` returns a custom domain or an org slug URL). Without one, `urlForCustomerOrg` would produce a slug-less URL that 404s, so the public link is used.
  - They hold both `portal.quotes.view` and `portal.quotes.accept`, so the portal page offers everything the public page offers.
- **Q7: fallback link in portal emails.**
  - **Decided (2026-12-02): portal-routed emails carry only the portal link, with no bearer token in the mailbox.**
  - The send still rotates the stored acceptance token, as every send does today (`send/route.ts`). The effect is that public links from earlier sends stop working, which is the existing behaviour. No public link is issued for that send.
- **Q8: identity on the public link.** See § Viewer identity. **Decided (2026-12-02): the public link stays anonymous; identity exists only in the portal channel.** Per-recipient view links are future work.
- **Q9: who owns portal quote routes, and which quotes does a portal user see?**
  - Spec 9 (`2026-08-14-storefront-customer-account.md` §8, not implemented) plans `GET /api/portal/account/quotes[/:id]` and `POST …/quotes/:id/accept` in `customer_accounts`, with visibility from its `buildOrderVisibilityFilter` (tenant default `own`). `2026-09-22-assisted-selling.md` relies on that acceptance.
  - **Decided (2026-12-02): this spec delivers the portal quote pages and routes, owned by `sales` at `/api/sales/portal/quotes`.**
    - Module API routes are namespaced by module, and `sales` owns quotes and the acceptance logic. `customer_accounts` would otherwise need to import `sales`, which it does not do today.
    - The feature id is the one spec 9 already reserved: `portal.quotes.accept`.
    - Visibility is conservative: a quote is visible only when it is *addressed to the user* (§ Portal quote visibility): the user is the person customer, the company quote's contact, or the company quote was sent to their email. Colleagues of the same company do not see each other's quotes. That matches spec 9's `own` default in spirit.
    - When spec 9 ships `buildOrderVisibilityFilter`, `sales` resolves it soft-optionally (`tryResolve`) and widens visibility with it. Until then the predicate above is the whole policy.
    - Spec 9 has a changelog note that its quote rows are delivered here. Assisted selling needs only `portal.quotes.accept` and a working accept route, both of which this spec provides.
  - Alternative: wait for spec 9 and drop Phases 3–4 from this spec. The client requirement for portal links would then be blocked on a much larger spec.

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

1. **No engagement signal.** Sellers follow up blind. They cannot prioritise quotes the customer actually read, nor notice that a quote has no recorded views at all.
2. **No branded copy.** Customers routinely need to file or forward a PDF of the offer internally. Today they can only screenshot an unbranded page.
3. **Portal users are treated as strangers.** A customer who already signs in to the portal receives an anonymous link and cannot find their quotes in the portal.
4. **Privacy.** In an OSS platform, a feature that records viewing behaviour must be safe by default for every tenant, including EU tenants.

## Proposed Solution

1. **Tracking contract (Phase 1).**
   - A *visit* is one page load of a quote surface that reached at least 3 s of active time.
   - The browser ticks once per second and keeps cumulative `activeSeconds`, `tabSeconds` and `maxScrollPercent`. It reports them through a start call and then cumulative *pulses* every 10 s, plus a final pulse when the tab is hidden.
   - The server max-merges the counters and bounds them by the visit's wall-clock age, so replayed or reordered pulses cannot add time and a forged pulse cannot add more than the visit's elapsed time. The start call's backdating (≤ 1 h) is client-reported, so the data stays advisory (§ Risk Register).
   - After the start call, pulses authenticate with a per-visit secret. The quote's bearer token is never repeated in tracking URLs.
2. **Visitor classification (Phase 1).** At start, the request is classified:
   - **bot**: link scanners, prefetchers, headless browsers;
   - **own**: a signed-in staff member of the same tenant previewing;
   - **human**: everyone else.
   Only human visits are stored.
3. **Backoffice tab (Phase 1).** An injected tab widget on `sales.document.detail.quote:tabs` and `…order:tabs` shows `KpiCard`s and a visits `DataTable`. It polls while someone is viewing.
4. **Printable quote document (Phase 2).**
   - The public page's markup moves into a reusable `QuoteDocumentView`, with the organization's name and logo (a public `https:` `logoUrl`; the uploaded document logo is the Q3 follow-up) in the header and Tailwind `print:` variants.
   - "Save as PDF" calls `window.print()`. A `beforeprint` listener marks the visit as printed.
5. **Portal pages (Phase 3).** `sales` contributes `/{orgSlug}/portal/quotes` and `/{orgSlug}/portal/quotes/{id}`, listing quotes addressed to the signed-in user (Q9). They reuse `QuoteDocumentView`, the tracker (channel `portal`) and a shared acceptance helper.
6. **Portal routing (Phase 4).** When the organization opts in (`portal_links_enabled`), `resolveQuotePortalLink` chooses at send time between the portal URL (built with `urlForCustomerOrg`) and the public token URL. Portal password login gains a validated `returnTo`.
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
| D4 | Tracking mode, retention and portal routing live in a new org-scoped table `sales_quote_customer_settings`, not in `SalesSettings` | The organization is the controller unit a tenant admin manages. A separate row gives this section its own `updated_at`, so saving it never causes a false 409 in the other sections of `/backend/config/sales` that share `SalesSettings.updated_at`. The retention bookkeeping column is written without touching `updated_at` either. |
| D5 | No IP, user agent, referrer, cookie or local/session storage is stored. The UA is read transiently to classify, then discarded | Data minimisation. A unit test pins the column whitelist. |
| D6 | Visit writes are not commands and are not audit-logged | They are telemetry from an anonymous actor, not business mutations. There is no actor to attribute, nothing to undo, and audit rows per pulse would flood the action log. Settings changes (and, in the Q3 follow-up, logo changes) are commands. |
| D7 | Tracking endpoints do not run route mutation guards | Guards (record locks, approvals) protect seller edits of business resources and need an authenticated `userId`. A seller's record lock must not stop the customer from reading. No business record is mutated. |
| D8 | Custom read route instead of `makeCrudRoute` for the backoffice list | Rows change every 10 s while someone views, so the CRUD list cache would be stale or invalidated per pulse. The route also returns aggregates. |
| D9 | Print-to-PDF (Q2 default) | No new dependency, full Unicode, one rendering path, works offline. |
| D10 | `sales` owns all portal glue | `sales` is the optional consumer of `customer_accounts`/`portal`. It resolves their services with `tryResolve` and falls back to the public link. `customer_accounts` never imports `sales`. |
| D11 | Per-visit secret for pulses and discard | Keeps the quote token out of repeated URLs and logs. Because the app's global `Referrer-Policy: strict-origin-when-cross-origin` (`apps/mercato/next.config.ts`) sends the full page URL on same-origin requests, every tracking call (start, pulse, discard, objections) passes `referrerPolicy: 'no-referrer'` in its `RequestInit`, so `/quote/<token>` never appears as a `Referer` in proxy logs. One capability is shared by the public and portal channels, so there is one pulse endpoint. |
| D12 | Lazy start: a visit row exists only after ≥ 3 s active time | Bounce opens and scanner detonations are never stored. This is minimisation and accuracy at once. The time before the start call is not lost: `started_at` is backdated by the reported tab time (§ Duration measurement). The page becoming visible counts as an activity signal so passive readers are recorded; the trade-off is that a JavaScript-executing scanner that stays 3 s without a bot user agent or `webdriver` flag is recorded too. |
| D13 | Consent and objection are enforced by the server, not only by the page | A modified client could otherwise record a visitor who declined or objected. Start requires `consent: true` in `consent` mode, refuses quotes with a stored objection, and stores the recording mode per row, and every pulse re-checks the objection and the mode. |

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

- **US1:** A sales admin (has `sales.settings.manage` and `sales.quote_views.manage`; by default only the `admin` role) chooses tracking mode `consent` and sets retention, so sellers get engagement data and the organization stays within its privacy policy.
- **US2:** A customer opening the public link sees a short notice. In `consent` mode, nothing is recorded until they click "Allow". In `notice` mode, they can click "Don't record visits of this quote", which deletes the current visit and stops recording on later opens too.
- **US2a:** A customer asks the seller to erase their viewing data. A sales admin (has `sales.quote_views.manage`) deletes all visits of that quote from the Customer views tab.
- **US3:** A seller (has `sales.quote_views.view`) opens a sent quote and sees KPIs and a list of visits. After the customer accepts, the same history is visible on the order.
- **US4:** A customer clicks "Save as PDF" and gets a print-ready A4 document with the seller's logo and name, the line items and the totals. Buttons and the notice are not printed. The seller sees "Print opened" on that visit (the browser does not say whether the dialog was completed or cancelled).
- **US5:** A portal user opens Quotes in the portal, sees the sent quotes addressed to them, opens one, saves it as PDF and accepts it.
- **US6:** An organization has opted in to portal links. A seller sends a quote to a recipient who is a portal user the quote is addressed to. The email links to the portal quote page. After signing in with a password, the user lands on that quote.
- **US7:** A seller sends a quote to a recipient without a portal account. Behaviour is unchanged: they get the public token link.
- **US8 (Phase 5):** A seller sees which lines the customer spent the most time on.

## Architecture

```
Customer browser                                   sales module (server)                        soft-optional peers
────────────────                                   ─────────────────────                        ───────────────────
/quote/{token}  ─GET public/[token]──────────────▶ serializePublicQuote + viewTracking{mode}
 (QuoteDocumentView + useQuoteViewTracker)
  ≥3 s active ─POST /api/sales/quote-views {token}▶ classify, gate (mode, consent, objection), insert ─▶ emit sales.quote.viewed
  every 10 s  ─POST /api/sales/quote-views/{id}/pulse {secret, cumulative counters}
  hidden      ─same, keepalive
  objection   ─POST /api/sales/quote-views/{id}/discard {secret} ─▶ delete visit + store objection

/{orgSlug}/portal/quotes/{id}  (Phase 3)
  ─GET  /api/sales/portal/quotes/{id}────────────▶ customer auth, scope by tenant+org+"addressed to me"
  ─POST /api/sales/portal/quotes/{id}/views──────▶ start (channel portal) → same pulse/discard routes
  ─POST /api/sales/portal/quotes/{id}/accept─────▶ acceptSentQuote() (shared with public accept)

Backoffice detail tab sales.injection.quote-views ─GET /api/sales/quote-views?documentKind&documentId─▶ KPIs + page
                                                  ─DELETE same query (sales.quote_views.manage)──────▶ erase visits
Subscribers customers.person.deleted / customers.company.deleted / customer_accounts.user.deleted ─▶ erase visits

POST /api/sales/quotes/send (Phase 4) ─▶ resolveQuotePortalLink() ─tryResolve─▶ customerUserService, customerRbacService,
                                                                               featureTogglesService, urlForCustomerOrg
Worker (queue sales-quote-view-retention) ◀─ daily system schedule (schedulerService, if present)
                                  ◀─ opportunistic enqueue (≤ 1 per org per 24 h) from start/list calls; settings save always enqueues
```

### Duration measurement and accuracy limits

**Client** (`useQuoteViewTracker`, in `sales/components/quote-view-tracking/`):
- **Tick.** A 1 s interval, while `document.visibilityState === 'visible'`. Each tick credits the real elapsed time since the previous tick, `min(performance.now() delta, 2 s)`, so a busy main thread or throttled timers do not undercount, and a long suspension is not credited:
  - `tabSeconds` += that delta;
  - if there was any activity signal in the last 30 s (`IDLE_AFTER_S = 30`), then `activeSeconds` += the same delta. Counters are kept as fractional seconds in the hook and sent rounded down. Activity signals are `scroll`, `wheel`, `keydown`, `pointerdown`, `pointermove`, `touchstart`, **and the page becoming visible** (initial load while visible, `visibilitychange → visible`, window `focus`). So a visitor who opens a one-screen quote and reads it without touching anything is still recorded, with up to 30 s of active time per time the page is shown (D12).
  - `maxScrollPercent` tracks the deepest point of the document shown in the viewport, from 0 to 100.
- **Start.**
  - The start call fires once `activeSeconds ≥ 3` (`READ_THRESHOLD_S = 3`, D12).
  - It never fires when `navigator.webdriver === true`.
  - In `consent` mode, it fires only after the visitor clicks "Allow"; counting also starts at that click, and the click resets `maxScrollPercent` and drops any buffered print, so nothing from before consent is recorded.
  - It carries the counters accumulated so far. The server backdates `started_at = now() - LEAST(tabSeconds, 3600) s` and stores `tab = LEAST(tabSeconds, 3600)` and `active = LEAST(activeSeconds, <that stored tab>)`, so `active ≤ tab ≤ 3600` holds from the first row, even for a forged or long-delayed start. So a visitor who reads for two minutes before the first interaction-heavy moment keeps those two minutes, and the age bound below stays consistent with the stored counters.
  - A visitor whose tab stayed open more than an hour before reaching 3 s of active time loses the excess tab time. This is a documented limit.
- **Pulses.** While visible and active (an activity signal in the last 30 s), a pulse is sent every 10 s (`PULSE_S = 10`) with the cumulative counters. While visible but idle, the interval backs off to 60 s (`IDLE_PULSE_S = 60`), so an abandoned open tab writes six times less and the visit still does not expire. A final pulse is sent with `keepalive: true` on `visibilitychange → hidden` and on `pagehide`.
- **Server answers.**
  - Start answers `204` (not recorded, including a stored objection or missing consent): the hook stops for this page load.
  - Pulse answers `{ accepted: false }` (visit expired after 30 min hidden, tracking switched off, the mode switched to `consent`, or an objection stored in another tab): the hook re-fetches the `viewTracking` block (`GET public/[token]` or the portal detail) and re-renders the notice from it. Then it stops (`mode = 'off'` or `objected`), shows the consent question again (`consent` mode, no consent given in this page load), or resets its counters and starts a new visit on the next active period (`notice` mode, or `consent` mode with consent already given in this page load, in which case the new start carries `consent: true`).
  - Start answering `204` also triggers that re-fetch once, so the notice reflects a stored objection or the current mode.
  - **`404`** on start, the objection route or the re-fetch (token nulled by an edit or rotated by a re-send): the hook stops for this page load and the notice says the link is no longer valid and nothing is recorded through it.
  - **`429`** (rate limited): the hook keeps its cumulative counters and retries on the next interval; nothing is lost because pulses are cumulative.
  - **`503`** on an objection or `discard`: the notice shows `choiceNotSaved` ("Your choice may not have been saved, please try again") and keeps the buttons; the hook stops sending pulses for this page load either way.
- **State.** The visit id and secret live only in memory (D5). The hook is a no-op when `viewTracking.mode = 'off'`.

**Server merge.** One statement per pulse:
- `active = GREATEST(old, LEAST(:active, age_s + 15, 14400))`
- `tab = GREATEST(old_tab, LEAST(:tab, age_s + 15, 14400), <the new active expression above, repeated>)`. In a PostgreSQL `UPDATE` every `SET` expression reads the old row, so the new value is repeated rather than referenced; this keeps `tab ≥ active` even for a forged pulse with `active > tab`.
- `scroll = LEAST(100, GREATEST(old, :scroll))`

Here `age_s = ceil(now() - started_at)` in seconds, with the backdated `started_at`. The merge applies only while all of these hold:
- the visit is ≤ 4 h old;
- it was seen within the last 30 min;
- the organization's mode is not `off`;
- the quote still has `sent_at IS NOT NULL` (joined on `quote_id`, same module), so a quote edited back to draft stops accumulating at once.

Portal pulses do not re-check the portal user's state or `portal.quotes.view`: after a deactivation or feature revocation, an open tab can keep extending its existing visit for up to 4 h. This is an accepted residual (no cross-module join in the pulse statement); the visit is erased with the user.

**Accuracy limits.** Shown as a tooltip in the backoffice tab and documented in the user guide:
- A lost final pulse (crash, mobile OS kill, network loss) undercounts by up to 10 s while active, and tab time by up to 60 s while idle (back-off).
- Reading without any interaction for more than 30 s counts toward `tab` time, not `active` time. The tab shows both.
- Two tabs open at once produce two visits whose times overlap. The summary sums them.
- Tab time counts while the page is `visible`. Depending on browser and OS, a window covered by another app may still report `visible` (Chromium's occlusion tracking often reports `hidden`, but not everywhere), and an unfocused window on a second monitor does. Tab time can therefore overstate; active time is not affected beyond its 30 s idle window. Gating on focus would undercount readers who read without focusing, so the limit is documented instead.
- **Missed views:**
  - Without JavaScript, nothing is tracked.
  - Headless clients that hide `navigator.webdriver` and a scanner-like user agent, and that simulate 3 s of interaction, can still create a visit.
  - In `consent` mode, visitors who decline are invisible.
  - A visit closed within 3 s is not recorded (D12).
- Passive reading counts as active only for 30 s after each time the page is shown; a long passive read shows as tab time.
- On the public link the viewer is anonymous (§ Viewer identity).
- Seller previews are not recorded **in a browser where the seller is signed in** to the back office with access to the quote's organization (`own`). A seller opening the link on another device is counted as a visitor; the user guide says so.
- The backoffice empty state therefore reads "No recorded views", never "not opened".

### Visitor classification

Decided once, in the start call. The user agent is read transiently and never stored (D5).
- **own:** the request carries a staff session, via `getAuthFromRequest`, whose effective tenant (`resolveEffectiveTenantId`) equals the quote's tenant **and** whose organization access (`resolveOrganizationScopeForRequest(...).allowedIds`, where `null` means all organizations; not the org-switcher selection `filterIds`) contains the quote's organization. Staff of another organization in the same tenant (for example a buying organization) are classified normally. Not recorded, and `GET public/[token]` reports `viewTracking.mode = 'off'` to that browser.
- **bot:** any of these:
  - an empty `User-Agent`;
  - a `User-Agent` containing an entry of `QUOTE_VIEW_BOT_UA_MARKERS` (a constant in `sales/lib/quoteViewClassifier.ts`, seeded with common link-scanner/crawler/headless markers, e.g. `bot`, `crawler`, `spider`, `preview`, `headless`, `python-requests`, `curl`, `wget`, `safelinks`, `proofpoint`, `mimecast`, `barracuda`). Matching rules, applied to the lower-cased user agent:
    - **substring markers**: `crawler`, `spider`, `headlesschrome`, `headless`, `python-requests`, `curl/`, `wget/`, `safelinks`, `proofpoint`, `mimecast`, `barracuda`, `preview`, `facebookexternalhit`, `slurp`;
    - **`bot` rule**: the regular expression `/(^|[^a-z])bot([^a-z]|$)|[a-z]bot([^a-z]|$)/` (lower-cased input, no `i` flag), which matches a standalone `bot` token and any word ending in `bot` (`googlebot`, `bingbot`, `slackbot-linkexpanding`, `twitterbot`, `linkedinbot`, `ahrefsbot`);
    - **device exclusions**, checked first for the `bot` rule only: `cubot` (an Android phone brand); the list is a constant next to the markers;
  - the client flag `webdriver: true` in the body.
  Not recorded. Prefetch headers (`Sec-Purpose`) are not checked: browsers send them on navigations, never on the `fetch` POST that starts a visit.
- The marker `headlesschrome` matches Playwright's default headless Chromium (`HeadlessChrome/…`). The unit test pins fixtures: Googlebot, bingbot, Slackbot-LinkExpanding, Twitterbot, HeadlessChrome, `curl/8`, a CUBOT phone (human), and current desktop Chrome, Firefox and Safari (human). There is no production bypass for tests; § Testing Strategy describes the test browser context instead.
- **human:** everyone else.

Classification answers `204` either way, so it gives no oracle.

### Commands & Events

- **Command `sales.settings.quote_customer.save`** (new, in `sales/commands/settings.ts`).
  - **Input:** `{ trackingMode, retentionDays, privacyPolicyUrl, portalLinksEnabled }` plus scope. `portalLinksEnabled` is accepted from Phase 4 on; before that the field is absent and stays `false`.
  - **Execute:** in one transaction:
    - `INSERT … ON CONFLICT (tenant_id, organization_id) DO NOTHING` with the column defaults, then `SELECT … FOR UPDATE`. The row therefore always exists, and two first saves cannot race into a unique violation.
    - Enforce the optimistic lock against the row's `updated_at` with the DI-overridable `enforceCommandOptimisticLockWithGuards` (`shared/src/lib/crud/optimistic-lock-command.ts`). As everywhere in the platform, a request without a version (the form loaded "no row", so `CrudForm` sends no header) is not blocked (`assertOptimisticLock` is additive). The only unprotected case is therefore two admins saving an organization's very first settings at the same moment: last write wins. That is accepted and documented, like the lock-exempt `OrderEditingSettings`; every later save is locked.
    - Set the fields and `updated_at`.
  - **Undo payload:** written via the standard log entry, read with `extractUndoPayload()`. Shape:
    `{ settingsId, before: { trackingMode, retentionDays, privacyPolicyUrl, portalLinksEnabled }, after: { … } }`. When the row was created by this command, `before` holds the column defaults.
  - **Undo:** lock the row. If the current values differ from `after`, raise a 409 conflict, because a later change wins. Otherwise restore `before`. The row is never deleted.
  - **Redo:** re-executes with `after`.
  - **Replay authorization:** the command declares `authorizeReplay` (precedent: `auth/commands/roles.ts`), which requires `sales.quote_views.manage` whenever the undo or redo changes `trackingMode`, `retentionDays` or `privacyPolicyUrl`. Holders of `audit_logs.undo_tenant` therefore cannot bypass the PUT handler's gate.
- **Command `directory.organization.document_logo.set`** (deferred, Q3 follow-up, in `directory`).
  - Input `{ assetId: uuid | null }`. In one transaction it clears `is_current` on the organization's current asset and sets it on `assetId` (or leaves none current when `null`).
  - It does not touch `organizations`, so the sidebar-logo form's optimistic lock on `organizations.updated_at` is unaffected.
  - Redo re-executes with `after` (the asset still exists unless collected, in which case redo fails with `assetGone`).
  - Undo payload `{ before: assetId | null, after: assetId | null }`. Undo makes `before` current again, after checking that the current asset is still `after`; otherwise it raises a `409` (a later change wins), like the settings undo. Making an asset non-current sets its `superseded_at = now()`. Assets are write-once, so undo never needs the bytes.
  - If garbage collection already removed the `before` asset (more than 30 days later), undo fails with a translated "This logo no longer exists" error and changes nothing.
- **Event `sales.quote.viewed`** (`category: 'lifecycle'`, `entity: 'quote'`).
  - Emitted once per human visit, when the visit row is created.
  - **Payload:** ids only, no PII: `{ quoteId, viewId, channel, isFirstView, organizationId, tenantId }` (no `orderId`: visits start only while the quote exists, and conversion deletes it).
  - Not `clientBroadcast`: the browser event stream filters by tenant/org/role, not by feature, so broadcasting would show viewing activity to users without `sales.quote_views.view` (`packages/events/AGENTS.md`).
  - Consumers must tolerate a visit that was later discarded by the visitor.
- **No events for pulses.** No commands for visit rows (D6). Opt-out, erasure and retention deletes are irreversible by design.
- **Staff erasure** (`DELETE /api/sales/quote-views`) is also not a command: an undo would restore personal data the data subject asked to remove. It writes one non-undoable entry through `actionLogService.log` (`audit_logs`, resolved with `tryResolve`; absent → logger only) with counts only (`{ documentKind, documentId, deletedVisits }`), so the erasure itself is accountable.
- **Allowing recording again** (`DELETE /api/sales/quote-views/objections`) deletes the stored objections of a quote. It requires `sales.quote_views.manage` (by default only `admin`), is meant for the customer's documented request, and is audit-logged the same way. The confirmation dialog says so.
- Phase 3 adds no command: portal acceptance runs the same conversion command as public acceptance.

### Module coupling (cross-module touchpoints)

| Touchpoint | Mechanism | Owner | Module-absent behaviour |
|---|---|---|---|
| Organization name, document logo, `logoUrl` for the document header | FK id (`quote.organizationId`). The name and `logoUrl` come from `directory` `Organization` via `findOneWithDecryption`; the public logo URL comes from a directory-owned read helper `resolveDocumentLogoUrl(em, organizationId)` in `directory/lib/documentLogo.ts` (PR 1: the `https:` rule only; the Q3 follow-up adds the asset lookup inside it), so `sales` never queries directory's asset table. No ORM relation; sales already depends on directory scope utilities | sales (read) | n/a: directory is a core dependency |
| Document logo asset (deferred, Q3 follow-up) | `directory` entity, routes and command | directory | n/a |
| Portal auth on portal routes (Phase 3) | Import `resolveCustomerAuthFromRequestDetailed`/`requireCustomerFeature` from `@open-mercato/core/modules/customer_accounts/lib/customerAuth` (precedent: `warranty_claims/api/portal/*`) | sales | With `customer_accounts` disabled, routes answer 404 (module manifest row) and the pages are unreachable (no portal shell) |
| Portal-link decision at send time (Phase 4) | `tryResolve` of `customerUserService`, `customerRbacService`, `featureTogglesService`, then `urlForCustomerOrg` | sales | Any of these means the public token link (today's behaviour), logged at `info`: a service is absent, a call throws, or `PLATFORM_PORTAL_BASE_URL` is unset in production |
| Portal visibility predicate (Phase 3) | Additive read-only method `resolvePersonProfileIdForEntity(em, scope, personEntityId)` on the `customers` `customerReferenceReader` (DI `customerReferenceReader`, already consumed by `sales/commands/documents.ts`) | customers (method) / sales (caller) | Defensive only (`customers` is a hard requirement of `sales`): with a DI override that lacks the method, the contact-scoped branch of the predicate is skipped, so only quotes addressed to the person entity itself are visible (narrower, never wider) |
| Wider portal visibility (later) | `buildOrderVisibilityFilter` from spec 9, resolved with `tryResolve` once it exists | customer_accounts (spec 9) | Absent: the predicate alone applies |
| Portal user deletion (Phase 3) | Subscriber `sales/subscribers/eraseQuoteViewsOnCustomerUserDeleted.ts` on `customer_accounts.user.deleted`. That event is emitted fire-and-forget and is not persistent (`customer_accounts/api/admin/users/[id].ts`, `api/portal/users/[id].ts`), so the handler runs once without retry | sales | The subscriber never fires or fails: rows age out through retention, which is the backstop |
| Customer deletion (Phase 1) | Extend the **existing** persistent subscribers `sales/subscribers/reconcileOnCustomerDelete.ts` (`customers.person.deleted`) and `reconcileOnCompanyDelete.ts` (`customers.company.deleted`). Today they null `customer_entity_id` on quotes and orders. A separate erasure subscriber would race them (persistent subscribers run as unordered jobs) and find nothing once the key is nulled. So, in one transaction, each handler first erases visits and objections of the affected quotes and orders, then nulls the key as today. Payload `entityId` is the customer entity id, `id` the profile id (`customers/commands/people.ts`, `companies.ts`) | sales | n/a: `customers` is a hard requirement of `sales` |
| Module manifest (all phases) | `sales/index.ts` `optionalRequires` gains `customer_accounts`, `portal` and `scheduler` (not `feature_toggles`: it is already a transitive hard requirement through `customers`, `customers/index.ts`), each with an English capability label `sales.optionalRequires.<module>` in `sales/i18n/en.json`, and every reference carries guard evidence (`tryResolve`, soft-optional import), so `yarn check:module-coupling --fail` reports no new R1/R2 pair. The analyzer ignores `tryResolve` DI lookups; what it checks are value imports. Every file with a value import from `customer_accounts` (the portal routes importing `lib/customerAuth`, `quotePortalLink.ts` importing `lib/customerUrl`) first checks `hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')` and answers `404` (routes) or `null` (link resolver) only in that case, so processes without a bootstrapped registry (unit tests, scripts) are not treated as "disabled" (precedent: `ecommerce/lib/buyerContext.ts`). `portalQuoteVisibility.ts` uses type-only imports. The `"use client"` portal pages import nothing from `portal` or `customer_accounts` (only `@open-mercato/ui/portal/*`); any such import would need a `useModuleEnabled(...)` guard. `warranty_claims` portal pages are not a coupling precedent (their violations are baselined). (`sales` → `audit_logs` is already in the baseline.) | sales | Each peer absent: the behaviour in its own row |
| Retention schedule | `schedulerService.register` of one system-scoped daily schedule targeting the `sales`-owned queue `sales-quote-view-retention` (lesson: module schedules can only target workers of the same module), resolved soft-optionally. Registered idempotently with a fixed, RFC-4122-valid UUID (lesson: deterministic schedule ids must pass scheduler validators) in **two** places: `seedDefaults` (new tenants) and the settings `PUT` handler right after `commandBus.execute` succeeds (existing installs, which must save the settings to switch tracking on). Plus the opportunistic enqueue | sales | Without a scheduler, the opportunistic enqueue still purges |
| `returnTo` after login (Phase 4) | Edit in the `portal` login page and the `(frontend)` catch-all | portal / app | n/a |

## Data Models

### SalesQuoteCustomerSettings (new, table `sales_quote_customer_settings`, Phase 1)

| Column | Type | Default | Notes |
|---|---|---|---|
| `id` | `uuid pk` | `gen_random_uuid()` | |
| `tenant_id`, `organization_id` | `uuid not null` | | Unique together |
| `tracking_mode` | `text not null` | `'off'` | `'off' \| 'notice' \| 'consent'` (zod enum; DB `check`) |
| `retention_days` | `integer not null` | `180` | Validated 30–1095 |
| `privacy_policy_url` | `text null` | `null` | The controller's own privacy policy, linked from the visitor notice. `https:` only, ≤ 2048 chars |
| `portal_links_enabled` | `boolean not null` | `false` | Used from Phase 4 (Q6). The column ships in Phase 1 so there is one migration for the table |
| `last_purged_at` | `timestamptz null` | `null` | Retention bookkeeping. Written only by a raw conditional `UPDATE` that does not set `updated_at` |
| `created_at`, `updated_at` | `timestamptz not null` | `now()` | `updated_at` changes only through the save command, so the form's optimistic lock sees only real edits |

- **No `deleted_at`:** the row is configuration, never deleted by users. An organization without a row behaves as the defaults.
- **Reads** use `findOneWithDecryption` by `(tenant_id, organization_id)`; nothing is encrypted.
- The existing `SalesSettings` entity and its sections are unchanged (D4).

### SalesQuote (existing, one additive column, Phase 3)

| Column | Type | Notes |
|---|---|---|
| `sent_to_email_hash` | `text null` | `hashForLookup(email)` **without a context argument**, matching `customerUserService.findByEmail`'s `lookupHashCandidates(email)`, of the primary recipient address the send route resolved (`resolveQuoteEmail`, extracted to `sales/lib/quoteRecipient.ts`). Set in the same write that sets `sent_at` and the token. Not exposed in any API response or CRUD list (excluded from the quote serializers and `fields`). Indexed `(tenant_id, organization_id, customer_entity_id, sent_to_email_hash)` |

- The column holds a keyed lookup hash, not the address. It changes on every send, like the token.

### SalesQuoteView (new, table `sales_quote_views`, Phase 1)

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid pk default gen_random_uuid()` | `viewId` |
| `tenant_id`, `organization_id` | `uuid not null` | Copied from the quote |
| `quote_id` | `uuid not null` | Plain UUID, no FK constraint (D3) |
| `order_id` | `uuid null` | Set by the convert command |
| `channel` | `text not null` | `'public_link' \| 'portal'` (DB `check`) |
| `customer_user_id` | `uuid null` | Portal only. FK id into `customer_accounts`, no relation |
| `viewer_label` | `text null` | Portal only. Snapshot of the portal user's display name, from `PortalQuoteViewer.displayName` (database, not JWT). **Encrypted** |
| `viewer_person_entity_id` | `uuid null` | Portal only. Snapshot of the portal user's linked CRM person (`auth.personEntityId`, read from live user state by `customerAuth`), so deleting that person erases the visit even when the quote names only the company. FK id into `customers`, no relation |
| `recording_mode` | `text not null` | `'consent' \| 'notice'` (DB `check`): the mode in force when the visit started |
| `secret_hash` | `text not null` | `hashAuthToken(secret)`. The secret is returned once, at start |
| `started_at` | `timestamptz not null` | Server time at start, backdated by the reported tab time (≤ 3600 s) |
| `last_pulse_at` | `timestamptz not null` | Server time of the last accepted pulse (expiry) |
| `last_active_at` | `timestamptz not null` | Server time of the last pulse that increased `active_seconds`; drives "Viewing now", so an abandoned open tab stops showing as viewing |
| `active_seconds` | `integer not null default 0` | Max-merged, ≤ 14 400 |
| `tab_seconds` | `integer not null default 0` | Max-merged, ≥ `active_seconds` |
| `max_scroll_percent` | `smallint not null default 0` | 0–100 |
| `printed_at` | `timestamptz null` | First print in this visit (Phase 2); deduplicated by column |
| `created_at`, `updated_at` | `timestamptz not null` | Standard; the pulse statement sets `updated_at = now()` together with `last_pulse_at` |

- **No `deleted_at`:** rows are not user-editable and are hard-deleted by opt-out, erasure and retention.
- **Indexes:**
  - `(tenant_id, organization_id, quote_id, started_at desc)`;
  - `(tenant_id, organization_id, order_id) where order_id is not null`;
  - `(organization_id, started_at)` for retention batches;
  - `(customer_user_id) where customer_user_id is not null` for erasure;
  - `(tenant_id, organization_id, viewer_person_entity_id) where viewer_person_entity_id is not null` for person erasure.
- **Conversion:** `convertQuoteToOrderCommand` (same module) runs `nativeUpdate(SalesQuoteView, { quoteId, tenantId, organizationId }, { orderId })` inside its existing transaction. Its undo sets `orderId` back to `null`. The order tab queries `quote_id = :id OR order_id = :id`, which also covers the default conversion, where the order reuses the quote id.
- **Bounding:** a cap of 500 visit rows per quote (`MAX_VISITS_PER_QUOTE`), checked in the start transaction under the per-quote advisory lock, so it is exact. When over the cap, start answers `204` and logs `sales.quote_view.cap_reached`.

### SalesQuoteViewObjection (new, table `sales_quote_view_objections`, Phase 1)

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid pk` | |
| `tenant_id`, `organization_id` | `uuid not null` | Copied from the quote |
| `quote_id` | `uuid not null` | Plain UUID, no FK (D3) |
| `channel` | `text not null` | `'public_link' \| 'portal'` |
| `customer_user_id` | `uuid null` | Portal only: the objecting portal user. Null for the public link |
| `created_at` | `timestamptz not null` | |

- **Unique** `(quote_id, channel, coalesce(customer_user_id, '00000000-0000-0000-0000-000000000000'))`, so repeated objections are idempotent.
- **Meaning.** A public-link objection stops public-link recording for that quote, for anyone holding the link. The link has one addressee (§ Viewer identity), so this is the addressee's objection. A portal objection stops recording only for that portal user. The objection survives re-sends, which rotate the token but keep the quote id. A public-link objection also stops portal recording of that quote for every portal user, because the portal routing (Phase 4) targets the same addressee; this errs on the side of the objection.
- **Matching.** Every statement that checks an objection (start insert, pulse gate, discard) matches with an objection matching `o.quote_id = v.quote_id AND o.channel = v.channel AND o.customer_user_id IS NOT DISTINCT FROM v.customer_user_id`, so public-link objections (`customer_user_id` null) match too. The unique index uses a `coalesce` expression, which `IS NOT DISTINCT FROM` cannot use; lookups use its `(quote_id, channel)` prefix through a plain index on those columns, which is ample at a handful of rows per quote.
- **Lifetime.** Objections are **not** removed by erasure: a public-link objection holds no personal data (only a quote id), and deleting it would resume recording of a subject who objected. A portal objection keeps the `customer_user_id` as the minimal record needed to honour the Art. 21 objection; the user guide's privacy section says so. They are removed only by "Allow recording again", by portal-user deletion (that user's rows) and by the orphan sweep of the retention worker (same 30-day orphan rule as visits).
- **Conversion** does not copy objections to the order. After conversion the quote is gone, so nothing can start a new visit for it.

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

### Directory document logo (deferred, Q3 follow-up)

> Not part of PR 1 or PR 2 (Q3 decision). Kept here so the follow-up needs no new design; every section below that mentions the document-logo asset, its routes, rate limits, UI or tests belongs to that follow-up.

- **No column on `organizations`.** A pointer there would bump `organizations.updated_at` and give the sidebar-logo branding form false 409s. The current asset is marked on the asset table instead.
- **Table `directory_organization_logo_assets`** (entity `OrganizationLogoAsset`; bytes write-once, only `is_current` changes):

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
  | `is_current` | `boolean not null default false` |
  | `superseded_at` | `timestamptz null` (set when the asset stops being current) |
  | `created_at` | `timestamptz` |

- **Partial unique index** `(tenant_id, organization_id) where is_current`: at most one current document logo per organization.
- No encryption: these are public brand assets.
- **Garbage collection:** an upload deletes that organization's non-current assets whose `superseded_at` is older than 30 days, at most 20 per call. The 30 days keep undo targets alive; undo after that fails cleanly (§ Commands & Events).

### Encryption

- `sales/encryption.ts` gains an entry for `sales:sales_quote_view` with field `viewer_label`. There is no `hashField`, because the field is never queried by value.
- Tenant encryption maps are seeded only at tenant creation (`shared/src/lib/encryption/migration-backfill.ts`). The Phase 1 `sales` migration therefore also runs `buildEncryptionMapBackfillSql({ entityId: 'sales:sales_quote_view', fields: [{ field: 'viewer_label' }] })`, so existing tenants encrypt `viewer_label` too (precedent: `staff/migrations/Migration20261009180543_staff.ts`). That statement is forward-only: `down()` emits no SQL for it, because deleting maps by entity would also remove admin-edited maps.
- Every read of `SalesQuoteView` goes through `findWithDecryption`/`findOneWithDecryption`. Visit rows are **inserted through the ORM** (`em.create` + flush), so the encryption subscriber encrypts `viewer_label`; a raw insert would store it in plaintext. Raw SQL is used only for the pulse, discard, erasure and aggregate statements, which never write or select `viewer_label`. A unit test asserts that the stored `viewer_label` of a portal visit is ciphertext.
- `secret_hash` is a one-way hash; it is never returned.
- The other columns are ids, timestamps and integers.
- A unit test pins the exact column whitelists of `sales_quote_views` and `sales_quote_view_objections`, so a future change cannot add IP, user agent or referrer without failing review (D5).

### Privacy, legal basis, retention (GDPR / ePrivacy)

- **Roles.** The tenant organization is the controller; the platform operator is the processor. The feature ships `off`, and enabling it is the controller's decision.
- **Legal basis.**
  - The settings page explains the two modes and does not claim exemption. Collecting interaction signals from the visitor's device can fall under ePrivacy Art. 5(3) (EDPB Guidelines 2/2023) even without storage.
  - `consent` mode records nothing before an explicit "Allow". The server enforces it: start without `consent: true` answers `204` (D13).
  - `notice` mode relies on the controller's own assessment, for example legitimate interest plus an objection right.
  - Each visit stores the mode it was recorded under (`recording_mode`), so switching modes later does not blur which rows were consented. The column names the mode, not a legal basis, because the basis for `notice` is the controller's own assessment.
  - The user guide states that this is not legal advice.
- **Transparency (Art. 13).**
  - Whenever the mode is not `off`, both surfaces give the information in **two layers** (layered notice, as in WP260 rev.01 transparency guidelines). The wording is neutral ("view statistics") and the notice is compact, so it does not read as surveillance, but it is never hidden.
  - **First layer: a compact bar** at the bottom of the viewport, not an alert above the document: "{Organization} collects view statistics for this quote to follow up on it." It names the controller, the purpose (the same as in the second layer) and the available choice On the portal it adds "(linked to your customer account)". It carries a **Details** link and the buttons of the mode (§ Objection, § Withdrawal). In `consent` mode **Allow** and **Don't allow** have the same size and style (no deceptive design, EDPB Guidelines 03/2022). In `notice` mode the bar also has an **OK** button that only collapses it (not stored; the bar shows again on the next load). The bar stays until the visitor decides in this page load; in `consent` mode it cannot be dismissed without Allow or Don't allow.
  - **Second layer: the Details modal** with the full text: "{Organization} records when and for how long this quote is viewed, how far it is scrolled and whether it is printed, to follow up on it. No IP address, cookies or device data are stored. This data is kept for {retentionDays} days. You can change your choice at any time." (`retentionDays` comes from `viewTracking.retentionDays`: the settings value, 180 without a row; the portal detail returns the same block.) Phase 5 adds "and which parts are read". It names the controller and links the privacy policy (below).
  - **After a decision** the bar collapses into a slim line that stays fixed at the bottom of the viewport (so withdrawal is one click away on every page of a long quote), rendered outside `[data-quote-document]`:
    - after Allow (`consent`) or OK (`notice`): "View statistics: on · change", whose dialog offers **Stop recording** (`consent`) or **Don't record visits of this quote** (`notice`);
    - after Don't allow (`consent`, not stored): "View statistics: off · change", whose dialog offers **Allow**;
    - after an objection, or on load with `objected: true`: "View statistics: off" with a **Details** link only. The dialog says "Ask {organization} if you want visits of this quote to be recorded again." Lifting an objection is staff-only (D13). The bar, the footer line and the modal are never printed (§ Print rules).
  - On the portal the Details modal adds: "Your visits are linked to your customer account."
  - The Details modal links to the organization's own privacy policy when `privacy_policy_url` is set in the quote customer settings (https only); otherwise it shows text only. The platform-wide `content` legal pages are not used, because they describe the platform operator, not the controller.
- **Objection (Art. 21).**
  - In `notice` mode, "Don't record visits of this quote" calls `discard`. That deletes the current visit row (when one exists) and stores an objection (§ SalesQuoteViewObjection). Later starts for that quote and channel (and portal user) answer `204`.
  - The button is also offered before the 3 s start, so a visitor can object without ever being recorded. In that case `discard` is replaced by `POST /api/sales/quote-views/objections` with the token (public) or by the portal objection route.
  - In `consent` mode, "Don't allow" sends nothing and stores nothing. The question is asked again on the next page load, because a refusal is not stored anywhere. The notice says so.
  - **Withdrawal (Art. 7(3)).** After "Allow", the bar collapses into the footer line "View statistics: on · change", whose dialog has a single **Stop recording** button (the same pattern as a cookie-settings link; no confirmation step). The line is fixed to the viewport, so withdrawal takes two clicks from anywhere on the page. It calls `discard`, which deletes the current visit and stores an objection, and stops the tracker. Before the visit row exists (Allow given, under 3 s of active time) it calls the objection route instead (public or portal), in both modes. Withdrawal is therefore as easy as consent and also covers later opens.
  - Staff can remove an objection when the customer asks to be recorded again.
- **Minimisation.** No IP, user agent, geolocation, referrer, cursor, selection or device model is stored (D5).
- **Retention.** The daily system job carries no organization. It selects the distinct `(tenant_id, organization_id)` pairs present in `sales_quote_views` and `sales_quote_view_objections` and enqueues one organization-scoped job per pair; the opportunistic triggers enqueue that same job directly. Each organization-scoped job deletes:
  - rows with `started_at < now() - retention_days` for each organization (organizations without a settings row use 180);
  - orphans older than 30 days: no `sales_quotes` row with `id = v.quote_id`, and no `sales_orders` row with `id IN (v.order_id, v.quote_id)` (the order reuses the quote id in the default conversion).
  Batches of 1000 use a `MATERIALIZED` CTE with tenant/org predicates (lesson: materialize prune batches).
- **Retention triggers.**
  - A daily system schedule, when `schedulerService` is registered. It is registered on settings save as well as in `seedDefaults`, so upgraded installs get it the first time an admin configures tracking (see the coupling table).
  - Every start call once the quote is resolved (on every outcome, including `204`, except an unknown token and `AdvisoryLockUnavailableError`), and every backoffice list call, enqueue a purge job for the organization when `last_purged_at` is null or older than 24 h. A conditional raw `UPDATE sales_quote_customer_settings SET last_purged_at = now() WHERE … AND (last_purged_at IS NULL OR last_purged_at < now() - interval '24 hours') RETURNING id` claims the slot without touching `updated_at`, so at most one job is enqueued per org per day. Organizations without a settings row are tracked `off`, so they have no new visits to purge; the daily schedule and orphan sweep still cover their old rows. `GET public/[token]` and the portal detail stay free of side effects and do not claim the slot.
  - The settings save always enqueues one, without claiming the slot, so a shortened retention applies at once. The ≤ 1 per org per 24 h bound covers only the opportunistic triggers; settings saves are rare admin actions.
  - Without a scheduler, an organization with no tracking traffic and no backoffice reads is purged only when next used. This residual is documented.
- **Access (Art. 15).** Staff answer an access request with `GET /api/sales/quote-views?customerUserId=<id>` (requires `sales.quote_views.manage`, organization-scoped, no document id required), which lists that portal user's visits across documents; public-link visits carry no identity and are covered per document. TC-SALES-QV-015 asserts the filter.
- **Erasure (Art. 17).**
  - Deleting a portal user deletes their portal-channel visits and objections (subscriber on `customer_accounts.user.deleted`). Because that event is fire-and-forget, the retention worker also sweeps portal rows whose portal user is **deleted or missing** (not merely deactivated, which is reversible): per run it takes at most 200 distinct `customer_user_id`s of the organization's portal rows, calls `customerUserService.findById` for each (resolved with `tryResolve`; no cross-module SQL join and no new `customer_accounts` method), and deletes visits and objections of ids for which it returns nothing (it already excludes deleted users). If `tryResolve` yields no service, the sweep is skipped; if a call throws, the batch is aborted. Only a successful `null` counts as missing, so an outage never erases live rows. The bound keeps the loop cheap; remaining ids are handled in later runs.
  - Deleting a customer person or company deletes all visits of quotes and orders whose `customer_entity_id` equals the event's `entityId` (inside the existing persistent `reconcileOnCustomerDelete` / `reconcileOnCompanyDelete` subscribers, before they null the key, batched with tenant/org predicates). For a person, it also deletes those of quotes and orders whose `customer_contact_id` equals the event's `id` (the person profile id), so a contact's portal visits on company quotes are erased too. It also deletes visits whose `viewer_person_entity_id` equals the event's `entityId`, which covers the usual B2B case: a company quote without a contact, made visible through `sent_to_email_hash` and viewed on the portal by that person.
  - The extended handlers no longer swallow errors: on failure they log, call `reportError`, and rethrow, so the persistent event is retried. Both steps are idempotent predicates, so a retry is safe. Today's handler only logs; rethrowing also makes the existing nulling retryable, which is a strict improvement.
  - Erasure never deletes objections (§ SalesQuoteViewObjection).
  - Deleting a customer person or company can be undone in `customers`; the erased visits are not restored. That is intended (Art. 17) and is stated in the user guide.
  - For a data-subject request without deleting the customer, a user with `sales.quote_views.manage` plus `sales.quotes.manage` (quotes) or `sales.orders.manage` (orders) erases all visits of one document from the Customer views tab (`DELETE /api/sales/quote-views`).
  - Subscribers are idempotent: they delete by predicate, so a redelivered event deletes nothing more.
- **Disabling** (mode `off`) stops new visits and pulses immediately, because the gate is evaluated on every write. Existing rows age out under retention. The settings page says so.
- **Database usage reporting.** `sales/di.ts` registers a `databaseUsageRetentionProviderKey('sales')` provider describing the `sales.SalesQuoteView` policy (`triggerKind: 'scheduled_worker'`). `resolvePolicy` receives no organization (`shared/src/lib/db/retentionProvider.ts`), so the descriptor reports the default (180 days) and the range (30–1095), with a guidance key pointing to the per-organization setting.

## API Contracts

All routes:
- export `openApi` and per-method `metadata`;
- validate inputs with zod schemas in `sales/data/validators.ts` (or `directory/data/validators.ts`);
- return errors as `{ error: string }` with translated messages.

The "not found" message is identical for unknown, foreign-tenant and wrong-token cases.

**Shared rules for the anonymous tracking routes:**
- **Cross-site check:** `isCrossSiteBrowserRequest` from `@open-mercato/shared/lib/url`. It accepts `Sec-Fetch-Site: same-origin` and host-matched origins, so it works on portal custom domains (precedent: portal login).
- **Rate limits:** `readEndpointRateLimitConfig` + `checkRateLimit`. `getClientIp` returns `null` unless `RATE_LIMIT_TRUST_PROXY_DEPTH > 0`, and the existing pattern then falls back to the shared key `global`. These routes **never use that fallback**:
  - start and the public objection route: a token that resolves to no quote is limited only by a per-known-IP ceiling `SALES_QUOTE_VIEW_UNKNOWN_TOKEN_IP` (20/min; skipped when the IP is unknown, unlike the accept route, which falls back to the shared `global` key). Without `RATE_LIMIT_TRUST_PROXY_DEPTH`, unknown-token requests are therefore unlimited; each costs one indexed lookup, the same exposure as today's unlimited `GET public/[token]`. Listed as a residual risk. A resolved quote is keyed by its **quote id**, so a caller cannot pick fresh buckets;
  - start: `SALES_QUOTE_VIEW_START` per resolved quote id (quote id on the portal), plus `SALES_QUOTE_VIEW_START_IP` only when the IP is known;
  - objection routes and `discard`: `SALES_QUOTE_VIEW_OBJECTION`, 20/min per resolved quote id (for `discard`, the visit's quote; an unknown `viewId` falls under `SALES_QUOTE_VIEW_PULSE_IP` instead), no IP key. They are idempotent and serialized by the advisory lock, so a visitor's objection cannot be blocked by traffic on other quotes;
  - pulse: keyed by `viewId`, plus the per-IP ceiling only when the IP is known.
  - **Degraded limiter:** `checkRateLimit` fails open by default. Pulse stays fail-open (bounded by the age merge and the visit cap). Start and the objection routes call it with `failClosed`, answering `503`, which the hook already handles (start: not recorded; objection: retry message).
  - On `429`, the hook keeps its counters and retries pulses and start on the next interval; for an objection it shows the same retry message as for `503`.
- **Body size:** ≤ 8 KB in Phases 1–4, ≤ 32 KB in Phase 5. A declared `Content-Length` above the limit gets `413` before reading. Otherwise the body stream is read with a byte counter that aborts at the limit (`413`), and only then parsed and validated with zod. A body without `Content-Length` (chunked) is handled by the same counter.
- **Headers:** `Cache-Control: no-store`.
- **Request cost:** one request container, `getAuthFromRequest` at most once (start only), and no `em.fork()` unless a transaction needs it.

### Phase 1

#### `GET /api/sales/quotes/public/[token]` (changed, additive)
- The response gains:
```ts
viewTracking: { mode: 'off' | 'notice' | 'consent', controllerName: string, privacyPolicyUrl: string | null, retentionDays: number, objected: boolean }
```
  - `controllerName` is the quote organization's name (read from `directory` as in Phase 2), so the notice can name the controller before Phase 2 ships.
  - `privacyPolicyUrl` comes from the quote customer settings.
  - `objected` is true when a public-link objection exists for the quote; the page then shows the "objected" confirmation and never starts the tracker.
  - When `mode` is `off`, the other fields are still returned but unused.
- It reports `off` when the setting is off or the request is classified `own`.
- It stays free of side effects.
- **Cost:** today's quote-by-token read plus 2 statements: one query that reads the settings row and the objection flag together (`LEFT JOIN … EXISTS`), and the organization name. When the request carries a staff session cookie, the `own` check adds the auth and organization-scope resolution.

#### `POST /api/sales/quote-views` (new): start a public-link visit
- `metadata: { POST: { requireAuth: false } }`. Rate limit `SALES_QUOTE_VIEW_START` (10/min per quote, block 60 s) and `SALES_QUOTE_VIEW_START_IP` (30/min per known IP).
- **Request:** `{ token: uuid, activeSeconds: int ≥ 0, tabSeconds: int ≥ 0, maxScrollPercent: int 0..100, consent?: true, printed?: true, webdriver?: boolean }`. `printed` carries a print that happened before the visit row existed (the hook buffers it), so `printed_at` is set at insert. The schema clamps rather than rejects: both counters are `z.number().int().min(0).transform(v => Math.min(v, 3600))`, so a long-open tab is not rejected; the insert then applies `tab = LEAST(tab, 3600)` and `active = LEAST(active, tab)` (§ Duration measurement).
- **Flow:**
  - Resolve the token to a quote via `hashAuthToken` + `findOneWithDecryption` (unique index).
  - `isForeignTenantActor` → 404.
  - Classify (§ Visitor classification).
- **`204`, nothing recorded,** when any of these hold:
  - the classification is not human;
  - the mode is `off`;
  - the mode is `consent` and the body lacks `consent: true`;
  - a public-link objection exists for the quote;
  - the quote is deleted or has `sentAt = null`;
  - the cap is reached.
- **Otherwise:**
  - Insert one row (`channel: 'public_link'`, `recording_mode` = the mode) with `started_at` backdated and counters clamped as in § Duration measurement.
  - Emit `sales.quote.viewed`.
  - Maybe enqueue a purge (as on the `204` outcomes above, § Privacy › Retention).
  - Respond `201 { viewId, secret, pulseSeconds: 10 }`.
- **Write path:** in one transaction, `withAdvisoryXactLock` (`@open-mercato/shared/lib/db/advisoryLock`) with key `sales_quote_view:<quoteId>` (the helper requires `<namespace>:<parts>`) and `waitDeadlineMs: 2000` serializes starts of one quote. Inside it, on the helper's `txEm` only (no `getConnection().execute`, as its contract requires), the objection check and the cap count run, and the row is created with `em.create` + flush (encrypting `viewer_label` on the portal). The lock makes the cap exact. `sales.quote.viewed` is emitted and the purge is enqueued **after** the helper returns; nothing is emitted on `AdvisoryLockUnavailableError`, including `commit_unknown`.
- **Lock unavailable:** `AdvisoryLockUnavailableError` answers `204` (not recorded), logged at `info`. With reason `commit_unknown` a row may have been committed whose secret the client never received; it stays at its start counters (no pulse can authenticate) and ages out under retention, which is harmless.
- **Cost:** 4 statements: quote by token; settings by org; objection-and-count check; insert. Plus the advisory lock and the purge-slot claim (one conditional update on every resolved outcome, `204` included; it rarely matches). When the request carries a staff session cookie, the `own` check adds the auth and organization-scope resolution (`directory/utils/organizationScope.ts`).

#### `POST /api/sales/quote-views/objections` (new): object before any visit exists
- `requireAuth: false`, same cross-site rule. Rate limit `SALES_QUOTE_VIEW_OBJECTION` (per quote, no IP key).
- **Request:** `{ token: uuid }`. Resolves the quote as start does, inserts a public-link objection (`ON CONFLICT DO NOTHING`), and deletes open visits of the quote exactly as a public-link `discard` does (public-link visits and, because a public-link objection also stops portal recording, the quote's portal visits seen in the last 30 min), so another tab that already started stops too. Before writing, it takes the same per-quote `withAdvisoryXactLock` as start, so a concurrent start either commits first (and its row is deleted here) or waits and then sees the objection.
- **Response:** `204` when stored. An unknown token (never valid, nulled because the quote was edited back to draft, or rotated by a re-send) answers `404`, so the visitor is never told an objection was saved when nothing was stored; `GET public/[token]` already reveals token validity, so this adds no oracle. The notice then shows "This link is no longer valid; nothing is recorded through it." Lock key and deadline as start, all statements on `txEm`. On `AdvisoryLockUnavailableError` it answers `503` with a translated "Your choice may not have been saved, please try again" (with reason `commit_unknown` the writes may or may not have committed; retrying is safe because the insert is `ON CONFLICT DO NOTHING` and the delete is a predicate). The visitor is never told an objection was saved when that is not certain.

#### `POST /api/sales/quote-views/[viewId]/pulse` (new): public and portal
- `requireAuth: false`. Rate limit `SALES_QUOTE_VIEW_PULSE` keyed by `viewId` (12/min, enough for one pulse per 10 s with retries), plus a per-IP ceiling `SALES_QUOTE_VIEW_PULSE_IP` (600/min), applied only when the client IP is known (never the shared fallback key), so viewers behind one NAT are throttled only at that generous ceiling.
- **Request:** `{ secret: string(43), activeSeconds: int 0..86400, tabSeconds: int 0..86400, maxScrollPercent: int 0..100, printed?: true }`. There is no `final` flag: a final pulse is an ordinary pulse sent with `keepalive`, and the server needs no different handling. Phase 5 adds `sections?: Array<{ anchor, position, seconds }>` (≤ 300).
- **Behaviour:** one parameterized `UPDATE sales_quote_views v … FROM sales_quote_customer_settings s` (Kysely query builder, no interpolation) with this WHERE clause:
  - `v.id = :viewId AND v.secret_hash = :hash`
  - `s.tenant_id = v.tenant_id AND s.organization_id = v.organization_id`
  - `s.tracking_mode <> 'off'`
  - `(v.recording_mode = 'consent' OR s.tracking_mode = 'notice')`: after an admin switches `notice` → `consent`, visits recorded without consent stop accumulating
  - for portal visits, also `NOT EXISTS` a `public_link` objection on `v.quote_id`
  - `NOT EXISTS` an objection matching `o.quote_id = v.quote_id AND o.channel = v.channel AND o.customer_user_id IS NOT DISTINCT FROM v.customer_user_id`: an objection made in another tab stops this tab's visit too
  - the age and expiry predicates
  It applies the merge from § Duration measurement and sets `printed_at = COALESCE(printed_at, now())` when `printed`, and `last_active_at = now()` when the merged `active_seconds` is greater than the old value (same repeated-expression rule as `tab`).
- **Response:** `200 { accepted: boolean }`. A wrong id/secret pair yields `{ accepted: false }`, with no oracle about which part was wrong.

#### `POST /api/sales/quote-views/[viewId]/discard` (new): visitor objection
- `requireAuth: false`. The visit is looked up by id first. A known id is rate-limited by `SALES_QUOTE_VIEW_OBJECTION` keyed by the visit's quote id. An unknown id answers `404` and is limited only by `SALES_QUOTE_VIEW_PULSE_IP` when the client IP is known (see the unknown-token risk entry). Body `{ secret }`.
- When the id and secret match, in one transaction, under the per-quote advisory lock (as start, `waitDeadlineMs: 2000`, all statements on `txEm`): insert the objection for the visit's quote, channel and `customer_user_id` (`ON CONFLICT DO NOTHING`), then delete every visit of that quote and channel (and, on the portal, that portal user) whose `last_pulse_at` is within the last 30 min, which covers other open tabs. A public-link discard also deletes the quote's portal visits in that window, since its objection stops portal recording too (§ Objections). Older, closed visits stay until staff erasure or retention. An unknown or malformed `viewId` answers `404` (the hook then falls back to the objection route); a known id with a wrong secret answers `204` and writes nothing. Otherwise `204` on success. On `AdvisoryLockUnavailableError` it answers `503` with a translated "Your choice may not have been saved, please try again": with reason `commit_unknown` the writes may or may not have committed, and retrying is safe because the objection insert is `ON CONFLICT DO NOTHING` and the delete is a predicate.

#### `GET /api/sales/quote-views` (new): backoffice
- `metadata: { GET: { requireAuth: true, requireFeatures: ['sales.quote_views.view'] } }`. In addition, the route checks `sales.quotes.view` for `documentKind=quote` or `sales.orders.view` for `order`, using the wildcard-aware RBAC helper.
- **Query:** `{ documentKind: 'quote' | 'order', documentId: uuid, page: int ≥1 = 1, pageSize: int 1..100 = 20 }`. Alternative access-request form (Art. 15): `{ customerUserId: uuid, page, pageSize }` without `documentKind`/`documentId` (zod `union` of the two shapes), which requires `sales.quote_views.manage` plus `sales.quotes.view` and `sales.orders.view`, is scoped to the selected organization, returns that portal user's rows across documents with their `quote_id`/`order_id`, and omits the KPI aggregates.
- **Scope:**
  - As the sibling `document-history` tab route does (`sales/api/document-history/route.ts`): `resolveOrganizationScopeForRequest` then `resolveOrganizationScopeFilter`. The document is loaded by id within the tenant and the allowed organizations (all of them under "All organizations"); otherwise 404.
  - Visit rows are then queried with the tenant and the **document's own** `organization_id`.
  - Rows match `quote_id = :id` for a quote, or `quote_id = :id OR order_id = :id` for an order.
- **Response:**
```ts
{
  trackingMode: 'off' | 'notice' | 'consent',
  summary: { visitCount: number, firstViewedAt: string | null, lastViewedAt: string | null,
             totalActiveSeconds: number, totalTabSeconds: number, maxScrollPercent: number,
             printedCount: number, viewingNow: boolean,     // viewingNow: last_active_at within 40 s
             objectionCount: number },                      // stored objections for the quote (0 for orders)
  items: Array<{ id: string, channel: 'public_link' | 'portal', startedAt: string, lastPulseAt: string,
                 activeSeconds: number, tabSeconds: number, maxScrollPercent: number,
                 printedAt: string | null, viewerLabel: string | null }>,
  total: number, page: number, pageSize: number
}
```
- **Cost:** 5 statements: document scope check, settings, aggregate, objection count, page. Plus an occasional purge-slot update. No cache (D8).

#### `DELETE /api/sales/quote-views` (new): staff erasure
- `metadata: { DELETE: { requireAuth: true, requireFeatures: ['sales.quote_views.manage'] } }`. In addition, the handler requires `sales.quotes.manage` for `documentKind=quote` or `sales.orders.manage` for `order` (wildcard-aware): erasure is a write on the document's data. Both features are needed, so a default `employee` (who holds `sales.quotes.manage` but not `sales.quote_views.manage`) gets `403`.
- **Query:** `{ documentKind, documentId }`, the same scope rules as GET.
- **Flow:** `runRouteMutationGuards` (resource `sales.quote` or `sales.order`, operation `update`, the document id), then delete the visits (and, for Phase 5, their sections by cascade) in one transaction (objections stay, § SalesQuoteViewObjection), then write the audit entry (§ Commands & Events).
- **Response:** `200 { deletedVisits: number }`.

#### `DELETE /api/sales/quote-views/objections` (new): allow recording again
- Same metadata and handler checks as the erasure route, `documentKind=quote` only.
- Deletes the quote's objections. Response `200 { deletedObjections: number }`.

#### `GET | PUT /api/sales/settings/quote-customer` (new)
- `GET` requires `sales.settings.manage`, matching the `/backend/config/sales` page guard. `PUT` changes to `trackingMode`, `retentionDays` or `privacyPolicyUrl` additionally require `sales.quote_views.manage` (checked in the handler against the stored values; a change without it answers `403`): switching recording on, changing retention or the privacy link is the controller's decision. `portalLinksEnabled` is an email-routing choice and needs only `sales.settings.manage`. Without `sales.quote_views.manage`, the tracking fields render read-only with a hint.
- **Organization:** `resolveSingleOrganizationIdOrDeny`, as the sibling `api/settings/order-editing` and `api/settings/document-numbers` routes do. Under "All organizations" without a concrete organization the route answers `400`.
- **Response:** `{ trackingMode, retentionDays, privacyPolicyUrl, portalLinksEnabled, updatedAt: string | null, documentLogo: { qualifies: boolean } }`. Without a row, the defaults with `updatedAt: null`. `documentLogo.qualifies` is `resolveDocumentLogoUrl(em, organizationId) !== null`, computed server-side so a user with only `sales.settings.manage` needs no `directory` feature (read-only, not part of the PUT body).
- **`PUT` body:** `{ trackingMode: enum, retentionDays: int 30..1095, privacyPolicyUrl: https URL ≤ 2048 | null, portalLinksEnabled?: boolean }`. Phases 1–3 reject `portalLinksEnabled: true` with a validation error, because nothing would use it yet; Phase 4 lifts that. An omitted `portalLinksEnabled` keeps the stored value.
- **`PUT` flow:**
  - `runRouteMutationGuards` (resource `sales.settings`, operation `update`), merging `modifiedPayload`.
  - Execute `sales.settings.quote_customer.save` through the command bus, sending the optimistic-lock header value.
  - Register the system retention schedule (idempotent, soft-optional).
  - Always enqueue one purge job for the organization (retention may have shortened); this bypasses the 24 h slot.
  - Run the `afterSuccess` callbacks, catching and logging failures.
  - A version conflict answers `409`.

### Phase 2

#### `GET /api/sales/quotes/public/[token]` (changed, additive)
The response gains:
```ts
seller: { name: string, logoUrl: string | null, logoPreserveAspectRatio: boolean }
```
`logoUrl` resolution:
1. *(Q3 follow-up, not in PR 1)* `/api/directory/organization-logos/{assetId}` for the organization's current document logo asset (`is_current`), when one exists.
2. Otherwise `Organization.logoUrl` when it is an absolute `https:` URL whose path is not `/api/attachments/…` (an attachment URL stays private even when absolute). Such an external logo is fetched by the visitor's browser from that host on every view, independently of tracking; once the Q3 follow-up ships, the branding help text recommends uploading a document logo instead.
3. Otherwise `null`.

Private attachment URLs and plain `http:` URLs are never exposed publicly.

#### `POST /api/directory/organization-branding/document-logo` (deferred, Q3 follow-up, `directory`)
- `requireAuth: true`, `requireFeatures: ['directory.organizations.manage']`. A concrete selected organization is required.
- **Multipart `file`:**
  - PNG/JPEG/WebP only, checked by magic bytes. No SVG.
  - ≤ 256 KB, ≤ 2048 px per side.
  - Uses the image-safety helpers from `attachments/lib/imageSafety.ts`, as `forms/api/[id]/theme-logo` does.
- **Flow:**
  - Runs `runRouteMutationGuards` (resource `directory.organization`, operation `update`).
  - In **one transaction**: inserts the `OrganizationLogoAsset` row and executes `directory.organization.document_logo.set` with that transaction. A `409` from the command rolls the insert back, so a lost race leaves no stray asset.
  - Runs garbage collection, which also deletes never-current assets (`is_current = false`, `superseded_at` null) older than 1 day as a safety net.
- **Response:** `{ assetId, url }`.
- `DELETE` on the same path clears the current logo through the same command.
- **Concurrency.** Upload and `DELETE` take `expectedCurrentAssetId` (form field / query, `null` when none). The command answers `409` with the standard optimistic-lock conflict body (the shape `extractOptimisticLockConflict` parses) when the current asset differs, surfaced with `surfaceRecordConflict`.

#### `GET /api/directory/organization-logos/[assetId]` (deferred, Q3 follow-up, `directory`)
- `requireAuth: false`. Answers 404 unless the asset has `is_current = true`.
- **Response:** the bytes, with these headers:
  - `Content-Type` from the stored, sniffed type;
  - `X-Content-Type-Options: nosniff`;
  - no route-level CSP: `apps/mercato/next.config.ts` replaces handler CSPs with the global one, and raster-only types plus `nosniff` keep the risk low;
  - `Cache-Control: public, no-cache` and an `ETag` of the stored `sha256`; `If-None-Match` answers `304`. Browsers revalidate on each view, so a removed or replaced logo disappears immediately at the cost of one small conditional request.
- Rate limit `DIRECTORY_ORG_LOGO_READ` (300/min per known IP) through `readEndpointRateLimitConfig`, applied **only when the client IP is known**, never with the shared `global` fallback key, which would let one busy install hide every organization's logo. A per-asset ceiling `DIRECTORY_ORG_LOGO_READ_ASSET` (6000/min per asset id) bounds abuse when the IP is unknown. Each request is one primary-key read, and most answer `304`.
- Asset ids are random UUIDs. Logos are public brand assets.

#### `GET /api/directory/organization-branding/document-logo` (deferred, Q3 follow-up, `directory`)
- `requireAuth: true`, `requireFeatures: ['directory.organizations.view']`. Returns `{ assetId, url, contentType, width, height } | null` for the branding page.

#### Pulse `printed` flag
Phase 2 starts sending `printed: true` from the `beforeprint` listener. The flag fires for the "Save as PDF" button and for Ctrl/Cmd+P.

### Phase 3 (portal)

**Rules for all portal routes:**
- **Auth:** `metadata: { <METHOD>: { requireAuth: false } }`. The customer is authenticated with `resolveCustomerAuthFromRequestDetailed` (`customer_accounts/lib/customerAuth.ts`); `status: 'unauthenticated'` answers `401` and `status: 'error'` (session validation failed) answers `503`. Features are then checked with `requireCustomerFeature(auth, [...], customerRbacService)`. Without a customer session the route answers `401`; without the feature, `403`.
- **Cross-site check:** POSTs use `isCrossSiteBrowserRequest`.
- **Query filters:**
  - `tenant_id = auth.tenantId`
  - `organization_id = auth.orgId`
  - `deleted_at IS NULL`
  - `sent_at IS NOT NULL`
  - the portal quote visibility predicate below.
- **Execution context:** `runWithDatabaseExecutionContext({ kind: 'tenant', source: 'portal', tenantId: auth.tenantId, operation: '<route-id>' }, …)` (precedent: `warranty_claims/api/portal/claims/route.ts`).

#### Portal quote visibility

`sales/lib/portalQuoteVisibility.ts#buildPortalQuoteFilter(em, viewer, container)` returns the filter every portal quote route and `resolveQuotePortalLink` use. Its input is explicit: `type PortalQuoteViewer = { tenantId: string; orgId: string; customerUserId: string; personEntityId: string | null; customerEntityId: string | null; email: string | null; displayName: string | null }`. Portal routes build it with `resolvePortalQuoteViewer(container, auth)`, which takes the ids from `auth` (re-derived from the database by `customerAuth`) and the email and display name from `customerUserService.findById(auth.sub, auth.tenantId, auth.orgId)` (decrypted, resolved with `tryResolve`), never from the JWT payload, whose `email`/`displayName` can be stale. If the service is absent or returns nothing, `email` is null and that branch is dropped. The send-time resolver passes the matched `CustomerUser`'s decrypted values directly. In the predicates below, `auth.*` means the corresponding `viewer` field. A quote is *addressed to* the portal user when either holds:
- **Person customer:** `quote.customer_entity_id = auth.personEntityId`.
- **Company customer with this contact:** `quote.customer_entity_id = auth.customerEntityId` **and** `quote.customer_contact_id = P`, where `P` is the `CustomerPersonProfile` id of `auth.personEntityId`. `quote.customerContactId` stores a person *profile* id, not an entity id (`customers/services/customerReferenceReader.ts`). `P` comes from the new read-only reader method `resolvePersonProfileIdForEntity` (§ Module coupling), with tenant and organization scope.
- **Company customer, sent to this user:** `quote.customer_entity_id = auth.customerEntityId` **and** `quote.sent_to_email_hash IN lookupHashCandidates(viewer.email)`. The backoffice quote form has no contact picker (only API, AI and seed input set `customerContactId`), so for a typical B2B quote this branch is what makes it visible: the send route addresses the email with `resolveQuoteEmail` (`metadata.customerEmail`, the explicit "Send to" from #8459, then the snapshot contact, then the customer's primary email) and, from Phase 3, stores `hashForLookup(<that email>)` on the quote (§ Data Models). The portal user's email is read from the decrypted `CustomerUser`; `lookupHashCandidates` tolerates legacy hash variants as `customerUserService.findByEmail` does.

Null ids drop their branch. With no branch left, lists are empty and detail answers 404.

Colleagues at the same company do not see each other's quotes. A company quote with no contact that was sent before Phase 3 has no `sent_to_email_hash` and stays hidden until it is sent again; `UPGRADE_NOTES.md` says so. This is deliberately narrower than "all quotes of my company" (Q9). When spec 9's `buildOrderVisibilityFilter` exists, the function ORs its quote scope into the filter. It never widens beyond what that policy grants.

#### Shared acceptance: `acceptSentQuote`

`sales/lib/quoteAcceptance.ts` exports:

```ts
type QuoteLocator = { kind: 'token'; tokenHash: string } | { kind: 'portal'; quoteId: string; auth: CustomerAuthContext }
type AcceptScope = { tenantId: string | null; organizationId?: string }
acceptSentQuote(trx: EntityManager, locator: QuoteLocator, scope: AcceptScope, deps: { commandBus: CommandBus; container: AppContainer; request: Request })
  : Promise<{ quote: SalesQuote; orderId: string }>
finishQuoteAcceptance(container: AppContainer, accepted: { quote: SalesQuote; orderId: string }): Promise<{ orderId: string; orderNumber: string }>
```

- **The caller opens the transaction** (`em.transactional`) and passes `trx`. The helper loads the quote with `PESSIMISTIC_WRITE` by token hash or id (`deletedAt: null`), applies the tenant scope only when `scope.tenantId` is non-null (exactly as today's `tenantScope`: anonymous callers and tenant-less API keys stay unscoped by token; `null` is allowed only for `kind: 'token'`, the portal path always passes the customer's tenant) and, for `portal`, re-evaluates `buildPortalQuoteFilter` under the lock (a miss is the same 404 as an unknown quote). It then runs today's steps from `api/quotes/accept/route.ts`: reject when `validUntil` is past (400 `expired`) or the status is not `sent` (400 `invalidStatus`), flip the status to `confirmed`, and execute `sales.quotes.convert_to_order` with `transactionalEm: trx`. Errors keep today's codes and messages.
- **After commit**, both callers call `finishQuoteAcceptance`, which does what the public route does today after its transaction: it reads the order number and sends the `ADMIN_EMAIL` notification (failures logged, never surfaced).
- **Outside, in each caller:** the public route keeps `validateSameOriginMutationRequest`, its rate limit and `resolveEffectiveTenantId`. The portal route uses `isCrossSiteBrowserRequest`, its own rate limit and customer auth. The helper performs no origin check, so neither caller's rules change.
- The public route's HTTP contract is unchanged (TC-SALES-039 guards it); only the convert action log gains `payload.acceptance` (below).
- **Actor.** The public path keeps `auth: null` in the command context. The portal path also passes `auth: null` (the command runtime expects staff auth) and identifies the customer user through an additive optional convert-command input `acceptance?: { via: 'public_link' | 'portal'; customerUserId?: string }`. The field is added to `quoteConvertToOrderSchema` (optional, so existing callers are unaffected; otherwise zod would strip it). The command's `buildLog` copies it into its returned `payload.acceptance`, next to the existing `payload.undo` (unchanged); the command bus persists that payload under the log's `commandPayload` envelope, so readers use the existing unwrapping helper. The public path passes `{ via: 'public_link' }`. Only `acceptSentQuote` sets `acceptance`; the staff convert route keeps parsing its own `convertSchema` without that field, so staff callers cannot record a portal acceptance (unit test on the staff route).

| Route | Feature | Contract |
|---|---|---|
| `GET /api/sales/portal/quotes` | `portal.quotes.view` | Query `page`, `pageSize ≤ 50`. Items: `{ id, quoteNumber, status, sentAt, validUntil, grandTotalGrossAmount, currencyCode, isExpired }`, ordered by `sent_at desc` |
| `GET /api/sales/portal/quotes/[id]` | `portal.quotes.view` | Same body as the public route (`serializePublicQuote`, extracted to `sales/lib/publicQuoteSerializer.ts`) plus `{ id, canAccept }` and the same `viewTracking` block as the public route, with `objected` evaluated for this portal user (true for their own portal objection or any public-link objection on the quote). `canAccept` = `status === 'sent'`, not expired, and the user has `portal.quotes.accept` |
| `POST /api/sales/portal/quotes/[id]/accept` | `portal.quotes.accept` | Cross-site check and rate limit `SALES_QUOTES_PORTAL_ACCEPT`. Runs **no** route mutation guards, for parity with the public accept, which runs none today. `runRouteMutationGuards` resolves staff features for `auth.userId` (`shared/src/lib/crud/route-mutation-guard.ts`), and the enterprise record-lock guard would compare a customer-user id with a seller's lock, which would block portal acceptance but not public acceptance (D7). Opens a transaction and calls `acceptSentQuote(trx, { kind: 'portal', quoteId, auth }, { tenantId: auth.tenantId, organizationId: auth.orgId }, …)`, then `finishQuoteAcceptance`. Response `{ orderId, orderNumber }`. Errors are identical to the public accept |
| `POST /api/sales/portal/quotes/[id]/views` | `portal.quotes.view` | Start with the same body (minus `token`) and response as the public start. Sets `channel: 'portal'`, `customer_user_id = auth.sub`, `viewer_label` = `viewer.displayName` (read from the database), and `viewer_person_entity_id = auth.personEntityId`. Rate limit `SALES_QUOTE_VIEW_START` keyed by the quote id, as the public start. Classification: `bot` checks apply; `own` does not. Same gates as the public start, with the objection looked up for `(quote, 'portal', auth.sub)` **or any `public_link` objection on the quote** (the public link's addressee is the same person the portal routing targets, § Viewer identity), and `recording_mode` stored |
| `POST /api/sales/portal/quotes/[id]/objections` | `portal.quotes.view` | Stores a portal objection for `(quote, auth.sub)` and deletes that user's open portal visits of the quote, as `discard` does. Same per-quote advisory lock and the `SALES_QUOTE_VIEW_OBJECTION` limit keyed by the quote id. `404` for a quote the user cannot see; otherwise `204` on success. On `AdvisoryLockUnavailableError` it answers `503` with a translated "Your choice may not have been saved, please try again": with reason `commit_unknown` the writes may or may not have committed, and retrying is safe because the objection insert is `ON CONFLICT DO NOTHING` and the delete is a predicate. |

Pulses and discards use the Phase 1 routes with the per-visit secret. A portal `discard` stores the objection for that portal user only.

**New portal feature `portal.quotes.accept`:**
- Declared in `sales/setup.ts` `defaultCustomerRoleFeatures: { buyer: ['portal.quotes.accept'] }`. `portal_admin` already holds `portal.*`.
- Its label is added to the `PORTAL_FEATURES` list in `customer_accounts/backend/customer_accounts/roles/[id]/page.tsx` (precedent: `portal.tasks.*`).
- Existing tenants run `yarn mercato customer_accounts sync-customer-role-acls`.

### Phase 4

#### `POST /api/sales/quotes/send` (changed, additive)
- After commit, `resolveQuotePortalLink({ container, quote, recipientEmail })` returns `{ url }` or `null` (Q6). `null` means the existing `${APP_URL}/quote/{token}` link.
  - It first reads `portal_links_enabled` from the organization's quote customer settings; `false` or no row returns `null` without resolving any portal service, so default behaviour is identical to today.
  - It checks "addressed to" with the same `buildPortalQuoteFilter` the portal routes use, so a routed link always opens for its recipient. At send time there is no portal session, so it builds the `PortalQuoteViewer` (ids, decrypted email and display name) from the matched `CustomerUser` row, so the `sent_to_email_hash` branch is evaluated exactly as on the portal.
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

#### Settings (changed)
- `PUT /api/sales/settings/quote-customer` accepts `portalLinksEnabled: true`. The settings section shows a "Send portal links to customers with a portal account" switch, with help text naming the Q6 conditions.

### Phase 5

#### `GET /api/sales/quotes/public/[token]` and `GET /api/sales/portal/quotes/[id]` (changed, additive)
- Each entry in `lines[]` gains `id` (the `SalesQuoteLine` id). `QuoteDocumentView` uses it for the `line:<id>` anchors. It is an opaque UUID of a line the holder can already see.

#### Pulse `sections`
- As specified on the pulse route. The list route gains `?include=attention`, which adds `attention: Array<{ anchor, label, seconds, readVisits }>` aggregated over the document's visits.

## Internationalization (i18n)

New keys, for all locales `sales` ships. `en` is authoritative; the other locales are translated in the same PR.
- **`sales.quotes.views.*`:**
  - tab label;
  - KPI titles (`visits`, `totalActive`, `firstViewed`, `lastViewed`, `scrollDepth`, `printOpened` "Print opened"), `viewingNow`;
  - column headers;
  - channel labels: `channel.publicLink` "Link", `channel.portal` "Customer portal";
  - `anonymousViewer` "Someone with the link";
  - empty states: `notSent`, `noViews` ("No recorded views yet"), `trackingOff`;
  - `accuracyHint`.
- **`sales.quotes.public.tracking.*`:** first-layer bar text with `{organization}`, the portal suffix, `details`, the Details dialog title and full text with `{organization}` and `{retentionDays}`, `footerOn`, `footerOff`, `change`, `acknowledge` (OK), `objectedFooter`, `askToRecordAgain`, `linkInvalid` ("This link is no longer valid; nothing is recorded through it."), portal account-link sentence, privacy-policy link label, `allow`, `deny`, `stopRecording`, `object`, `objected`, `refusalNotRemembered`, `printValidUntil`.
- **Module manifest:** `sales.optionalRequires.{customer_accounts,portal,scheduler}` (precedent: `auth/i18n/en.json`).
- **Errors and settings:** `sales.quotes.public.tracking.choiceNotSaved` ("Your choice may not have been saved, please try again"), `sales.settings.quoteCustomer.errors.*` (validation, `forbiddenTrackingChange`), and the retention provider descriptor keys `sales.databaseUsage.quoteViews.{summary,rules.retentionDays.label,rules.retentionDays.value,guidance.*}` required by `shared/src/lib/db/retentionProvider.ts`.
- **Erasure and objections:** `sales.quotes.views.erase` (button, confirmation, success), `sales.quotes.views.objectionsStored`, `sales.quotes.views.allowAgain`.
- **Logo undo (Q3 follow-up):** `directory.branding.documentLogo.errors.assetGone`.
- **Document:** `sales.quotes.public.saveAsPdf`, `sales.quotes.public.preparedBy`.
- **`sales.settings.quoteCustomer.*`:** section title, mode labels and help text, retention label/help, controller-responsibility hint, disable hint, privacy-policy URL label/help/error, `logoHint`, `logoQualifies`, `logoNotQualifies` ("Quotes show your organization logo only when it is set in Branding as a public https:// URL. An uploaded logo file stays private and is not shown to customers."), portal-links switch and help (Phase 4).
- **Email:** `sales.quotes.email.ctaPortal`, `sales.quotes.email.signInHint`, `sales.quotes.send.sentViaPortal`.
- **`sales.portal.quotes.*`:** nav label, titles, list columns, empty state, accept button and confirmation.
- **Portal feature label:** `customer_accounts.admin.portalFeatures.quotes.accept(.description)`.
- **`directory.branding.documentLogo.*` (Q3 follow-up):** section title, help ("Shown on quotes your customers open. Publicly readable."), errors.
- **Phase 5:** `sales.quotes.views.attention.*`.

Dates use `formatDateTime` / `formatRelativeTime` from `@open-mercato/shared/lib/time`. Durations use a new `formatDurationSeconds(seconds, locale)` added to the same file (named to avoid the existing minute-based `formatDuration` helpers in `ui/src/primitives/time-picker.tsx` and `staff/lib/time-tracking/duration.ts`) (built on `Intl.NumberFormat` unit formatting, with a unit test), because no shared duration formatter exists yet.

## UI/UX

### Sales configuration (Phase 1)
- From PR 1 the section shows the `logoHint` (Q3): customer documents show the organization logo only when it is a public `https:` URL; it also shows whether the current organization's logo qualifies (`documentLogo.qualifies` from the settings GET; keys `logoQualifies` / `logoNotQualifies`).
- A "Quote customer experience" section on `/backend/config/sales`, next to `OrderEditingSettings`, built with `CrudForm` against `/api/sales/settings/quote-customer`. It has its own `updatedAt`, so saving it never conflicts with the other sections.
  - `initialValues.updatedAt` drives the optimistic-lock header. Conflicts go through `surfaceRecordConflict`.
- **Fields:**
  - A `select` field "Off / Notice with objection / Ask for consent first" (CrudForm has no radio type), with help text per option.
  - An optional URL field "Your privacy policy (https)".
  - A number field "Keep view data for (days)".
- An `<Alert status="information">` explains controller responsibility and that switching off keeps existing data until retention removes it.
- The page already requires `sales.settings.manage`.

### Backoffice "Customer views" tab (Phase 1)
- **Registration.** Widget `sales.injection.quote-views` (`widget.ts` + `widget.client.tsx`), registered in `sales/widgets/injection-table.ts` on:
  - `sales.document.detail.quote:tabs`
  - `sales.document.detail.order:tabs`
  with `kind: 'tab'`, `groupLabel: 'sales.quotes.views.tabLabel'`, priority 40. Gated by `sales.quote_views.view`.
- **KPIs.** A `KpiCard` row for the numeric values (`value: number`): visits, total active time (`formatValue` → `formatDurationSeconds`; `footer`: total tab time), deepest scroll, print opened. First and last viewed are timestamps, so they render beside the row as a small definition list formatted with `formatDateTime`. A `<StatusBadge>` "Viewing now" uses the success status variant.
- **Visits table.** `<DataTable extensionTableId="sales.quote_views">` (no `entityId`: visits have no custom fields) with columns Started, Active time, Tab time, Scroll, Printed, Channel, Viewer. Page size 20.
- **States.**
  - `<LoadingMessage>` while loading, `<ErrorMessage>` on errors.
  - `<TabEmptyState>` for "not sent yet" and "no views yet".
  - `<Alert status="information">` "View tracking is off", with a link to the configuration page for users who have `sales.settings.manage`.
- **Accuracy hint.** An `Info` icon button (lucide, with `aria-label`) shows the accuracy hint.
- **Erasure.** For users with `sales.quote_views.manage`, a "Delete view data" action opens a confirmation through `useConfirmDialog()` (`Cmd/Ctrl+Enter` confirms, `Escape` cancels) and calls `DELETE /api/sales/quote-views`. It runs through `useGuardedMutation(...).runMutation(...)`.
- **Objections.** When `objectionCount > 0`, an `<Alert status="information">` says the customer objected to recording, with an "Allow recording again" action for users with `sales.quote_views.manage` (same dialog and guarded-mutation rules; the dialog states that this should follow the customer's request).
- **Refresh.**
  - The tab refetches when it is opened and on window focus.
  - While the page is visible and `viewingNow` is true, it polls every 20 s.
  - It stops polling once `viewingNow` turns false.
  - Each request carries a sequence number; a response older than the last applied one is discarded, so a slow poll cannot overwrite newer data.
  - No browser event broadcast is used (§ Commands & Events).

### Public quote page (Phases 1–2)
- **Phase 1 notice.** When `viewTracking.mode` is not `off`, a compact bar fixed to the bottom of the viewport (neutral surface tokens, not a status alert) shows the first layer and a **Details** link opening a `Dialog` with the second layer (§ Privacy › Transparency); `Escape` closes the dialog. Before a decision the Details dialog has no `Cmd/Ctrl+Enter` action, so the shortcut cannot favour Allow over Don't allow; in the post-decision dialog `Cmd/Ctrl+Enter` runs its single action (Stop recording, Don't record, or Allow). The `Dialog` primitive does not provide the shortcut, so the component adds it. After a decision the bar collapses into the fixed line (§ Privacy › Transparency). The bar, the fixed line and the action row render outside `[data-quote-document]` (the dialog portals to `body`), so the print rules hide them.
  - In `consent` mode it has the buttons **Allow** and **Don't allow**. After Allow, **Stop recording** is in the footer line's dialog (§ Privacy › Withdrawal).
  - In `notice` mode it has **OK** and **Don't record visits of this quote**, both available from the first render (before the 3 s start).
  - After **Don't allow**, it says the question will be asked again next time. After an objection, it confirms that visits of this quote will not be recorded.
- **Phase 2 document.** `QuoteDocumentView` renders a header, the items and the totals. The header contains:
  - the logo: `<img>` with `alt` = organization name and `referrerPolicy="no-referrer"`, `object-contain` when `logoPreserveAspectRatio`, height from the DS spacing scale. On load error the image is hidden and the name stays;
  - the organization name, the quote number and the validity.
- **Phase 2 actions.** An action row with "Save as PDF" (`Printer` icon, `window.print()`) and Accept.
- **Print rules.**
  - `QuoteDocumentView` owns a scoped print stylesheet. **Hiding:** under `@media print`, every element that neither is, contains (`:has([data-quote-document])`) nor is inside `[data-quote-document]` gets `display: none`, so hidden chrome takes no space and leaves no blank pages. Every ancestor of the document is reset to `display: block; position: static; margin: 0; padding: 0; border: 0; box-shadow: none; width: auto; max-width: none; height: auto; overflow: visible`. This hides the actions, the notice and the portal shell without changing `PortalShell`. `:has()` is supported by current Chromium, Firefox and Safari.
  - **Page spacing.** With a zero page margin (below), the document is laid out as a single `<table>` whose `<thead>` and `<tfoot>` each hold an empty spacer row of 12 mm. Browsers repeat table headers and footers on every printed page, so every page, not only the first and last, keeps top and bottom whitespace. Left and right spacing is ordinary padding. Line rows use `break-inside: avoid`.
  - **No URL in the PDF.** The stylesheet sets `@page { margin: 0 }`. Chromium then prints no header or footer (verified behaviour); Firefox and Safari are expected to behave the same and are checked in the manual browser QA of PR 1, so the saved PDF does not carry the page URL, which on the public page is the bearer link that can accept the quote. `document.title` is set to `{organization} – {quoteNumber}` and never contains the token. A print-only line "Valid until {date}. Accept online via the link in your email." replaces the link.
  - Safari and users who override margins in the print dialog can still re-enable headers; this is documented as a residual risk.
- **Boy Scout.** Touched lines move to DS primitives and tokens.

### Directory branding page (deferred, Q3 follow-up)
- A new "Document logo" section on `/backend/directory/branding`.
- Upload with the same validation messages, a preview, a remove action, and help text that the file is publicly readable.
- The sidebar logo section is unchanged.

### Portal (Phase 3)
- **List page** `/{orgSlug}/portal/quotes`. A `DataTable` with number, sent, valid until, total and a status badge. `page.meta.ts`:
  - `requireCustomerAuth: true`
  - `requireCustomerFeatures: ['portal.quotes.view']`
  - `nav: { label: 'Quotes', labelKey: 'sales.portal.quotes.nav', group: 'main', order: 30, icon: 'file-text' }` (`label` is required by `PortalNavMetadata`; precedent: `warranty_claims` portal claims page)
- **Detail page** `/{orgSlug}/portal/quotes/{id}`. `QuoteDocumentView` plus the notice, Save as PDF and Accept.
  - Accept opens a confirmation dialog: `Cmd/Ctrl+Enter` confirms, `Escape` cancels.
  - **After acceptance** the quote no longer exists (conversion hard-deletes it). The page replaces the document with a success state: "Quote accepted. Your order number is {orderNumber}.", with a link back to `/{orgSlug}/portal/quotes`. OSS has no portal orders page (only the `warranty_claims/api/portal/orders` API), so the success state never links to one; a later portal orders page can add the link. The user guide notes that accepted quotes leave the portal quote list.
  - `page.meta.ts` has the same guards and no `nav`.

### Attention (Phase 5)
- A horizontal `BarChart` (from `@open-mercato/ui/backend/charts`, `chart-*` colours) of seconds per section, aggregated over human visits. Line labels come from the quote's current lines; deleted lines show as "Removed line".
- A per-visit drawer shows the same chart for one visit.
- Section verdicts: "read" ≥ 3 s, "skimmed" > 0, "not reached" = 0.

## Configuration

- Rate-limit overrides, through `readEndpointRateLimitConfig`:
  - `RATE_LIMIT_SALES_QUOTE_VIEW_START_{POINTS,DURATION,BLOCK_DURATION}`
  - `RATE_LIMIT_SALES_QUOTE_VIEW_PULSE_{…}` and `RATE_LIMIT_SALES_QUOTE_VIEW_PULSE_IP_{…}`
  - `RATE_LIMIT_SALES_QUOTES_PORTAL_ACCEPT_{…}`
  - `RATE_LIMIT_DIRECTORY_ORG_LOGO_READ_{…}`, `RATE_LIMIT_DIRECTORY_ORG_LOGO_READ_ASSET_{…}` (Q3 follow-up)
  - `RATE_LIMIT_SALES_QUOTE_VIEW_START_IP_{…}`, `RATE_LIMIT_SALES_QUOTE_VIEW_OBJECTION_{…}`, `RATE_LIMIT_SALES_QUOTE_VIEW_UNKNOWN_TOKEN_IP_{…}`
  - `RATE_LIMIT_SALES_QUOTE_VIEW_PORTAL_USER_{POINTS,DURATION,BLOCK_DURATION}`: per-portal-user cap (60/min, fail-open) on the portal `views` and `objections` POSTs, checked before any database lookup.
  - `RATE_LIMIT_TRUST_PROXY_DEPTH` (existing): set it behind a proxy so per-IP limits apply; without it the per-IP limits are skipped and only the per-quote and per-visit keys apply.
  (`readEndpointRateLimitConfig` reads `RATE_LIMIT_${prefix}_POINTS|DURATION|BLOCK_DURATION`.)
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
| `/backend/config/sales` | Existing page | `QuoteCustomerSettings` | `/api/sales/settings/quote-customer` | |
| `/backend/directory/branding` (Q3 follow-up) | Existing page | `DocumentLogoSection` | Directory routes | |

### `"use client"` ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
|---|---|---|---|---|---|
| `sales/components/quote-view-tracking/useQuoteViewTracker.ts` | `visibilitychange`/activity listeners, 1 s interval, `beforeprint`, `keepalive` requests | Public and portal pages | No | Listeners and intervals are removed on unmount; no SSR output | Server-only tracking cannot observe visibility |
| `sales/components/quote-view-tracking/QuoteViewTrackingNotice.tsx` (bar, Details `Dialog`, fixed status line) | Decision state, buttons, dialog open state and keyboard handler | Public and portal pages | No | — | — |
| `sales/components/quote-document/AcceptQuoteDialog.tsx` (Phase 3) | Confirmation dialog, `Cmd/Ctrl+Enter` / `Escape` | Portal detail page | No | — | — |
| `sales/components/quote-document/QuoteDocumentView.tsx` | `window.print()` handler, image `onError` fallback | Public and portal pages | No | Pure render from props | A server component would still need client children for both handlers |
| `sales/widgets/injection/quote-views/widget.client.tsx` plus leaf components `QuoteViewKpis.tsx`, `QuoteViewsTable.tsx`, `QuoteViewErasureActions.tsx`, `QuoteViewAttention.tsx` (Phase 5) in the same folder | The widget only fetches, polls and composes the leaves, so no file exceeds 300 LOC | Injection runtime | DataTable/charts, already loaded in the backend | The polling timer is cleared on unmount | — |
| `sales/components/QuoteCustomerSettings.tsx` | `CrudForm` | Config page | No | — | — |
| `directory/components/DocumentLogoSection.tsx` (Q3 follow-up) | File input, preview | Branding page | No | Object URL is revoked | — |
| `sales/frontend/[orgSlug]/portal/quotes/page.tsx`, `…/[id]/page.tsx` | Portal client pages | Portal catch-all | No | — | Same convention as other portal pages |

### Budgets

| Budget | Target | Spec value |
|---|---|---|
| New generated backend page-root `"use client"` | 0 | 0 |
| Touched client files over 300 LOC | 0 unless justified | 1 justified in PR 2, plus 1 in the Q3 follow-up: `directory/backend/directory/branding/page.tsx` (313 LOC today, touched only by the follow-up) gains only an import and one `<DocumentLogoSection />` line, the logic lives in the new component; `customer_accounts/backend/customer_accounts/roles/[id]/page.tsx` (377 LOC today) gains only feature-list entries. The public page shrinks once its markup moves into `QuoteDocumentView` |
| Heavy browser libraries at page/provider root | 0 | 0 |
| Hydration smoke test | Per changed interactive route | Public quote, portal list, portal detail, detail tab, settings section; branding section in the Q3 follow-up |
| Performance evidence | Static check + one runtime signal | `yarn check:client-boundaries`; the TC-SALES-QV-005 network log shows ≤ 1 pulse per 10 s |

### Provider / bootstrap scope
No provider or global bootstrap changes. The tracker hook is route-local.

## Migration & Compatibility

Contract surfaces from `BACKWARD_COMPATIBILITY.md`:

| # | Surface | Change | Class |
|---|---|---|---|
| 1 | Auto-discovery files | New widget, worker, subscriber, portal pages and API routes, all in existing conventions | Additive |
| 2/3 | Types / signatures | `QuoteSentEmailCopy.signInHint?` is optional. `QuoteSentEmailProps` is unchanged. `CustomerReferenceReader` gains `resolvePersonProfileIdForEntity` as an **optional** member: the export becomes `type CustomerReferenceReader = Omit<typeof customerReferenceReader, 'resolvePersonProfileIdForEntity'> & { resolvePersonProfileIdForEntity?: … }`, so DI overrides typed against it still compile; callers check it at runtime | Additive |
| 4 | Import paths | None changed. New libs only | None |
| 5 | Event IDs | `sales.quote.viewed` | Additive |
| 6 | Spot IDs | Uses the existing `sales.document.detail.{quote,order}:tabs`. None added | None |
| 7 | API routes | New routes. `GET /api/sales/quotes/public/[token]` adds `viewTracking` and `seller`. `POST /api/sales/quotes/send` adds `linkTarget`. Phase 5 adds `lines[].id` to the public and portal quote responses | Additive |
| 8 | DB schema | New tables `sales_quote_customer_settings`, `sales_quote_views`, `sales_quote_view_objections`, `sales_quote_view_sections` (Phase 5, deferred) and `directory_organization_logo_assets` (Q3 follow-up). One nullable column on `sales_quotes` (`sent_to_email_hash`, Phase 3) | Additive |
| 9 | DI names | New registration `databaseUsageRetentionProvider:sales` through the documented `databaseUsageRetentionProviderKey('sales')`. `customerReferenceReader` gains a member; callers check `typeof reader.resolvePersonProfileIdForEntity === 'function'` because a DI override may not implement it | Additive |
| 10 | ACL features | `sales.quote_views.view` (no `dependsOn`: the handler checks `sales.quotes.view` or `sales.orders.view` per document kind, so order-only roles can hold it), `sales.quote_views.manage` (erasure, allowing recording again, saving tracking settings; admin only by default), `portal.quotes.accept` | Additive |
| 11 | Notification IDs | None | N/A |
| 12 | AI agent / tool IDs | None | N/A |
| 13 | CLI commands | None. The worker runs through the generic worker command | N/A |
| 14 | Generated files | Regenerated by `yarn generate` (events, widgets, workers, routes, pages). No hand edits | Additive |

- **Migrations:** one `sales` migration (and Phase 5 a second) plus the updated `sales` `.snapshot-open-mercato.json`; no `directory` migration in PR 1 or PR 2 (the Q3 follow-up adds one, plus its snapshot). All `down()`s reverse the schema changes; the encryption-map backfill statement is forward-only by design (§ Encryption).
- **Defaults** keep behaviour identical for every existing tenant: tracking is `off`, and `portal_links_enabled` is `false`, so every quote email keeps its public token link until an admin opts in. The portal quote pages (Phase 3) are new surfaces for users who already hold `portal.quotes.view`, which the default `buyer` role has (`customer_accounts/setup.ts`), so they appear on upgrade; `UPGRADE_NOTES.md` says so.
- **`UPGRADE_NOTES.md`** documents:
  - Phase 3: company quotes appear in the portal only for the user they were sent to, from the first send after the upgrade; re-send older open quotes to make them visible;
  - Phase 3: a "Quotes" entry appears in the customer portal for roles with `portal.quotes.view` (default `buyer`); revoke that feature to hide it; accepting from the portal needs `portal.quotes.accept`, granted after `yarn mercato customer_accounts sync-customer-role-acls`;
  - the Phase 4 opt-in: with "Send portal links" on, recipients who are portal users the quote is addressed to receive a portal link instead of the token link;
  - the ACL sync commands;
  - that customer documents show the organization logo only when it is a public `https:` URL (the uploaded document-logo setting arrives with the Q3 follow-up).
  - the retention schedule is registered the first time an admin saves the quote customer settings; installs that enabled tracking before upgrading to the release with this fix re-save the settings once.
- **ACL grants:** `admin` already holds `sales.*`, which covers both new features; `sales.quote_views.view` is added to `setup.ts` `defaultRoleFeatures` for `employee`. `sales.quote_views.manage` is **not** granted to `employee`, so a default seller cannot lift an objection, erase data or switch recording on. Existing tenants run `yarn mercato auth sync-role-acls`.

## Implementation Plan

### Phase 1: view tracking on the public link (PR 1)
0. Add `scheduler` to `sales/index.ts` `optionalRequires` with a label (Phase 3 adds `customer_accounts` and `portal`). Every phase's validation includes `yarn check:module-coupling --fail`.
1. Add the `SalesQuoteCustomerSettings`, `SalesQuoteView` and `SalesQuoteViewObjection` entities. Run `yarn db:generate`, keep only the sales migration, add the `buildEncryptionMapBackfillSql` statement for `viewer_label`, and update the snapshot.
2. Add the `encryption.ts` entry and the validators (start, pulse, discard, list query, settings).
3. Add the libs:
   - `sales/lib/quoteViewClassifier.ts`;
   - `sales/lib/quoteViewTracking.ts` (gate, constants, insert/merge/discard/aggregate statements, purge-slot claim).
4. Add the routes: `POST /api/sales/quote-views`, `…/[viewId]/pulse`, `…/[viewId]/discard`, `GET /api/sales/quote-views`, and settings GET/PUT.
5. Add the command `sales.settings.quote_customer.save`, with undo and its tests, and the erasure/objection routes with their audit entries.
6. Add `viewTracking` to `GET public/[token]`.
7. Set and clear `order_id` in the convert command.
8. Add the event `sales.quote.viewed` and the ACL features `sales.quote_views.view` (granted to `employee` in `setup.ts`) and `sales.quote_views.manage` (covered for `admin` by `sales.*`, not granted to `employee`).
9. Add the worker `workers/quote-view-retention.ts` (queue `sales-quote-view-retention`, concurrency 1), the system schedule (soft-optional, fixed RFC-4122 UUID) registered in `setup.ts` `seedDefaults` and in the settings `PUT` handler after the command commits (commands have no post-commit hook; undo and redo need none, because registration is idempotent and permanent), and the DB-usage retention provider in `di.ts`.
10. Add the client pieces: `useQuoteViewTracker`, `QuoteViewTrackingNotice` on the public page, the settings section and the tab widget.
11. Add the i18n keys and run `yarn generate`. Add the tests below and the user-guide page `apps/docs/docs/user-guide/sales/quote-view-tracking.mdx`.

### Phase 2: printable quote with logo (PR 1)
1. Extract `serializePublicQuote` and `QuoteDocumentView`. The public page uses them.
2. Add `seller` to the public response.
3. Add the print stylesheet, the "Save as PDF" action and the `beforeprint` → `printed` pulse.
4. In `directory`: `lib/documentLogo.ts#resolveDocumentLogoUrl` with the `https:` rule only (Q3). In `sales`: `documentLogo.qualifies` in the settings GET and the `logoHint` in the sales configuration section.
5. Tests and docs.

### Phase 3: portal quote pages (PR 2)
0. Add `sales_quotes.sent_to_email_hash` (migration + snapshot), extract `resolveQuoteEmail` into `sales/lib/quoteRecipient.ts`, and set the hash in the send route.
1. Extract `acceptSentQuote` into `sales/lib/quoteAcceptance.ts`. The public accept route delegates to it with identical behaviour; the existing TC-SALES-039 must stay green.
2. Add `resolvePersonProfileIdForEntity` to the `customers` reader and `sales/lib/portalQuoteVisibility.ts`. Add the portal API routes: list, detail, accept, views start, objection.
3. Add the portal pages and their `page.meta.ts` guards.
4. Add the `portal.quotes.accept` grant and label, and the subscriber on `customer_accounts.user.deleted`.
5. Tests and docs.

### Phase 4: email routing to the portal + login deep link (PR 2)
1. Add `sales/lib/quotePortalLink.ts#resolveQuotePortalLink` with the Q6 rules. The send route uses it and returns `linkTarget`, and the send dialog's flash message reflects it.
2. Add the `QuoteSentEmail` portal CTA and `signInHint`, and the "Send portal links" switch in the settings section.
3. Add `returnTo` to the `(frontend)` catch-all and the portal password login, and run the template sync.
4. `UPGRADE_NOTES.md`, tests, docs.

### Phase 5 (deferred, Q1): attention by section (later PR)
1. Add the `SalesQuoteViewSection` entity and migration, and the line `id` in the public and portal payloads.
2. Add section anchors to `QuoteDocumentView` (`data-quote-section`) and crediting to the tracker: each active second goes to the section crossing the vertical middle of the viewport.
3. Accept `sections` in the pulse: a GREATEST upsert, validated anchors, Σ ≤ active.
4. Add attention aggregates to the list route (`?include=attention`) and the chart in the tab.

### Q3 follow-up: uploaded document logo (later PR)
1. In `directory`: the `OrganizationLogoAsset` entity with `is_current`, the command, the upload/read/delete and public-read routes, and the branding page section (§ Directory document logo).
2. Extend `resolveDocumentLogoUrl` with step 1 of the resolution; `seller.logoUrl` keeps its shape.
3. TC-DIR-LOGO-001, the logo unit tests, docs.

**PR grouping (Q1).** PR 1 = Phases 1 + 2, PR 2 = Phases 3 + 4. The phase numbering stays as the dependency order inside and across the PRs; manual browser QA of the print layout runs on PR 1.

**Phase dependencies.** Phases 1 and 2 are independent, except Phase 2 step 3's `printed` pulse and the matching TC-SALES-QV-009 assertion, which need Phase 1. Phase 3 depends on 1 (the tracker) and 2 (`QuoteDocumentView`). Phase 4 depends on 3. Phase 5 depends on 1 and 2.

**Why five phases instead of the brief's three.** The brief's "portal variant" bundled two risks that need different reviewers:
- portal pages inside `sales` (Phase 3). They are self-contained and immediately useful, because `buyer` already holds `portal.quotes.view`;
- a change to email delivery, the shared portal login flow and the app template (Phase 4).
Section attention (Phase 5) is a differentiator, not a requirement, so it can be deferred without blocking the client's needs.

### File Manifest (main files)

| File | Action | Phase |
|---|---|---|
| `sales/index.ts` (`optionalRequires`), `sales/i18n/*.json`, `packages/shared/src/lib/time.ts` (`formatDurationSeconds`), `packages/core/src/helpers/integration/` (`createHumanLikeContext`), `apps/mercato/.env.example` and its create-app template copy, `UPGRADE_NOTES.md`, `apps/docs/docs/user-guide/sales/quote-view-tracking.mdx` | Modify / Create | 1 (and later phases for their keys and notes) |
| `sales/data/entities.ts`, `sales/data/validators.ts`, `sales/encryption.ts`, `sales/migrations/*` | Modify / Create | 1, 5 |
| `sales/lib/{quoteViewClassifier,quoteViewTracking}.ts` | Create | 1 |
| `sales/api/quote-views/route.ts` (POST start, GET list, DELETE erasure), `sales/api/quote-views/[viewId]/pulse/route.ts`, `…/[viewId]/discard/route.ts` | Create | 1 |
| `sales/api/settings/quote-customer/route.ts`, `sales/api/quote-views/objections/route.ts` | Create | 1 |
| `sales/subscribers/reconcileOnCustomerDelete.ts`, `sales/subscribers/reconcileOnCompanyDelete.ts`, `sales/lib/quoteViewErasure.ts` | Modify / Create | 1 |
| `sales/commands/settings.ts`, `sales/commands/documents.ts` (convert) | Modify | 1 |
| `sales/events.ts`, `sales/acl.ts`, `sales/setup.ts`, `sales/di.ts` | Modify | 1 (and 3 for setup) |
| `sales/workers/quote-view-retention.ts` | Create | 1 |
| `sales/components/quote-view-tracking/*`, `sales/components/QuoteCustomerSettings.tsx`, `sales/backend/config/sales/page.tsx` | Create / Modify | 1 |
| `sales/widgets/injection/quote-views/*`, `sales/widgets/injection-table.ts` | Create / Modify | 1 |
| `sales/frontend/quote/[token]/page.tsx`, `sales/api/quotes/public/[token]/route.ts` | Modify | 1, 2 |
| `sales/lib/publicQuoteSerializer.ts`, `sales/components/quote-document/QuoteDocumentView.tsx` | Create | 2 |
| `directory/lib/documentLogo.ts` (`resolveDocumentLogoUrl`, `https:` rule only) | Create | 2 |
| `directory/data/entities.ts`, `directory/migrations/*`, `directory/commands/*`, `directory/api/organization-branding/document-logo/route.ts`, `directory/api/organization-logos/[assetId]/route.ts`, `directory/components/DocumentLogoSection.tsx`, `directory/backend/directory/branding/page.tsx`, `directory/data/validators.ts`, `directory/i18n/*.json` | Create / Modify | Q3 follow-up |
| `sales/lib/quoteAcceptance.ts`, `sales/api/quotes/accept/route.ts`, `sales/lib/quoteRecipient.ts`, `sales/api/quotes/send/route.ts` (`sent_to_email_hash`), `sales/migrations/*` | Create / Modify | 3 |
| `sales/api/portal/quotes/**`, `sales/frontend/[orgSlug]/portal/quotes/**`, `sales/components/quote-document/AcceptQuoteDialog.tsx` | Create | 3 |
| `sales/subscribers/eraseQuoteViewsOnCustomerUserDeleted.ts`, `sales/lib/portalQuoteVisibility.ts`, `customer_accounts/backend/customer_accounts/roles/[id]/page.tsx`, `customers/services/customerReferenceReader.ts`, `customer_accounts/i18n/*.json` (`portalFeatures.quotes.accept` label) | Create / Modify | 3 |
| `sales/lib/quotePortalLink.ts`, `sales/api/quotes/send/route.ts`, `sales/emails/QuoteSentEmail.tsx` | Create / Modify | 4 |
| `apps/mercato/src/app/(frontend)/[...slug]/page.tsx`, its create-app template copy, `portal/frontend/[orgSlug]/portal/login/page.tsx` | Modify | 4 |

### Testing Strategy

**Unit tests (Jest):**
- **Merge statement builder and constants:** age bound, caps, monotonicity, idempotent replay, an expired visit, mode `off`, `tab ≥ active` after a forged `active > tab` pulse, a `notice` visit after the mode became `consent` (not accepted), a visit whose quote got an objection (not accepted).
- **Classifier:** the pinned UA fixtures (§ Visitor classification), including `HeadlessChrome`, empty UA, `webdriver`, a same-tenant staff session (own), a foreign-tenant staff session (404 path).
- **`useQuoteViewTracker`**, with fake timers and mocked visibility and activity (including a delayed tick credited by its real delta, capped at 2 s):
  - 1 s tick semantics and the 30 s idle cutoff;
  - lazy start at 3 s and the consent gate; passive reading after load and after `visibilitychange → visible` counts as active for 30 s;
  - **Stop recording** after Allow calls `discard` and stops all further requests; before a visit row exists (under 3 s of active time) it calls the objection route instead (public or portal);
  - every tracking request's `RequestInit` has `referrerPolicy: 'no-referrer'`;
  - pulses every 10 s and the final `keepalive` pulse;
  - stop on `204`, restart on `{ accepted:false }`;
  - `discard` stops the tracker;
  - `beforeprint` sends `printed`.
- **Column whitelists** of `sales_quote_views` and `sales_quote_view_objections` (D5).
- **Start clamping and backdating:** `started_at = now - min(tab, 3600)`; `active ≤ tab ≤ 3600`, including a forged start `{ activeSeconds: 86400, tabSeconds: 86400 }` and `{ activeSeconds: 5000, tabSeconds: 100 }`;
- **Hook consent restart:** after expiry in `consent` mode with consent given, the next start carries `consent: true`;
- **`sent_to_email_hash`:** with a pepper configured, the send-route hash matches `lookupHashCandidates` of the portal user's email;
- **Send-time visibility:** `buildPortalQuoteFilter` with a viewer built from a `CustomerUser` row marks a company quote with no contact and a matching `sent_to_email_hash` as addressed; `resolvePortalQuoteViewer` takes email and display name from `findById`, not the JWT, and drops the email branch when the service is absent;
- **Accept scope:** `acceptSentQuote` with `tenantId: null` and a token locator does an unscoped token lookup; with a portal locator `null` is rejected;
- **Settings replay:** undo by a user without `sales.quote_views.manage` that would change `trackingMode` is refused.
- **Pulse after 429:** the first pulse after a rate-limited one carries the same cumulative counters and is accepted and max-merged, not clamped down.
- **Body reader:** a declared oversize `Content-Length` and an oversize chunked body both give 413 without parsing.
- **`buildPortalQuoteFilter`:** person branch, company-plus-contact branch, colleague excluded, null ids, reader unavailable (contact branch skipped).
- **Advisory lock unavailable:** start answers 204; the public objection, the portal objection and discard answer 503 (`deadline`: nothing stored; `commit_unknown`: a retry is idempotent); the notice shows the retry message.
- **Pulse rate limit:** keyed by `viewId`; a `429` keeps the hook's counters and the next pulse carries them.
- **Objection vs start race:** with start holding the advisory lock past its objection check, an objection request waits, then deletes the committed row; in the reverse order, start sees the objection and answers 204.
- **Hook print buffering:** a `beforeprint` before start sends `printed: true` in the start body (`notice` mode); in `consent` mode a print and scrolling before "Allow" are dropped, so the start body has no `printed` and `maxScrollPercent: 0`.
- **`acceptSentQuote`:** expired → 400 `expired`; status not `sent` → 400 `invalidStatus`; a convert failure rolls back the status flip; a portal locator outside `buildPortalQuoteFilter` → 404; token and portal paths produce the same order.
- **Logo read route (Q3 follow-up):** `ETag` / `304`; non-current asset 404.
- **Settings command:** first save creates the row (`ON CONFLICT DO NOTHING` + lock), a save without a version on an existing row is accepted (additive lock), a stale version gets `409`, undo restores defaults, the undo conflict when values changed, redo; the purge-slot claim leaves `updated_at` unchanged.
- **Logo command (Q3 follow-up):** set, replace, clear, undo; undo after the previous asset was collected fails with `assetGone`.
- **`resolveQuotePortalLink`:** each Q6 condition false gives `null` (including no password, unverified email, locked account) (including `resolveCustomerPortalRoot` returning `null`, and `portal_links_enabled` off, which resolves no portal service); unregistered services give `null`; `urlForCustomerOrg` throwing gives `null`; `PLATFORM_PORTAL_BASE_URL` unset with `NODE_ENV=production` gives `null`.
- **`returnTo` validator:** open-redirect payloads are rejected (`//evil`, `/\evil`, `https:`, `/../`, percent-encoded variants).

**Integration tests (Playwright, in `sales/__integration__/` or `directory/__integration__/`):**
- Fixtures are self-contained, through `salesFixtures`, `customerAccountsFixtures` and `dbFixtures`.
- `integrationMeta.dependsOnModules`: Phase 1–2 sales specs `['sales']`; TC-DIR-LOGO-001 `['directory']`; TC-SALES-QV-010, -011, -013 `['sales', 'customer_accounts', 'portal']`; TC-SALES-QV-012 `['sales', 'customer_accounts', 'portal']`; TC-SALES-QV-007 checks the purge and the opportunistic enqueue, and the schedule registration lives in TC-SALES-QV-007c (`['sales', 'scheduler']`), so it runs only where `scheduler` is enabled; TC-SALES-QV-015 `['sales', 'customers', 'audit_logs']`, with its portal-visit case in a separate file `TC-SALES-QV-015b` (Phase 3, PR 2; `['sales', 'customers', 'customer_accounts', 'portal']`), because `dependsOnModules` applies per spec file (`packages/cli/src/lib/module-coupling/analyze.ts`); TC-SALES-QV-007b `['sales', 'customer_accounts']`.
- Tracked quotes are prepared by writing `hashAuthToken(token)`, `status = 'sent'` **and `sent_at`** to the fixture quote.
- **Browser context for tracked UI tests.** The suite runs headless (`.ai/qa/tests/playwright.config.ts`), whose user agent contains `HeadlessChrome` and whose `navigator.webdriver` is `true`; both classify the visitor as a bot (by design, no production bypass). Tracked UI tests therefore open a dedicated context via `browser.newContext({ userAgent: <the headed Chrome UA of the same version> })` and `context.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }))`. A shared helper `createHumanLikeContext(browser)` is added to `packages/core/src/helpers/integration/` (where the other shared helpers live). TC-SALES-QV-004 also asserts that the **default** headless context records nothing.
- Cleanup happens in `finally`.

| ID | Phase | Covers |
|---|---|---|
| TC-SALES-QV-001 | 1 | Off by default: `GET public/[token]` reports `mode=off`; start answers 204; the list reports `trackingMode=off` with no items |
| TC-SALES-QV-002 | 1 | Settings API: GET/PUT, enum and 30–1095 validation, 403 without `sales.settings.manage`, 409 on a stale `updatedAt`, undo restores the previous values; `400` under "All organizations" without a concrete organization; a user with `sales.settings.manage` only gets 403 when changing `trackingMode` but can save a body that leaves the tracking fields unchanged |
| TC-SALES-QV-003 | 1 | `notice` mode: start answers 201 with a secret; cumulative pulses merge; a replayed or reordered pulse does not add time; an oversized value is bounded by age; a start with `tabSeconds = 120` backdates `started_at` by 120 s and keeps the 120 s; summary values; `discard` removes the row and stores an objection, after which start answers 204; `POST …/objections` with the token stores an objection before any visit; `consent` mode with `consent: true` records `recording_mode = 'consent'`; switching off mid-visit gives `{ accepted:false }`; an unsent quote answers 204; `sales.quote.viewed` is emitted once per created visit with `isFirstView` true only for the first, and never for a `204` start |
| TC-SALES-QV-004 | 1 | Security: wrong token 404; an objection with a token nulled by editing the sent quote answers 404 and stores nothing; a pulse after the quote is edited back to draft gives `{ accepted:false }`; another visit's id with this secret, or a wrong secret, gives `{ accepted:false }`; foreign-tenant superadmin 404; same-tenant staff session gives 204 and `mode=off`; a bot UA gives 204; `consent` mode without `consent: true` gives 204; a cross-site POST gives 403; 413 on an oversized body; the list answers 403 without `sales.quote_views.view` and 404 for another organization's document; under "All organizations" a superadmin sees the tab for a quote in a sibling organization; the list and erasure routes use the document's organization |
| TC-SALES-QV-004b | 1 | Gated (`OM_TEST_MODE=1`, `OM_TEST_RATE_LIMIT_MODE=enabled`, precedent `warranty_claims/__integration__/TC-WC-6323-upload-throttle.spec.ts`; listed in `.ai/qa/gated-integration-tests.md`), because `OM_INTEGRATION_TEST` disables rate limiting by default (`shared/src/lib/ratelimit/config.ts`): with `RATE_LIMIT_TRUST_PROXY_DEPTH` unset, exhausting starts on one quote does not throttle starts or objections on another quote; a pulse answering 429 keeps the hook's counters. Key selection is also covered by unit tests |
| TC-SALES-QV-005 | 1 | UI, `consent` mode: an anonymous human-like context opens `/quote/{token}`; nothing is sent before Allow; the bar's Allow and Don't allow have the same style; Details opens the full text with the retention days; after Allow a visit appears and the bar collapses into the footer line; **Stop recording** from the footer line's dialog removes it and a reload records nothing; bar, footer line and dialog are absent from the print layout; with a fresh quote, after Allow the seller sees it in the Customer views tab (KPIs and row); polling updates `viewingNow`; ≤ 1 pulse per 10 s is observed; before a decision `Cmd/Ctrl+Enter` in the Details dialog does nothing; in the post-decision dialog it runs Stop recording |
| TC-SALES-QV-006 | 1 | UI, `notice` mode: "Don't record visits of this quote" removes the visit and a reload records nothing (objection stored); the tab shows the objection alert and "Allow recording again" re-enables recording; the settings section persists the mode and retention, and saving it does not 409 the other sections of the page; `GET public/[token]` returns `controllerName`, `privacyPolicyUrl`, `retentionDays` (the saved value, shown in the notice text) and `objected: true` after the objection; with two tabs open, objecting in one makes the other's next pulse `{ accepted:false }` and removes its visit; switching `notice` → `consent` makes pulses of the open `notice` visit `{ accepted:false }`; an objection via `POST …/objections` in tab A (before its start) makes tab B's next pulse `{ accepted:false }` and removes B's row; "Viewing now" turns false once `last_active_at` is older than 40 s (asserted with `page.clock` from idle onset, or by setting `last_active_at` through a DB fixture) while the visit stays open; in `notice` mode OK collapses the bar into "View statistics: on · change" and the bar returns after a reload; after an objection the fixed line reads "View statistics: off" and its dialog offers no re-enable action, only the ask-the-organization text; the first layer and the Details dialog state the same purpose |
| TC-SALES-QV-007 | 1 | Retention: old and orphaned rows (DB fixture), purged via `drainIntegrationQueue('sales-quote-view-retention')`; only expired and orphaned rows of the target org are removed, with exact batch counts; the opportunistic enqueue fires at most once per 24 h and leaves the settings `updated_at` unchanged; orphaned objections are swept; saving the settings registers the system schedule exactly once (idempotent on a second save), in its own spec file `TC-SALES-QV-007c` (`dependsOnModules: ['sales', 'scheduler']`); the portal-user sweep case lives in its own spec file `TC-SALES-QV-007b` (`dependsOnModules: ['sales', 'customer_accounts']`): the sweep deletes portal rows whose portal user no longer exists |
| TC-SALES-QV-008 | 1 | Conversion: accept a tracked quote; the order's Customer views tab shows the visit; undoing the conversion clears `order_id` |
| TC-SALES-QV-009 | 2 | `seller` in the public response; an `https:` `logoUrl` renders, an `/api/attachments/…` or `http:` `logoUrl` gives `seller.logoUrl: null` and the name only; print emulation (`page.emulateMedia({ media: 'print' })`) hides the actions and the notice and leaves only `[data-quote-document]` visible; `document.title` does not contain the token; a quote with enough lines for 3 pages, rendered with Playwright `page.pdf({ preferCSSPageSize: true })`, gives ≥ 3 pages, and the PDF's extracted text contains the organization name and no `/quote/` path or token; a broken logo falls back to the name. With Phase 1 present: dispatching `window.dispatchEvent(new Event('beforeprint'))` in a human-like context records `printed_at` |
| TC-DIR-LOGO-001 | Q3 follow-up | Document-logo API: PNG accepted, then readable anonymously **and** by a signed-in staff user; SVG and oversize rejected; 403 without `directory.organizations.manage`; a replaced asset answers 404; undo restores the previous logo; the branding page section uploads and removes; uploading a document logo does not change `organizations.updated_at`, and saving the sidebar logo afterwards with the earlier version succeeds (no 409); the sidebar logo is unchanged; upload or DELETE with a stale `expectedCurrentAssetId` gives `409` with the standard conflict body and the branding section shows the conflict bar; `GET …/organization-branding/document-logo` answers 403 without `directory.organizations.view` |
| TC-SALES-QV-010 | 3 | Portal API: a person-customer quote is visible to that person's portal user; a company quote with `customerContactId` = the user's person profile is visible; a company quote addressed to a colleague, or with no contact, is hidden (404 on detail, absent from list); another customer's quote 404; a portal objection stops portal starts for that user only; unsent quote hidden; 401 without a session; 403 without `portal.quotes.view`; accept requires `portal.quotes.accept`; portal start records `channel=portal` with `viewer_label`; another portal user cannot pulse or discard that visit without its secret; a successful portal accept through the API creates the order, the quote then answers 404 (list and detail, and a repeat accept), and the conversion's action log, read through the command-payload unwrapping helper, has `acceptance.via === 'portal'` with the `customerUserId`; on a tenant created before the migration ran (encryption map seeded, then the backfill applied), a portal visit's stored `viewer_label` is ciphertext; a company quote created in the backoffice without a contact and sent to the portal user's email is visible to that user and hidden from a colleague; a public-link objection on the quote makes portal start answer 204 and `objected: true`, and deletes a portal visit of that quote opened just before it |
| TC-SALES-QV-011 | 3 | Portal UI: nav entry, list → detail, Save as PDF present, after an accept the success state shows the order number and links to the portal quote list, accept dialog keyboard (`Cmd/Ctrl+Enter`, `Escape`), the portal visit appears in the backoffice tab with the viewer label; deleting the portal user removes it; API: deleting the portal user through the admin users API removes that user's portal visits and objections |
| TC-SALES-QV-012 | 4 | A user with `sales.settings.manage` only can change `portalLinksEnabled`, and a PUT omitting it keeps the stored value; send to a linked portal user gives `linkTarget: 'portal'`, and the captured email contains the portal URL and no `/quote/` URL. Each of these gives `public`: `portal_links_enabled` off (the default), an unlinked recipient, a recipient who is a colleague the quote is not addressed to, a missing `portal.quotes.view` or `portal.quotes.accept`, or `portal_enabled` off. The routed recipient can open the linked quote. CC behaviour unchanged; a recipient portal user without a password, with an unverified email, or locked gives `public`; after the send, the routed recipient sees the company quote in the portal list (the `sent_to_email_hash` branch); the send dialog's flash message says the quote was sent via the portal when `linkTarget` is `portal` |
| TC-SALES-QV-013 | 4 | Deep link: an anonymous visit to `/{orgSlug}/portal/quotes/{id}` redirects to login with `returnTo`; password login lands on the quote; a malicious `returnTo` lands on the dashboard |
| TC-SALES-QV-014 | 5 | Section pulses: unknown anchors dropped, Σ ≤ active, chart renders per-line seconds |
| TC-SALES-QV-015 | 1 | Access: `GET /api/sales/quote-views?customerUserId=` answers 403 for a default `employee` (lacks `sales.quote_views.manage`), lists DB-fixture rows with that `customer_user_id` across documents for an admin, and returns nothing for an unknown id. Erasure: `DELETE /api/sales/quote-views` removes all visits of a quote and keeps its objections (a later open in `notice` mode is still not recorded) (feature rules as below) and writes an audit entry with counts only; deleting the customer person (and, separately, a company) removes visits of its quotes via the subscriber, keyed by the event's `entityId`; deleting a person who is the contact (`customer_contact_id`) on a company quote removes that quote's visits too; a DB-fixture visit whose `viewer_person_entity_id` is the deleted person's entity id is removed (the column ships in Phase 1); the tab's "Delete view data" dialog does the same from the UI; the erasure runs inside the existing reconcile subscribers, so after the event (with both behaviours in the same handler) the quote's `customer_entity_id` is null **and** its visits are gone; API: `DELETE /api/sales/quote-views` and `DELETE /api/sales/quote-views/objections` answer 403 for a default `employee` (holds `sales.quotes.manage`, lacks `sales.quote_views.manage`) and 403 for a user with `sales.quote_views.manage` but without `sales.quotes.manage` and 404 for another organization's quote; `PUT` settings answers 403 without `sales.quote_views.manage` |
| TC-SALES-QV-015b | 3 | Portal erasure and access (PR 2; `dependsOnModules: ['sales', 'customers', 'customer_accounts', 'portal']`): a portal user views a company quote with no contact, sent to their email (`sent_to_email_hash`); `GET /api/sales/quote-views?customerUserId=` lists that visit; deleting the person linked to the portal user removes it |
| TC-SALES-039, TC-SALES-EMAIL-001, TC-SALES-8460 | 3, 4 | Existing suites stay green: public accept tenant guard, the admin acceptance email (`finishQuoteAcceptance`), CC copies |

## Risks & Impact Review

### Data Integrity Failures
- Pulses are single atomic, idempotent statements. A crash loses at most the last 10 s (60 s while idle). Start is one short transaction under a per-quote advisory lock, so the cap is exact.
- Two tabs write different rows. Duplicate or reordered delivery is harmless (D2).
- Conversion sets `order_id` inside the convert transaction; a rollback leaves visits untouched.
- Document-logo assets (Q3 follow-up) are write-once, and the pointer changes through an undoable command.

### Cascading Failures & Side Effects
- Tracking failures never affect viewing or acceptance. The hook swallows errors (logged at `debug`), and the page renders independently.
- `sales.quote.viewed` subscribers run asynchronously.
- Portal routing failures degrade to the public link (D10).
- A failure in the opportunistic purge enqueue is logged and does not fail the start or list call.

### Tenant & Data Isolation Risks
- Public start resolves the tenant only from the token's quote. Pulse and discard are bound to the visit row's own tenant/org and to the visit secret. Foreign-tenant staff sessions are rejected exactly as on the existing public route.
- The backoffice list and erasure routes resolve the document within the tenant and the user's allowed organizations (as `document-history` does) before reading rows, and then use the document's own organization.
- Portal routes scope by `auth.tenantId`, `auth.orgId` and the "addressed to me" predicate, re-checked under the row lock on accept. No request parameter can widen the scope, and colleagues do not see each other's quotes (Q9).
- The retention worker deletes with explicit tenant/org predicates in every batch.
- (Q3 follow-up) The public logo route serves only assets that are currently referenced.

### Migration & Deployment Risks
- Migrations are additive and new columns have defaults. The only data statement is the forward-only encryption-map backfill for `viewer_label`; `down()` drops the new tables and columns and leaves those maps in place (harmless without the table).

### Operational Risks
- **Write volume:** one write per 10 s per active viewer. 1 000 simultaneous viewers ≈ 100 small updates/s. Per-IP rate limits cap abuse.
- **Storage:** about 200 bytes per visit, a cap of 500 visits per quote, bounded by retention. Phase 5 adds at most 300 small rows per visit.
- **Monitoring:** logger events `sales.quote_view.start_failed`, `…pulse_failed`, `…cap_reached` and `…retention_purged` (counts only). Unexpected failures also go to `reportError`.

### Risk Register

#### Inflated or fabricated viewing time
- **Scenario:** a scripted client inflates time, or link scanners create visits.
- **Severity:** Medium
- **Affected area:** backoffice views data and seller decisions.
- **Mitigation:**
  - max-merge bounded by the visit's age plus 15 s, a 4 h cap, and the per-quote visit cap;
  - lazy start at 3 s of active time, and bot/own classification;
  - rate limits, and the accuracy hint in the UI.
- **Residual risk:** a determined client holding the token can fake plausible visits. Acceptable, because the data is advisory.

#### Privacy non-compliance by a tenant
- **Scenario:** a tenant enables `notice` mode without a legal basis.
- **Severity:** Medium
- **Affected area:** the tenant's legal exposure and the platform's reputation.
- **Mitigation:**
  - off by default, with a consent mode available and recommended in the settings help;
  - a mandatory notice, a server-enforced consent gate, a stored objection, and minimised data;
  - erasure per document by staff and automatically on customer deletion;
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
  - Every tracking fetch from the public page sets `referrerPolicy: 'no-referrer'` (the global policy would otherwise send `Referer: …/quote/<token>` with each pulse); a hook unit test asserts the init. The page's own document request still carries the token in its URL, as today.
  - Phase 4 removes the token from portal-routed emails.
- **Residual risk:** the same as today's public link, plus saved PDFs where a user re-enables print headers (§ PDF URL leak).

#### PDF URL leak
- **Scenario:** a PDF saved from the public page carries the page URL (the bearer link) in a browser-printed header or footer, and the PDF is forwarded or archived widely.
- **Severity:** High if unmitigated (the link can accept the quote).
- **Affected area:** quote confidentiality and acceptance.
- **Mitigation:** `@page { margin: 0 }` suppresses browser headers and footers in Chromium (Firefox and Safari checked in manual QA); `document.title` never contains the token; the printed document carries no link. TC-SALES-QV-009 asserts the title and the document text; Playwright's `page.pdf()` prints no browser header anyway, so header suppression itself is a manual QA check for PR 1: Chromium, Firefox and Safari print-to-PDF of a multi-page quote (headers absent, top/bottom spacing on every page, since WebKit's repetition of `thead`/`tfoot` in print has been unreliable), plus one physical print to check that the printer's unprintable area does not clip content. Portal-routed quotes (Phase 4) have no token in the URL at all.
- **Residual risk:** low. A user who re-enables headers in the print dialog, or Safari's optional headers, can still print the URL. Re-sending the quote rotates the token.

#### Unknown-token lookups without a trusted proxy depth
- **Scenario:** with `RATE_LIMIT_TRUST_PROXY_DEPTH` unset (the default), the client IP is unknown, so unknown-token start and objection requests have no limit.
- **Severity:** Low
- **Affected area:** database load.
- **Scope:** also covers unknown `viewId`s on pulse and discard (one primary-key lookup each).
- **Mitigation:** each request is one indexed lookup on `acceptance_token` or the visit primary key; random UUID tokens are not guessable; deployments behind a proxy set the trust depth (documented in § Configuration).
- **Residual risk:** the same as today's unlimited `GET public/[token]`.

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

#### Public document logo (Q3 follow-up)
- **Scenario:** a tenant considers its document logo confidential. In PR 1 only a logo the tenant itself published at a public `https:` URL is shown; until the follow-up, a tenant that only uploaded a logo file sees no logo on customer documents (stated in the `logoHint`).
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
| root | Optimistic locking on new user-editable entities/forms | Compliant | The settings row has its own `updated_at`; in the Q3 follow-up the logo pointer lives on the asset table, so `organizations.updated_at` is untouched. Visits and objections are not user-editable records |
| root | DS tokens and shared primitives | Compliant | `KpiCard`, `BarChart`, `DataTable`, `Alert`, `StatusBadge`, `TabEmptyState` |
| root | `pageSize ≤ 100` | Compliant | |
| root | Mirror `(frontend)` changes to the create-app template | Compliant | Phase 4 |
| core | `openApi` + per-method `metadata` | Compliant | |
| core | Custom write routes use mutation guards | Compliant, with a justified exception | Settings routes (and the Q3 follow-up logo routes) run guards; anonymous telemetry routes are excluded (D7) |
| core | Mutations as undoable commands | Compliant, with a justified exception | Settings (and the Q3 follow-up logo pointer) are commands; telemetry is not (D6) |
| core | Events via `createModuleEvents` | Compliant | |
| core | Optional peers via `tryResolve` with graceful degradation | Compliant | D10 |
| core | New features added to `setup.ts` roles | Compliant | |
| core | Encryption maps for PII, backfilled for existing tenants | Compliant | `viewer_label`, with `buildEncryptionMapBackfillSql` in the Phase 1 migration |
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
**Fully compliant** for design review. Open Questions Q1–Q9 were decided on 2026-12-02; the spec reflects the decisions.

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
- Review round 2 (0 Critical / 2 High / 7 Medium / 8 Low). Fixes:
  - **Spec 9 overlap (H):** added Q9; portal quote routes stay in `sales`, reuse `portal.quotes.accept`, and show only quotes addressed to the user (person, or company plus contact profile), widening later through spec 9's filter. Spec 9 got a cross-reference note.
  - **Headless tests (H):** tracked UI tests use a human-like browser context; the default headless context is asserted to record nothing.
  - **Settings:** moved to a new `sales_quote_customer_settings` row with its own `updated_at`, insert-then-lock creation, and a purge claim that leaves `updated_at` alone. The document logo pointer became `is_current` on the asset table, so `organizations.updated_at` is untouched.
  - **Measurement:** `started_at` is backdated by the reported tab time, so pre-start reading is kept.
  - **Portal routing:** opt-in `portal_links_enabled` (default off), the same visibility predicate as the portal, and `portal.quotes.accept` required.
  - **Privacy:** server-enforced consent with a stored `legal_basis`, persistent server-side objections, portal notice of account linkage, erasure subscribers on customer deletion, and staff erasure with an audit entry.
  - **Phase 5:** line `id` added to the public and portal payloads. **Acceptance:** `acceptSentQuote` / `finishQuoteAcceptance` defined against today's accept route.
  - **Lows:** production-URL case moved to unit tests, prefetch-header check dropped, bounded body reader, persistent subscribers, BC rows 11–12, Q1 split note, logo undo after collection, out-of-order poll responses.
- Review round 3 (0 Critical / 1 High / 5 Medium / 10 Low). Fixes:
  - **PDF URL leak (H):** scoped print stylesheet with `@page { margin: 0 }` so browsers print no URL header/footer; token kept out of `document.title`; risk register entry and test assertions.
  - **Erasure keys:** subscribers use the event's `entityId`, and person deletion also erases quotes where the person is the contact (`customer_contact_id`).
  - **Consent withdrawal:** "Stop recording" after Allow (discard + objection).
  - **Privacy policy link:** per-organization `privacy_policy_url` in the settings instead of the platform's `content` pages.
  - **Portal print:** the document's own print stylesheet hides the portal shell; `PortalShell` is untouched.
  - **Passive readers:** the page becoming visible counts as activity (trade-off in D12); accuracy limits and empty-state wording corrected; `own` qualified.
  - **Lows:** phase-dependency wording, merge SQL repeats the new active value and the forgery claim is reworded, token-based bot markers, BC rows 9/12/13 and admin grant, test-plan details (`dependsOnModules`, shared helper location, accept unit tests, TC-SALES-EMAIL-001, `beforeprint` dispatch, renumbering), `select` instead of radio, logo concurrency and fallback limits plus `ETag` and a rate limit, portal route details (guards, `CustomerAuthUnavailableError`, start rate limit, send-time auth input), `own` restricted to organization scope, naming and Q-order consistency, "Print opened" label.
- Review round 4 (0 Critical / 1 High / 5 Medium / 9 Low). Fixes:
  - **Erasure race (H):** customer-deletion erasure moved into the existing `reconcileOnCustomerDelete` / `reconcileOnCompanyDelete` subscribers, before they null `customer_entity_id`, in one transaction.
  - **Backoffice scope:** list and erasure routes follow `document-history` (`resolveOrganizationScopeFilter`), so "All organizations" works.
  - **Public notice data:** Phase 1 `viewTracking` carries `controllerName`, `privacyPolicyUrl` and `objected` (also on the portal detail).
  - **Portal accept:** no route mutation guards, for parity with the public accept (record-lock guards expect staff actors).
  - **Pulse gate:** re-checks the objection and the recording mode; an objection also removes other open visits of the same viewer.
  - **Print:** `display: none` hiding via `:has()`, repeated table header/footer spacers per page, `page.pdf()` test on a 3-page quote; Firefox/Safari header suppression moved to manual QA.
  - **Lows:** portal root required for routing, optional reader member in the type, `enforceCommandOptimisticLockWithGuards` and 409 on a stale first save, manual retention line removed, standard 409 body and `no-cache` + `ETag` for logos, `/objections` naming and `recording_mode` column, conditional start cost, non-persistent portal-user event noted with retention as backstop, retention default 180 days.
- Review round 5 (0 Critical / 0 High / 5 Medium / 7 Low). Fixes:
  - **Encryption on insert:** visit rows are created through the ORM inside an advisory transaction lock per quote (encrypts `viewer_label`, makes the cap exact).
  - **First save:** the impossible "null version → 409" rule was dropped; the first-ever concurrent save is last-write-wins, documented.
  - **Objections:** null-safe matching (`IS NOT DISTINCT FROM`); both objection routes also stop open visits; erasure keeps objections so an erased subject is not tracked again.
  - **Erasure retries:** the extended reconcile subscribers rethrow after `reportError`.
  - **Lows:** isolation wording, `resolveCustomerAuthFromRequestDetailed` (401/503), PDF test claim reworded with manual header QA, concrete optional-member type, logo 409/403 tests, portal post-acceptance state, idle pulse back-off and `last_active_at` for "Viewing now".
- Review round 6 (0 Critical / 0 High / 2 Medium / 9 Low). Fixes:
  - **Module coupling gate:** `sales` declares `customer_accounts`, `portal`, `scheduler` and `feature_toggles` as `optionalRequires` with labels; `yarn check:module-coupling --fail` added to validation.
  - **Objection race:** objection routes and `discard` take the same per-quote advisory lock as start.
  - **Lows:** `lines[]` naming, print before start carried on the start body, idle-loss wording and no `final` flag, settings organization resolution (400), portal nav `label`/`icon`, no `dependsOn` on `sales.quote_views.view`, spec 9 note on accept guards, `formatDuration` helper, pulse bounds, index wording, logo rate-limit env, `useConfirmDialog`, typos.
- Review round 7 (0 Critical / 0 High / 2 Medium / 11 Low). Fixes:
  - **Who controls recording:** new `sales.quote_views.manage` (admin only by default) for erasure, lifting objections and saving tracking settings.
  - **Advisory lock failure:** 2 s deadline, all statements on `txEm`, start → 204, objection/discard → 503 with a retry message.
  - **Lows:** logo `superseded_at` and undo conflict, real `RATE_LIMIT_*` env names, pulse limit per visit plus an IP ceiling with 429 handling, public GET cost, orphan wording and defensive-only coupling rows, widget split into leaves, timestamps outside `KpiCard`, extra API tests, erasure not undone with customer undo, portal acceptance actor metadata, notice re-fetch on server state changes.
- Review round 8 (0 Critical / 0 High / 3 Medium / 8 Low). Fixes:
  - **Erasure permissions:** one rule everywhere: `sales.quote_views.manage` plus `sales.quotes.manage` / `sales.orders.manage`.
  - **503 contract:** discard and both objection routes answer `204` on success and `503` on lock failure, worded as "may not have been saved" because of `commit_unknown`.
  - **Rate limits:** no shared `global` fallback key; starts keyed per quote, objections per quote without IP, pulses per visit, per-IP limits only with a known IP; `RATE_LIMIT_TRUST_PROXY_DEPTH` documented; 429 handling for start and objections.
  - **Lows:** `isModuleEnabled('customer_accounts')` guards for value imports, lock key format and `commit_unknown` orphan, unfocused-window tab-time limit, fuller notice text with retention, logo upload in one transaction plus GC of never-current assets and redo, Phase 3 upgrade note, `acceptance` field set only by `acceptSentQuote`, deterministic "Viewing now" test.
- Review round 9 (0 Critical / 0 High / 2 Medium / 8 Low). Fixes:
  - **Bot classifier:** explicit substring markers (incl. `headlesschrome`), a `bot` suffix rule without the case-insensitive pitfall, a device exclusion list, pinned UA fixtures.
  - **Retention schedule on upgraded installs:** registered idempotently on settings save as well as in `seedDefaults`, with a valid fixed UUID; purge claim on every start and quote read.
  - **Lows:** rate-limit keys use the resolved quote id with an unknown-token IP ceiling, one `discard` limit, real-delta tick accounting, `formatDurationSeconds`, plan/manifest gaps and `KpiCard` `footer`, retention sweep for deleted portal users, successful portal accept test, Safari and physical print QA.
- Review round 10 (0 Critical / 0 High / 2 Medium / 8 Low). Fixes:
  - **Encryption on existing tenants:** `buildEncryptionMapBackfillSql` for `viewer_label` in the Phase 1 migration (forward-only).
  - **Portal routing sign-in:** Q6 requires a password, a verified email and no active lock; otherwise the public link.
  - **Lows:** rate-limit precedent and env name, one portal start key, GET stays side-effect free (no purge claim), bounded `findById` sweep for deleted (not deactivated) portal users, `failClosed` on start and objections, `dependsOnModules` for scheduler and feature toggles, scope header, per-organization fan-out of the daily job.
- Review round 11 (0 Critical / 1 High / 1 Medium / 8 Low). Fixes:
  - **B2B portal visibility (H):** the backoffice has no contact picker, so a third branch matches company quotes by the recipient address the send route used, stored as `sales_quotes.sent_to_email_hash` (new nullable column, Phase 3).
  - **Cross-channel objection:** a public-link objection also stops portal recording of that quote.
  - **Lows:** rate-limit precedent corrected and residual risk listed, `own` uses `allowedIds`, `acceptance` added to the convert schema and read via `commandPayload`, event/enqueue after the lock helper returns, directory-owned `resolveDocumentLogoUrl`, clamping schema, `portalLinksEnabled` gated on `sales.settings.manage` only, sweep wording.
- Review round 12 (0 Critical / 0 High / 2 Medium / 9 Low). Fixes:
  - **Start clamp:** `active` is clamped by the stored tab, and one schema rule clamps both counters to 3600.
  - **Logo read limit:** per-IP only with a known IP, plus a per-asset ceiling; never the shared `global` key.
  - **Lows:** `authorizeReplay` on the settings command, `hasEnabledModulesRegistry()` with `isModuleEnabled`, sweep skips on missing service or errors, `hashForLookup` without context, server helper removed from the client ledger, unknown `viewId` residual, consent-mode restart, missing i18n keys, `updated_at` set by pulses, manifest and flash-message test.
- Review round 13 (0 Critical / 0 High / 2 Medium / 8 Low). Fixes:
  - **Person erasure:** portal visits snapshot `viewer_person_entity_id`, and person deletion erases them, which covers company quotes made visible through `sent_to_email_hash`.
  - **Acceptance success state:** links to the portal quote list, because OSS has no portal orders page.
  - **Lows:** consent resets scroll and buffered print, a 404 when `customer_accounts` is disabled, the `recording_mode` wording, the migration risk names the forward-only backfill, the settings save always enqueues a purge, `DataTable` without `entityId`, `optionalRequires` i18n keys, a public-link objection or discard also removes recent portal visits.
- Review round 14 (0 Critical / 0 High / 2 Medium / 6 Low). Fixes:
  - **Send-time visibility:** `buildPortalQuoteFilter` takes an explicit `PortalQuoteViewer` (ids, plus email and display name read from the database), so the `sent_to_email_hash` branch also works for routing at send time.
  - **Anonymous accept:** `AcceptScope.tenantId` is nullable, so an anonymous public accept stays an unscoped token lookup.
  - **Lows:** two justified client files over 300 LOC, the discard rate limit for unknown ids, separate integration files per `dependsOnModules`, the pulse-after-429 test moved to its own bullet, why portal objections are retained, `viewer_label` read from the database.
- Review round 15 (0 Critical / 0 High / 2 Medium / 8 Low). Fixes:
  - **Notice:** `viewTracking` returns `retentionDays`, so the notice can show the retention period.
  - **Tracking requests:** all of them set `referrerPolicy: 'no-referrer'`, so the quote token does not leak through `Referer` under the app's global referrer policy.
  - **Lows:** the schedule is registered in the PUT handler (commands have no post-commit hook), one purge-enqueue rule for start, "Stop recording" before a visit exists falls back to the objection route, `orderId` dropped from the event, accept wording, the unused retention interval variable removed, the retention provider reports the default and range, plus compatibility-table and manifest completions.
- Review round 16 (0 Critical / 0 High / 1 Medium / 10 Low). Fixes:
  - **Stale token:** the objection route answers `404` for an unknown, nulled or rotated token, so a visitor is never told an objection was saved when nothing was stored; the hook stops on `404`, and pulses stop once the quote is back in draft.
  - **Lows:** `portalLinksEnabled` assertion moved to Phase 4 and omission keeps the stored value, rate-limit assertions moved to a gated spec, scheduler detected by API probe in Playwright, unenforceable route CSP claim dropped, `feature_toggles` removed from `optionalRequires` (already transitive), client-page coupling rule, the portal pulse residual documented, an Art. 15 access filter, `Alert status`, helper name aligned.
- Review loop ended at the 16-round hard cap without two consecutive rounds free of Medium-or-higher findings. Every Critical, High and Medium found in rounds 1–16 is fixed.
- 2026-12-02 decisions: Q2, Q4, Q5, Q6, Q7 and Q8 accepted. Q4 adds a layered, neutrally worded notice: a compact bottom bar, a Details dialog with the full text, and a footer line with withdrawal after a decision. (Q1, Q3 and Q9 were decided in the next entry.)
- 2026-12-02 decisions:
  - **Q1:** two PRs: PR 1 = Phases 1 + 2, PR 2 = Phases 3 + 4. Phase 5 is deferred.
  - **Q3:** the simpler variant first. Only a public `https:` `logoUrl` is shown; the uploaded document-logo asset is kept as a deferred follow-up, which is additive and needs no contract change.
  - **Q9:** `sales` owns the portal quote routes, with "addressed to me" visibility.
  - All open questions are now decided.
- Consistency review after the decisions (0 Critical / 0 High / 7 Medium / 6 Low). Fixes:
  - **Logo asset:** remaining references moved to the Q3 follow-up (TLDR, D6, command, migration, isolation, compliance, smoke test).
  - **Notice:**
    - `notice` mode gets an OK button.
    - After an objection the line reads "off" with Details only; lifting an objection stays staff-only.
    - Both layers state the same purpose.
    - The collapsed status line stays fixed to the viewport.
    - Defined keyboard behaviour with no shortcut favouring Allow.
    - Bar, line and actions render outside the printed document.
  - **Tests and other fixes:**
    - Portal cases moved to TC-SALES-QV-015b (PR 2).
    - Print QA moved to PR 1.
    - `documentLogo.qualifies` in the settings GET.
    - i18n keys `acknowledge`, `objectedFooter`, `askToRecordAgain`, `linkInvalid`, `logoQualifies` and `logoNotQualifies`.
    - One 503 wording.
    - Ledger rows for the notice and `AcceptQuoteDialog`.
- PR 1 implementation (Phases 1 + 2). Deviations and clarifications found while coding:
  - **Settings `PUT`:** the `sales.quote_views.manage` check for changes to `trackingMode`, `retentionDays` or `privacyPolicyUrl` runs inside `sales.settings.quote_customer.save`, against the row read under `FOR UPDATE`, instead of in the handler. The same check serves `authorizeReplay`, so undo/redo and the route share one rule.
  - **`loadPublicViewTracking`** (`sales/lib/quoteViewTracking.ts`) is the helper `GET public/[token]` uses for the `viewTracking` block; it takes the route's request container, so no lib helper creates its own.
  - **Indexes:** `sales_quote_view_objections` also has `(tenant_id, organization_id)` for the per-organization retention batches.
  - **Portal-user sweep:** the ≤ 200 `customer_user_id`s per run are picked in random order, so one long-lived user cannot starve the others.
  - **Retention schedule:** daily cron `17 3 * * *`; re-registration does not force `isEnabled`, so an admin who disabled the schedule keeps it disabled.
  - **Public objection route:** resolves the quote exactly as start does, including the foreign-tenant actor check (`404`), so it also reads the staff session once.
  - **Public `GET public/[token]`** now answers with `Cache-Control: no-store` (bearer-token response).
  - **Notice:** the fixed status line is the status text plus a separate "Change" / "Details" control instead of a `·`-joined string (design-system rule). The bar uses the `z-sticky` token.
  - **Tracker:** a start answer other than 201/204/404/429 (including 503) stops tracking for that page load; a failed `viewTracking` re-fetch after `{ accepted: false }` keeps counting and retries on the next active period.
  - **Customer views tab:** the "not sent yet" empty state is derived from the document's `draft` status; the settings section and tab read the caller's features through `/api/auth/feature-check`.
  - **i18n:** additional keys beyond § Internationalization for loading/error/refresh states, read-only hints and audit/database-usage labels; `logoHint` and `logoNotQualifies` are separate keys.
  - **Integration tests:** the schedule-registration assertion moved from TC-SALES-QV-007 to its own file TC-SALES-QV-007c (`dependsOnModules: ['sales', 'scheduler']`), because `dependsOnModules` applies per file and `yarn check:module-coupling --fail` requires it; TC-SALES-QV-015 also declares `audit_logs` (it reads the audit actions API).
- PR 1 security review (0 Critical / 0 High / 0 Medium / 4 Low / 1 Info). Fixes:
  - **Deleted quotes:** the start and public objection routes look the token up with `deletedAt: null`, like `GET public/[token]`, so a soft-deleted quote answers `404` (not `204`) and no objection is written for it.
  - **Degraded limiter:** when the rate limiter service cannot be constructed, the fail-closed routes (start, objections) answer `503` instead of running unlimited; pulse stays fail-open.
  - Accepted as documented residuals: the external `https:` logo is fetched by the visitor's browser (§ Phase 2 `logoUrl` resolution), the per-quote visit cap can be filled by a token holder (§ Risk Register, inflated time), and unknown-token requests are unlimited without `RATE_LIMIT_TRUST_PROXY_DEPTH`.
- PR 1 code review round 3. **Discard contract change:** `POST /api/sales/quote-views/{viewId}/discard` answers `404` when the `viewId` is malformed or no visit row exists (for example, staff already erased it); a known visit with a wrong secret still answers `204` and writes nothing. The id is a random UUID, so the 404 is no useful oracle. On a `404` the hook falls back to the objection route (token-based on the public link) and reports that call's result, so the visitor is never told an objection was stored when none was. After "Allow" in `consent` mode the tracker measures the visible part of the document at once, so a one-screen quote is not recorded with 0 % scroll.
- PR 1 code review round 4. **Print stylesheet and CSP:** `QuoteDocumentView` renders its scoped print `<style>` with the request's CSP nonce (`useContentSecurityPolicyNonce`), because production `style-src` has no `'unsafe-inline'`; without it the print rules, including `@page { margin: 0 }`, would be dropped. The public objection route now applies the foreign-tenant guard (see above).
- PR 1 code review round 5. **Print in dark mode:** under `@media print` the document is forced to `color-scheme: light` with the light theme tokens, so a PDF saved from a dark-mode browser has a white page. **Controller name:** when the quote's organization cannot be resolved (missing row or blank name), `GET public/[token]` reports `viewTracking.mode = 'off'`, because the notice must name the controller. `Cache-Control: no-store` applies to every response of that route. An expired quote prints "This quote expired on {date}." instead of the accept hint. The tracker sends its keepalive final pulse on unmount (for example when the page switches to the accepted state). Accepted Low: the daily fan-out query reads distinct organization pairs from both tables without a dedicated index; it runs once a day.
- PR 1 code review round 6. `GET /api/sales/quote-views` (document form) adds `capabilities: { canErase: boolean, canAllowAgain: boolean }`, evaluated in the document's organization with the same wildcard-aware checks as the erasure and allow-again routes; both `DELETE` routes now check their document features in the document's organization too, so the tab's buttons always match what the API accepts. Handlers take the dispatcher's `ctx.auth` instead of resolving auth again. Tracking requests (except the keepalive final pulse) abort after 10 s; a timed-out objection shows the retry message.
- PR 1 code review round 7 (Lows). `GET public/[token]` uses the dispatcher's `ctx.auth`. Tracking requests send `x-om-forbidden-redirect: 0` and `x-om-unauthorized-redirect: 0`, so a `403` on start stops recording and a `403` on an objection shows the retry message. The hook returns an additive `recordingStopped` flag, and the fixed status line shows "View statistics: off" when the server stops recording for a reason the notice cannot otherwise show (visit cap, bot classification). `document.title` comes from the `sales.quotes.public.documentTitle` key. OpenAPI error lists are complete. Review loop: 7 rounds; rounds 6 and 7 had no Medium-or-higher findings.

### 2026-12-03

- PR 1 ephemeral integration run: TC-SALES-QV-002 found that the settings `PUT` did not return the `x-om-operation` header, so the settings page offered no undo. Fixed; the route now returns the undo token like the convert route.
- PR 2 implementation (Phases 3 + 4). Deviations from the text above:
  - **`returnTo` sanitizer location:** the validator lives in `@open-mercato/shared/lib/navigation/portalReturnTo.ts` and `portal/lib/returnTo.ts` re-exports it. A value import from `portal` in `sales` pages would add a preset-breaking `sales` → `portal` pair (the `wms` preset has `sales` without `portal`) to `yarn check:module-coupling --fail`.
  - **Shared start helper:** the public and portal start routes share `sales/lib/quoteViewStart.ts#recordQuoteVisitStart` (gates, advisory lock, `sales.quote.viewed`, purge enqueue); the public route's behaviour is unchanged.
  - **Portal accept rate limit:** `SALES_QUOTES_PORTAL_ACCEPT` is keyed by the customer user id and fails open, like the public accept limiter.
  - **`portal_enabled`:** counts as on only when the tenant toggle resolves successfully and is `true`; any other result keeps the public link.
  - **`QuoteLocator`:** the portal variant also accepts an optional pre-resolved `viewer`, so the accept route does not resolve it twice.
  - **Portal-user deletion subscriber:** `customer_accounts.user.deleted` is ephemeral, so the handler logs and reports failures without rethrowing; retention remains the backstop (§ Module coupling).
  - **Integration tests:** TC-SALES-QV-014 belongs to Phase 5 and is not part of PR 2.
- PR 2 security review (0 Critical / 0 High / 0 Medium / 3 Low / 4 Info). Fixes: (1) `buildPortalLoginHref` and `resolvePortalPostLoginHref` validate the org slug with the new `sanitizePortalOrgSlug` (`[A-Za-z0-9_-]{1,200}`, a superset of the directory slug rule) and fall back to `/` otherwise, closing an open redirect from the `(frontend)` catch-all for a path such as `/%5Cevil.com/portal/quotes`; (2) a route test proves a staff `POST /api/sales/quotes/convert` cannot pass `acceptance` to `sales.quotes.convert_to_order`; (3) the portal `views` and `objections` POSTs apply a per-customer-user limit `SALES_QUOTE_VIEW_PORTAL_USER` (60/min, keyed by `auth.sub`, fail-open) right after customer auth and before the viewer, person-profile and quote lookups; the per-quote limits are unchanged. Info items accepted as-is: accept needs only `portal.quotes.accept` (per spec); `linkTarget` reveals portal routing to sales staff; the portal routes do not check `portal_enabled`, like the other portal APIs; the portal accept limiter fails open.
- PR 2 code review round 1. Fixes: the portal detail page sends the accept `POST` through `useGuardedMutation` (global mutation guards and `retryLastMutation`) and formats dates with the portal locale; `resolveQuotePortalLink` reports an unexpected failure (`sales.quote_portal_link_resolution_failed`) while planned misses stay at `info`; the integration helper restores the previous `portal_enabled` override instead of clearing it. Request-path cost on top of the customer session check every portal API runs (the feature check reads the customer RBAC cache; an ACL load only on a miss): list 3–4 statements (portal user, person profile for company contacts, count, page); detail 7–9 (portal user, person profile, quote, lines, adjustments and organization in parallel, the tracking-and-objection query, logo; `canAccept` is a second RBAC call that hits the same cache); accept = portal user, person profile, the locked quote read with the visibility filter, then the convert command as for the public accept, plus the post-commit order lookup; views = portal user, person profile, quote, then the public start's settings, objection-and-count and insert statements with the advisory lock and the purge-slot claim; objections = portal user, person profile, quote, objection insert and the open-visit delete. Accepted gaps in TC-SALES-QV-010: the `viewer_label` ciphertext check runs only when tenant encryption is on, the `acceptance.via` check only when the action-log payload is readable (otherwise a `coverage-gap` annotation), and the pre-migration-tenant backfill case is covered by unit tests only.
- PR 2 code review rounds 2–3 (no Medium+). Fixes: the portal quote list renders a load error once and selects only the eight list columns (no snapshot decryption per row); the `sales_quotes_sent_to_email_hash_idx` index moved to its own non-transactional migration (`Migration20261203120840_sales_quotes_sent_to_email_hash_idx`, `create index concurrently`, like the module's other `sales_quotes` index), while `Migration20261203120839` keeps only the nullable column; TC-SALES-QV-010 sends the cross-site accept as a user who may accept, so the 403 can only come from the cross-site check. Kept as is: portal links still need `PLATFORM_PORTAL_BASE_URL` in production even when the organization has a custom domain (documented in `UPGRADE_NOTES.md`).
