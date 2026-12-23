# Storefront Application

| Field | Value |
|-------|-------|
| **Status** | Specification (rev 3 — assisted selling surfaces) |
| **Created** | 2026-08-14 |
| **Suite** | [Ecommerce Suite Roadmap](./2026-08-14-ecommerce-suite-roadmap.md) — spec 10, Phase 4 |
| **Deliverables** | `apps/storefront`, `@open-mercato/storefront-ui` |
| **Depends on** | [Storefront Public API](./2026-08-14-storefront-public-api.md), [Cart Module](./2026-08-14-cart-module.md), [Checkout Funnel](./2026-03-19-checkout-simple-checkout.md), [Merchandising](./2026-08-14-storefront-merchandising.md), [Customer Account](./2026-08-14-storefront-customer-account.md), [Assisted Selling](./2026-09-22-assisted-selling.md) |
| **Carries forward** | SPEC-029 v3 §14–18 and the app half of §24 |

---

## TLDR

**Key Points:**
- The reference storefront: a Next.js application consuming only the public HTTP API, with no dependency on `@open-mercato/core`. It proves the API contract is complete and gives tenants a real starting point rather than a specification to implement.
- Per [ADR-8](./2026-08-14-ecommerce-suite-roadmap.md#adr-8--the-storefront-shares-tokens-not-components) it may depend on a small, budgeted `@open-mercato/storefront-ui` — a deliberate softening of SPEC-029 v3 §14.2, which forbade all shared UI and would have meant a second independently-maintained accessible dialog, sheet and combobox. Two implementations of a focus trap is how WCAG regressions ship.
- Accessibility is a **gate, not a phase**: WCAG 2.2 AA is asserted by automated axe runs per route plus a manual keyboard and screen-reader pass, and a failure blocks the phase.
- The app is server-first: catalogue pages render on the server with buyer-aware caching, and only genuinely interactive surfaces — variant selection, filters, cart, checkout — are client components.
- Static pages (terms, privacy, about) are read through the public API's swappable `contentPageSource` seam rather than from the `content` module directly, and `ContentPageBody` renders both arms of the `body` union from day one — so the route survives a CMS module replacing the source without being rewritten.

**Scope:**
- `apps/storefront` route tree, data layer, state and SEO
- `@open-mercato/storefront-ui` with a CI-enforced size and dependency budget
- Component specifications for catalogue, PDP, filters, cart, checkout, account and content pages
- Design system, responsive strategy, WCAG 2.2 AA, performance budgets
- Playwright coverage

**Concerns:**
- Buyer-aware pricing fights static rendering: the same URL yields different prices per buyer, so naive ISR would serve one buyer's contract prices to another
- A small shared UI package drifts into a large one without an enforced budget
- Checkout is the most complex client surface in the suite and the least forgiving of a state bug

---

## 1) Overview

Everything upstream is a contract. This is the proof.

The application exists for three reasons: it validates that the public API is sufficient to build a real storefront (a specification cannot prove that); it gives adopters something to fork instead of something to implement; and it is where accessibility, responsiveness and performance stop being aspirations in a document and become measured properties.

---

## 2) Problem Statement

### 2.1 An API without a consumer is unproven

Specs 4, 5 and 7 define payloads and endpoints. Nothing demonstrates that a storefront can be built from them, and the gaps only surface during construction — a missing field on a payload, an endpoint that needs one more filter, a flow that requires an extra round trip.

### 2.2 Zero shared UI was the wrong constraint

SPEC-029 v3 §14.2 required the storefront to depend on none of `@open-mercato/core`, `@open-mercato/ui` or `@open-mercato/shared`, and to re-implement primitives "following the same design token conventions". The bundle-isolation goal is right; the total prohibition is not. Re-implementing Dialog, Sheet, Combobox and their focus management, escape handling, ARIA wiring and reduced-motion behaviour a second time means maintaining two accessibility implementations and fixing every bug twice.

### 2.3 Buyer-aware pricing versus static rendering

A B2B storefront cannot statically render a product page: the price depends on who is asking. Standard Next.js ISR would cache one buyer's page and serve it to the next. This has to be designed for rather than discovered at launch.

---

## 3) Architecture

### 3.1 Packages

```
apps/storefront/                      Next.js 15, React 19, Tailwind 4
  └── depends on: @open-mercato/storefront-ui   (only internal dependency)

packages/storefront-ui/               NEW — tokens + accessible primitives
  └── depends on: react, clsx, tailwind-merge, class-variance-authority,
                  @radix-ui/* (only where already used by @open-mercato/ui)
      MUST NOT depend on @open-mercato/{core,ui,shared}
```

### 3.2 `@open-mercato/storefront-ui` budget

Enforced in CI; a breach fails the build.

| Constraint | Limit |
|---|---|
| Minified + gzipped, full package | 45 kB |
| Runtime dependencies | The list above; nothing added without a spec amendment |
| Imports from `@open-mercato/*` | Zero, asserted by a lint rule |
| Server-only or Node built-in imports | Zero |
| Exported components | 24 |

**Contents:** design tokens (shared with the admin DS as CSS custom properties, not as code), `Button`, `Badge`, `Input`, `Select`, `Checkbox`, `RadioGroup`, `Dialog`, `Sheet`, `Popover`, `Tooltip`, `Tabs`, `Accordion`, `Skeleton`, `Spinner`, `Toast`, `Combobox`, `Pagination`, `Breadcrumbs`, `VisuallyHidden`, `SkipLink`, `AspectRatio`, `Separator`, `Alert`, `Card`.

Everything commerce-specific — `ProductCard`, `VariantSelector`, `FilterSidebar` — lives in the app, not the package. The package is generic primitives only, or it becomes a second design system.

### 3.3 Rendering strategy

| Route | Anonymous | Authenticated |
|---|---|---|
| Home | Server, ISR 60s, cached per audience digest | Server, dynamic, `private` |
| Category / listing | Server, ISR 30s per audience digest | Server, dynamic, `private` |
| PDP | Server, ISR 60s per audience digest | Server, dynamic, `private` |
| Search | Server, dynamic | Server, dynamic |
| Cart | Client, always live | Client, always live |
| Checkout | Client, always live | Client, always live |
| Account | Client, always live | Client, always live |
| Content page | Server, ISR 300s, **shared** | Server, ISR 300s, **shared** |
| Assisted-selling tray / panel | Client, always live, lazy | Client, always live, lazy |

**The rule:** anonymous responses may be shared and cached; authenticated responses are per-request and never enter a shared cache. The app reads `buyer.isAuthenticated` from `/context` at the edge and picks the path. Any CDN in front must be configured to vary on the session cookie or bypass on its presence — this is a **deployment requirement**, documented in the app README, because getting it wrong reproduces spec 4 R1 outside the platform's control.

**The assisted-selling row is client-only and lazily loaded**, for a budget reason as much as a correctness one. A conversation panel is a live, authenticated-by-token surface that can never be cached, so it follows the cart and checkout rows. But it also must not exist in the catalogue bundle: §9 budgets catalogue routes at 180 kB, and the overwhelming majority of sessions never open a conversation at all. The tray and the panel are dynamically imported and mount only after `GET /thread` reports one exists — which also means no polling starts for a visitor who has no thread (assisted selling §6.2, R7 there).

**Content pages are the one row that ignores the rule**, in both directions: they are cached and shared identically for anonymous and authenticated visitors, and the CDN requirement above does not apply to them. That is safe for a narrow and verifiable reason — the payload contains no buyer-dependent field at all (public API §4.6), a property asserted by that spec's contract suite rather than assumed here. The exception has to be stated explicitly, because "cached the same for a logged-in buyer" is otherwise indistinguishable from R1's failure mode on inspection, and a reader who cannot tell the two apart will eventually turn one into the other.

### 3.3a Field mode (offline), added 2026-09-22

Resolves §14 Open Question 4. Full design: [Offline Field Mode](./2026-09-22-offline-field-mode.md).

None of the rows above are exempted for a disconnected buyer, and none of them is what field mode is. A buyer with no signal gets a **separate, fully client-rendered route subtree** (`/field/*`) layered over a server-built, buyer-priced offline pack — not this table's server-first rendering extended to work without a server, which §2.3 already established cannot be done honestly for a buyer-aware page. The distinction matters because it is exactly the mistake this spec's own §2.2 rejected once already, in the other direction: SPEC-029 v3 tried to solve UI reuse by reimplementing everything twice; a naive "offline mode" would solve connectivity by pretending one rendering strategy covers both cases.

`/field/*` is precached by a service worker scoped to its own shell only — it registers no fetch interception for `/products`, `/categories`, `/search`, or any other row in the table above, so R1's isolation guarantee is untouched by field mode's existence. It carries its own JS budget (§9) rather than counting against catalogue or checkout, and its components are commerce-specific and live in the app (§5.8), consistent with ADR-8.

### 3.4 Data layer

```typescript
// src/lib/api.ts
export async function storefrontFetch<T>(path, opts?): Promise<T>
```

Carried forward from SPEC-029 v3 §14.3, with changes:

- Forwards the incoming `Host`, `X-Locale`, session cookie and cart token
- `next: { revalidate, tags }` only when the request is anonymous; authenticated requests are `cache: 'no-store'`
- Typed errors: `StorefrontApiError`, `StorefrontVersionConflictError` (409 on cart and checkout), `StorefrontLockedError` (423), `StorefrontPriceChangedError` (409 `price_changed` at submit)
- Never throws raw; every call site handles a typed error

The three checkout-specific error types exist because those states are user-facing flows, not failures: a price change needs a re-confirmation UI, a lock needs a redirect back to checkout, a version conflict needs a silent refetch and retry.

---

## 4) Route Tree

```
apps/storefront/src/app/
├── layout.tsx                    StoreContextProvider, branding SSR, skip link
├── page.tsx                      Home — merchandising placements home.main
├── products/[handle]/page.tsx    PDP
├── categories/[slug]/page.tsx    Category landing + listing + enrichment
├── collections/[slug]/page.tsx   Collection landing
├── search/page.tsx               Search results
├── cart/page.tsx                 Cart
├── checkout/
│   ├── page.tsx                  Funnel host; step from the session
│   └── [token]/confirmation/page.tsx
├── account/
│   ├── page.tsx                  Overview
│   ├── orders/page.tsx  ·  orders/[id]/page.tsx
│   ├── quotes/page.tsx  ·  addresses/page.tsx  ·  profile/page.tsx
│   ├── shopping-lists/page.tsx  ·  saved-carts/page.tsx
│   └── company/{page,buyers,approvals,credit,price-list}.tsx   (B2B)
├── (auth)/{login,register,forgot-password,reset-password}/page.tsx
├── pages/[slug]/page.tsx         static pages via /pages/:slug (public API §4.7)
├── field/                        Field mode — client-only, precached subtree (§3.3a)
│   ├── page.tsx                  Enable / pack status / last-synced-at
│   ├── catalog/{page,[handle]}.tsx   Browse the offline pack
│   ├── cart/page.tsx             The local outbox, reviewed like a cart
│   └── sync/page.tsx             Reconciliation screen, shown on reconnect
├── sitemap.ts  ·  robots.ts      per store, from the public API
├── not-found.tsx  ·  error.tsx  ·  global-error.tsx
```

`sitemap.ts` and `robots.ts` resolve SPEC-029 v4 Open Question 6 in favour of the app: Next.js generates them natively from paginated API reads, and `store.settings.seo.robotsTxt` supplies the robots body. The page half comes from `GET /pages` (public API §4.6) — a static page absent from the sitemap is a static page nobody finds. *(The public API spec's own Open Question 1 still records this as undecided from its side; the two want reconciling, and nothing in this spec changes if it lands there instead — only where the pagination loop lives.)*

---

## 5) Components

Carried forward from SPEC-029 v3 §15 with the additions the suite requires. Behaviour and ARIA requirements below are normative.

### 5.1 `VariantSelector`

Renders one `OptionGroup` per `optionSchema.options`; resolves selections to a variant; emits price and availability on change.

- `select` with ≤ 8 choices → chips or colour swatches; > 8 → native `<select>`
- Unavailable combinations rendered **disabled, not hidden** — hiding them makes the option set change shape under the user
- Disabled state carries a non-colour indicator (strikethrough), not colour alone
- `role="radiogroup"` with `aria-labelledby`; chips `role="radio"` with `aria-checked`; arrow-key roving tabindex; `Space`/`Enter` selects
- Colour swatches carry the colour name in `aria-label`
- Selecting an option recomputes availability across all other dimensions

### 5.2 `AddToCart`

New in this spec — v3 had no cart.

- Quantity input honouring `quantityRules` (min, max, increment); an invalid quantity is refused with the nearest valid values offered, never silently rounded (cart spec §5.5)
- Shows `nextTier` for B2B: "100 units — 8,40 zł each, save 12%"
- Optimistic add with rollback on failure; disabled while in flight
- Result announced in an `aria-live="polite"` region — a silent cart update is invisible to a screen-reader user
- Sends an `Idempotency-Key` so a double-tap adds once

### 5.3 `PriceDisplay`

- Normal: `129,00 zł`. Promotional: struck original plus current in the accent colour
- Tax label per `taxMode`: `incl. VAT` / `excl. VAT`
- **Omnibus:** when promotional, renders `lowestPriorAmount` with its statutory label — a legal requirement, not a design choice
- `<del>` and `<ins>` with descriptive `aria-label`s, so the discount is conveyed by more than visual strikethrough

### 5.4 `FilterSidebar` / `FilterSheet`

Desktop sticky sidebar; mobile slide-over closing on apply. `CategoryFilter` as an indented tree; `PriceRangeFilter` as two number inputs plus a track, debounced 500 ms, validating min ≤ max; `TagFilter` and `OptionFilter` as counted toggles; `FilterChips` for active filters, each removable with a descriptive label.

Result-count changes announced via `aria-live="polite"`.

### 5.4a `SortControl`

*Added 2026-09-16.*

- **Options are rendered from what the listing response advertises, never hard-coded** — the same rule `CheckoutStepper` (§5.5) already applies to steps, for the same reason: the set is server-decided and the client has no way to know it. A channel configured with `price_sort_fallback: 'unavailable'` (public API §6.3) omits `price_asc`/`price_desc` from its available sorts past the listing cap, and a control holding its own literal list of six options would keep offering a sort the server will not perform.
- An inbound `?sort=` the response did not honour renders as the sort the server actually applied, with a one-line note that the requested order is not available for this catalogue — not as an error, and not silently. A buyer following a shared `?sort=price_asc` link must still land on the catalogue.
- The note is rendered from `X-Sort-Unavailable` / `X-Sort-Approximate`, so the two degradations read differently: one says the sort is not offered here, the other that the order is approximate. A header no one surfaces is the failure this bullet exists to prevent.
- The active sort is reflected in the URL and restored from it; changing it resets pagination to page 1.
- Rendered as a labelled `<select>`; its change announces the new result order through the same `aria-live="polite"` region §5.4 uses for result counts.

### 5.5 `CheckoutStepper`

New in this spec. Renders the step machine (checkout §5.2) from the session.

- Steps derived from the session, never hard-coded — a digital cart genuinely has no delivery step
- Backward navigation always permitted before submit
- An address change invalidating a rate returns the buyer to `delivery` **with the reason shown**
- `StorefrontPriceChangedError` on submit renders a diff of what changed and requires explicit re-confirmation
- Submit disabled while in flight; the idempotency key persists across a page reload in `sessionStorage`
- `aria-current="step"`; the step region is an `aria-live` landmark

### 5.6 Others

`ProductCard`, `ProductGrid`, `ProductSkeleton`, `AvailabilityBadge`, `ImageGallery`, `SearchDialog`, `MiniCart`, `BlockRenderer` (merchandising blocks), `ReorderPreview`, `ApprovalCard`, `PriceListTable`.

`AvailabilityBadge` renders **nothing** for `not_tracked` — availability spec R5 forbids presenting an uncounted item as "in stock".

### 5.7 `ContentPageBody`

New in this revision. Renders `StorefrontPage.body` (public API §5.5), a discriminated union.

- `format: 'html'` → rendered as received. The payload is sanitized server-side (public API R10) and the app **does not** re-sanitize: a second, differently-configured sanitizer is how two allowlists drift until one of them is the weaker one, and the weaker one is the one that matters
- `format: 'blocks'` → delegated to `BlockRenderer` (§5.6), the same component merchandising placements use
- An **unrecognized `format`** renders the page title plus a neutral fallback and reports through the app's error boundary. It never renders `value` as markup. A CMS may introduce a third arm against a storefront deployment that predates it, and the failure mode for that has to be a degraded page rather than an injection (R9)
- Body headings are offset so the page's own `<h1>` stays unique (§8), which authored content will otherwise break the first time someone starts a page with a heading

The component exists so that the `format` branch lives in exactly one place. Inlining it in `pages/[slug]/page.tsx` works until a second surface — a CMS-backed landing page, a help article embedded in account — needs the same union, at which point the fallback behaviour gets reimplemented and one copy forgets the unknown-arm case.

### 5.8 Field mode components

Added 2026-09-22, resolving §14 Open Question 4. Full behavioural spec: [Offline Field Mode](./2026-09-22-offline-field-mode.md) §3–§6. These are app-level, commerce-specific components under `field/` (§4) — not additions to `@open-mercato/storefront-ui`, per ADR-8.

`OfflinePackStatus` — enable/disable, last-synced-at, the "prices as of `generatedAt`, offline" banner (offline spec §3.2), and the local passcode/biometric gate prompt (offline spec §6). `OfflineCatalog` / `OfflineProductCard` — browse the pack; renders `priceTiers` and `quantityRules` from the pack entry, never recomputed. `OutboxReview` — the local queue, reviewed like `CartLine`s before a connection exists to submit them. `SyncReconciliation` — shown on reconnect; renders the replay result through the **same** `PriceDisplay` (§5.3), `priceChanges` and merge-summary visual pattern the cart page already uses for a guest→customer merge (§12), per the offline spec's explicit rule against a second reconciliation screen — it is not a new visual pattern, only a new trigger for the existing one. Its data comes from the offline spec's `reconcileOfflineReplay` (offline spec §4.3), not from a server `mergeSummary`: a replay is a plain `bulkAdd`, so where a queued line was already in the cart the screen shows the queued quantity as added to it. Replay runs through this app's server route handlers, which read the cart-token cookie and resolve the assortment scope server-side (R7; offline spec §3.3).

None of these four components render inside `/field/*` at any URL outside that subtree, and none of the catalogue, PDP, cart or checkout components (§5.1–§5.7) import from `field/` — the boundary in §3.3a is structural, not a convention.

### 5.9 `ProposalTray`

*Added 2026-09-22. Renders proposals addressed to this basket ([Assisted Selling](./2026-09-22-assisted-selling.md), cart spec §7a). The data model is spec 5's and spec 13's; this section is the surface only.*

A dismissible tray anchored to the cart affordance, opening into a drawer. It is where "someone suggested these" lives, and it is deliberately not the cart page: a suggestion the buyer has not accepted is not in the basket, and rendering it inside the basket would say it is.

- **Each proposal renders as a card with per-line accept/reject.** A checkbox per line, accepted by default, plus a whole-proposal accept and reject. Partial acceptance is the common case, not the edge case.
- **Acceptance is two requests and the UI must show why.** `preview` returns a diff and a short-lived token; the drawer renders that diff — proposed price, price now, delta, and any line that became unavailable — and only then enables the confirm. A proposal whose prices have not moved still passes through the preview; it simply shows no deltas.
- A `409 proposal_changed` on confirm re-renders the fresh diff in place with the new token, and says the suggestion changed while it was open. It is not an error state and must not read as one.
- An expired proposal stays in the tray, visibly expired, with its accept controls removed rather than disabled-and-unexplained.
- **Who proposed it is always shown** — the participant's name for a rep, and an unambiguous agent label for AI. A suggestion with no visible author is indistinguishable from the store's own merchandising, which it is not.
- Totals shown are the proposal's own. The tray never displays a combined "your cart plus this" figure: that number does not exist until the merge re-prices, and showing a computed preview of it would be the storefront doing arithmetic, which is what ADR-2 forbids one layer down.
- Result announced through the same `aria-live="polite"` region §5.2 uses for cart updates. A proposal arriving while the buyer is elsewhere on the page is announced once, politely, never `assertive` — it is a suggestion, not an error.
- The drawer is a `Dialog`/`Sheet` with focus trapped and returned to the trigger; `Escape` closes; the confirm submits on `Cmd/Ctrl+Enter`.
- Touch targets on the per-line checkboxes meet the 44×44 minimum (§7).

### 5.10 `AssistedSellingPanel`

*Added 2026-09-22.*

The conversation itself — messages both ways, with proposals appearing inline in the timeline rather than in a parallel list.

- **Mounted only when a thread exists.** `GET /thread` returning `404` renders nothing and starts no transport. An entry point to *open* a conversation appears only when the store's resolved mode permits it.
- **Transport is SSE with a runtime fallback to polling, and the fallback is mandatory.** A CDN sits in front of this application (§3.3, R1), so the stream may be present in the browser and blocked or buffered in transit — a failure a capability check cannot see. The client degrades to polling on connection failure and on heartbeat timeout, and recovers to streaming on a later attempt. Until the stream ships (assisted selling Phase 5) the client polls only.
- **The transport carries a signal, never content.** `{ cursor, changed, threadUpdatedAt, proposalIds }` and nothing else; the client re-reads the thread and the proposals through the API. This is R4's rule — *the server is authoritative; the client renders session state and never derives it* — applied to a second surface.
- Polling is adaptive: 5 s while the tab is visible **and** a rep is present, 30 s while visible otherwise, suspended while hidden, backing off after a run of unchanged responses, jittered on every schedule.
- **Presence disclosure is not a design choice and not a store setting.** See R11.
- **AI disclosure is not either.** While the thread payload lists an `ai_agent` participant, the panel renders a persistent "you are talking to an AI assistant" notice — outside the collapsible message list, like rep presence — linking to the store's privacy copy that names the model provider, and every AI-authored message carries an AI label ([assisted selling](./2026-09-22-assisted-selling.md) §4.2, EU AI Act Art. 50). AI messages render as plain text, never as HTML.
- New messages announced through `aria-live="polite"`; the message list is a labelled region with a stable heading so a screen-reader user can navigate to it; the composer is a labelled `textarea` submitting on `Cmd/Ctrl+Enter`.
- An unavailable AI or an absent rep produces silence, not an error banner. The buyer was never promised an answer within a deadline.

---

## 6) Design System

Target aesthetic: minimalist commerce — generous whitespace, restrained type, subtle motion.

| Usage | Class |
|---|---|
| Page title | `text-4xl font-light tracking-tight` |
| Section heading | `text-2xl font-semibold` |
| Card title | `text-sm font-medium` |
| Body | `text-base` |
| Meta | `text-xs text-muted-foreground` |
| Price | `text-lg font-semibold` |

Container `max-w-7xl mx-auto px-4 sm:px-6 lg:px-8`; section gap `py-12 sm:py-16`; card gap `gap-4 sm:gap-6`.

Tokens come from the store's branding (SPEC-029 §7) applied as CSS custom properties, SSR-injected to avoid FOUC. `--primary` for CTAs and focus rings, `--accent` for promotional emphasis, `--muted` for secondary text.

Motion: image hover `scale-[1.03]` over 300 ms; filters 200 ms; no full-page transitions, skeletons instead. Every transition wrapped in `@media (prefers-reduced-motion: reduce)`.

**Same rules as the admin DS apply here:** no hardcoded Tailwind status colours, no arbitrary values, no `dark:` overrides on semantic tokens, no hex in `className`.

---

## 7) Responsive Design

Mobile-first; desktop is the enhancement.

| Breakpoint | Grid | Filters | Navigation |
|---|---|---|---|
| `< 640` | 2 columns | Sheet | Hamburger, full-screen |
| `640–1024` | 3 columns | Sheet | Condensed bar |
| `≥ 1024` | 4 columns | Sidebar | Full bar with mega-menu |

Touch targets minimum 44×44 CSS px. The PDP is a single column below `lg` with the gallery first. Checkout is single-column throughout, at every width — a two-column checkout measurably increases abandonment on mobile and gains nothing on desktop.

---

## 8) Accessibility — WCAG 2.2 AA

A gate, not a phase.

**Automated:** `axe-core` via Playwright on every route in both anonymous and authenticated states, at mobile and desktop widths. Zero violations at `serious` or `critical`. Runs in CI on every PR touching the app.

**Manual, per release:**
- Full keyboard traversal of browse → PDP → variant → cart → checkout → confirmation, without a mouse
- Screen-reader pass (VoiceOver and NVDA) over the same journey
- 200 % zoom without horizontal scroll or content loss
- `prefers-reduced-motion` and `prefers-contrast` honoured

**Structural requirements:** one `<h1>` per page with a correct heading order; landmarks (`banner`, `navigation`, `main`, `contentinfo`); skip link as the first focusable element; visible focus on every interactive element; focus trapped in dialogs and returned to the trigger on close; form errors associated via `aria-describedby` and announced; `aria-live="polite"` for cart updates, filter counts and checkout step changes, `assertive` for errors; all content conveyed by colour also conveyed another way.

**WCAG 2.2 specifically:** target size (2.5.8), focus not obscured (2.4.11) — relevant with a sticky header, dragging alternatives (2.5.7) for the price range slider, consistent help (3.2.6), and redundant entry (3.3.7) — the billing address must not have to be retyped when it equals shipping.

---

## 9) Performance Budgets

| Metric | Target |
|---|---|
| LCP, home and category | < 2.5 s (mobile, 4G) |
| CLS | < 0.1 |
| INP | < 200 ms |
| TTFB, cached anonymous | < 200 ms |
| JS, first load, catalogue routes | < 180 kB gzipped |
| JS, first load, checkout | < 250 kB gzipped |
| JS, `/field/*` precached shell | < 220 kB gzipped, added 2026-09-22 |
| `@open-mercato/storefront-ui` | < 45 kB gzipped |

`/field/*`'s budget is separate from, not additive to, the catalogue and checkout rows: it is a route-level chunk a normal buyer never downloads, so it does not count against either of them — but it must ship everything it needs in one precached shell rather than fetching pieces on demand, since it cannot lazy-load a chunk it doesn't already have once the device is offline (Offline Field Mode §3.4).

Techniques: `priority` on the first four product images; explicit aspect ratios on every image container; server components by default with client boundaries only where interaction demands them; route-level code splitting so checkout weight never loads on the catalogue; fonts self-hosted with `font-display: swap` and preloaded.

Budgets are enforced in CI by a bundle-size check. A breach fails the build.

---

## 10) SEO

Per-page `generateMetadata` from the API payload's `seo` block; canonical URLs from the primary domain binding; `hreflang` across `supportedLocales`; Open Graph and Twitter cards. Content pages use the same path — `StorefrontPage.seo` carries `noindex`, so a merchant can publish a page that is linkable but unindexed without the app needing a second mechanism.

Structured data: `Product` with `Offer` (price, currency, availability, `priceValidUntil`), `BreadcrumbList`, `Organization`, `ItemList` on listings, `WebSite` with `SearchAction`.

**Structured data uses anonymous pricing only.** Emitting a logged-in B2B buyer's contract price into `Product`/`Offer` markup would publish confidential terms to any crawler or extension reading the page. Authenticated pages set `noindex` and omit price markup entirely.

---

## 11) Risks & Impact Review

| # | Risk | Severity | Failure scenario | Mitigation | Residual |
|---|---|---|---|---|---|
| R1 | Cached page serves another buyer's prices | **Critical** | An authenticated B2B page is cached by ISR or a CDN and served to an anonymous visitor or a different customer. | Authenticated requests are `no-store` end to end; ISR only for anonymous, keyed on the audience digest; a CDN configuration requirement documented in the README; a Playwright test asserts an anonymous request after an authenticated one gets anonymous prices | Medium — the CDN is outside the repo's control; documented as a deployment requirement rather than assumed |
| R2 | Contract pricing in structured data | **High** | A B2B buyer's negotiated price is emitted into `Product`/`Offer` JSON-LD and read by a crawler or browser extension. | Structured data uses anonymous pricing only; authenticated pages `noindex` and omit price markup (§10); asserted by test | Low |
| R3 | `storefront-ui` scope creep | Medium | The package accumulates commerce components and becomes a second design system to maintain. | Hard CI budget: 45 kB, 24 exports, a fixed dependency list, zero `@open-mercato/*` imports; commerce components live in the app | Low |
| R4 | Checkout state bug loses an order | **High** | A client-side state error resubmits, loses the version, or shows a completed checkout as failed. | Server is authoritative — the client renders session state and never derives it; typed errors for 409, 423 and `price_changed`; the idempotency key survives reload in `sessionStorage`; a Playwright suite covers reload, back-button and double-submit at every step | Low |
| R5 | Accessibility regression after launch | Medium | A later change breaks focus management; nobody notices until a user complains. | axe runs per route on every PR; the manual pass is a release gate, not a one-off audit | Low |
| R6 | Bundle growth degrades LCP | Medium | Incremental client components push catalogue routes past budget and mobile LCP misses target. | Per-route CI bundle budgets; server components by default; checkout code split away from catalogue | Low |
| R7 | Cart token exposure in the client | **High** | The cart token is stored where another script can read it, or lands in a URL and leaks via referrer. | httpOnly cookie set by a server route handler; never in `localStorage`, never in a URL (cart spec R6); the app never reads the raw token in client code | Low |
| R8 | Branding FOUC | Low | Store colours apply after hydration and the first paint is unbranded. | Branding SSR-injected into `<head>` (SPEC-029 §7.2); runtime `setProperty` reserved for the admin preview | Low |
| R9 | A new body format renders as raw markup | Medium | A CMS replaces the page source and emits a `body.format` this storefront predates; a permissive fallback passes `value` to `dangerouslySetInnerHTML` and renders unsanitized author content, or renders a serialized object. | `ContentPageBody` switches exhaustively and falls through to a neutral fallback, never to raw `value` (§5.7); a test asserts an unknown format renders no markup originating from `value` | Low |
| R10 | Field mode's service worker reintroduces R1 | **High** | A scoped-for-`/field/*` service worker is later broadened, deliberately or by a careless edit, into a generic cache-first strategy that intercepts `/products` or `/categories` — the exact buyer-aware-pricing leak R1 exists to prevent, delivered through a mechanism R1's own mitigations don't cover. | Precache scope is structurally limited to the `/field/*` shell (§3.3a); a test asserts the registered service worker intercepts no route outside that subtree. Full risk detail and the pack/outbox threat model: [Offline Field Mode](./2026-09-22-offline-field-mode.md) §9 | Low |
| R11 | Presence — of a rep or of an AI — rendered as a dismissible nicety | **High** | A named employee is in the buyer's conversation, able to see the basket they are proposing against, and the storefront renders that as a banner the buyer can close — or renders it only while the panel is open, so a buyer who collapsed the panel is observed with nothing on screen saying so. Under GDPR the merchant is the controller and the buyer has not been informed. | The participant list is part of the thread payload and the panel renders a rep participant's presence **persistently while that participant is present**, not as a transient toast and not only inside the open panel. It is not attached to a store setting, because [assisted selling](./2026-09-22-assisted-selling.md) §5.6 deliberately has no column that could switch it off. The same rule covers an `ai_agent` participant: the AI notice is persistent while the AI is in the thread, and each AI message is labelled, because being told you are talking to an AI is a transparency obligation of its own (EU AI Act Art. 50). Asserted by test: a rep joins, the buyer's viewport shows the disclosure, and collapsing the panel does not remove it; the same for the AI notice on a thread in `mode: 'ai'` | Low |
| R12 | Conversation surfaces inflate the catalogue bundle | Medium | The tray and panel are imported statically "because they are small", and every catalogue route carries a live-transport client component that almost no session uses. The 180 kB catalogue budget is missed and mobile LCP with it. | Both are dynamically imported and mount only after `GET /thread` reports a thread exists (§3.3); the per-route CI bundle budget of §9 covers catalogue routes and fails the build on a breach, so a future static import is caught by the existing gate rather than by a new one | Low |
| R13 | Storefront derives proposal state the server owns | Medium | The tray computes "expired" from `expires_at` against the browser clock, or renders a combined "your cart plus this proposal" total by summing locally. The first shows a buyer an accept button the server will refuse, or hides one it would have honoured; the second shows a total that does not exist until the merge re-prices, and will differ from it. | Proposal status is rendered from the server's value and the tray shows only the proposal's own totals (§5.9) — the same rule §5.4a and §5.5 already apply to sort options and checkout steps. A test sets a client clock past `expires_at` on a proposal the server still reports live and asserts the control follows the server | Low |

---

## 12) Test Coverage

Playwright, headless, against a seeded fixture store. Renumbered from SPEC-029 v3's `TC-SF-*`.

**Browse:** home renders merchandising blocks; product card navigates to PDP; category page shows enrichment, filters and products; filter by category updates the URL and results; chip removal clears; search filters; pagination; sort; collection page.

**Sort (§5.4a):** the control renders exactly the options the listing response advertises and no others; a response omitting `price_asc`/`price_desc` produces a control without them; an inbound `?sort=price_asc` against such a response lands on the catalogue in the server's applied order with the unavailable note shown, never on an error page; `X-Sort-Approximate` and `X-Sort-Unavailable` render as distinguishable notes; changing the sort updates the URL and resets to page 1.

**PDP:** variant selector renders for a configurable product; selecting all options updates price and availability; unavailable combinations are disabled and not hidden; gallery keyboard and swipe navigation; breadcrumbs; related products; `priceTiers` for a B2B buyer.

**Cart:** add from PDP and from the grid; quantity change re-prices at a tier boundary; increment violation refused with valid values offered; remove; promotion code apply and remove; price-change disclosure; mini-cart; persistence across reload; guest→customer merge on login shows the merge summary.

**Checkout:** full B2C purchase to confirmation; full B2B on-account purchase; over-threshold routes to approval; address change invalidates the rate and says why; price change at submit requires re-confirmation; double-submit creates one order; reload mid-checkout resumes at the right step; browser back does not corrupt state; payment failure surfaces recoverably (R4).

**Account:** order history within scope; a colleague's order is not visible under `own`; reorder preview shows every difference class and creates a cart only on confirm; address CRUD; shopping-list add with a quantity and add-all-to-cart; B2B approvals inbox decision; price-list export.

**Buyer isolation:** an anonymous request following an authenticated one for the same URL returns anonymous prices (R1); structured data on an authenticated page carries no price (R2).

**Content pages:** a published page renders at `/pages/<slug>` with its SEO metadata and appears in the sitemap; an unpublished or unknown slug renders the app's 404 rather than an error; an `html` body renders its sanitized content; a `blocks` body renders through `BlockRenderer`; an unknown `body.format` renders the fallback and no markup originating from `value` (R9); a footer menu item with `target_type: content_page` resolves to the right URL; the same page is byte-identical for an anonymous and an authenticated buyer (§3.3's exception).

**Field mode:** service worker intercepts no route outside `/field/*` (R10); the offline pack is unreadable without the local passcode/biometric gate even with the device unlocked; a replay against an expired cart transparently lands in a new one; reconciliation renders through the existing `PriceDisplay`/`priceChanges`/merge-summary visual pattern, not a second screen; replay never exposes the cart token or an assortment scope to client code. Full suite: [Offline Field Mode](./2026-09-22-offline-field-mode.md) §10.

**Assisted selling (§5.9, §5.10):** the tray and panel are absent, and no transport starts, for a session with no thread; a proposal arriving renders in the tray with its author shown; per-line selection accepts only the selected lines and the rest are reported as declined; the preview diff renders before the confirm is enabled, including for a proposal whose prices have not moved; a `409 proposal_changed` re-renders a fresh diff in place and does not read as an error; an expired proposal stays visible with its accept controls removed; the tray never renders a combined cart-plus-proposal total; a client clock past `expires_at` does not override the server's status (R13); proposal and message arrivals announce through `aria-live="polite"` and never `assertive`; the drawer traps focus, returns it to the trigger, closes on `Escape` and confirms on `Cmd/Ctrl+Enter`; accepting from the tray is reflected in the cart and in the mini-cart without a reload.

**Assisted-selling transport:** the polling client suspends while the tab is hidden and backs off after unchanged responses; **with the stream blocked in transit rather than absent from the browser, the client falls back to polling at runtime and recovers to streaming on a later attempt** — the case a capability check cannot see, and the reason the fallback is specified as runtime (§5.10); the transport response carries no message body, line or price, asserted against its shape.

**Presence disclosure (R11):** a rep joining a thread produces a persistent disclosure in the buyer's viewport; collapsing the panel does not remove it; no store setting suppresses it. The same for the AI notice on an AI-enabled thread, and every AI message renders with its AI label.

**Bundle (R12):** catalogue routes stay within the §9 budget with the assisted-selling surfaces present in the app, asserted by the per-route CI check.

**Accessibility:** axe zero serious/critical on every route in both auth states at both widths; keyboard-only traversal of the full purchase journey; skip link on first Tab; focus returns from every dialog; 200 % zoom without horizontal scroll.

**Performance:** Lighthouse CI on home, category and PDP meets §9; bundle budgets enforced per route.

---

## 13) Implementation Phases

### Phase 1 — Foundation
Scaffold, `@open-mercato/storefront-ui` with its CI budget, `storefrontFetch` with typed errors, `StoreContextProvider`, branding SSR, layout, skip link, error and not-found pages.

**Gate:** the package budget is enforced and passing; branding renders without FOUC.

### Phase 2 — Catalogue
Home with merchandising blocks, category, collection, PDP, search, filters, URL-synced filter state, content pages with `ContentPageBody`, sitemap and robots.

**Gate:** buyer isolation tests pass; catalogue bundle and LCP budgets met; content pages appear in the sitemap and an unknown `body.format` degrades rather than injects.

Content pages sit here rather than in a phase of their own because they are what the sitemap and the footer navigation need in order to be complete, and both ship in this phase. They depend on public API Phase 4.

### Phase 3 — Cart
Cart page, mini-cart, add-to-cart with quantity rules and tiers, promotion codes, price-change disclosure, merge summary, **and the assisted-selling tray and panel (§5.9, §5.10) with their polling transport**.

The tray sits here rather than in a phase of its own because it is an acceptance surface over the merge and price-change disclosure this phase already builds — `mergeSummary` and `priceChanges` are rendered by the same code whether they arrive from a guest→customer merge or from accepting a proposal. Real-time transport and presence arrive later, with [assisted selling](./2026-09-22-assisted-selling.md) Phase 5; until then the panel polls, which is the fallback path it must retain regardless.

**Gate:** cart Playwright suite passes including merge and tier boundaries; per-line proposal acceptance works end to end; no transport starts for a session without a thread; catalogue bundle budgets still pass with the surfaces present.

### Phase 4 — Checkout
Stepper, addresses, delivery selection, payment, review, submit with all three typed error flows, confirmation, B2B approval and on-account.

**Gate:** the full checkout suite passes including reload, back-button and double-submit at every step.

### Phase 5 — Account
Order history, detail, reorder preview, addresses, profile, shopping lists, saved carts, B2B company pages.

**Gate:** visibility scope respected in the UI; reorder preview surfaces every difference class.

### Phase 6 — Hardening
Full axe sweep, manual accessibility pass, Lighthouse CI, bundle budgets, cross-browser, README with the CDN deployment requirement.

**Gate:** WCAG 2.2 AA passes automated and manual; every performance budget met.

---

## 14) Open Questions

1. **Distribution** — the roadmap decided `apps/storefront` in the monorepo. Whether it *also* ships as a `create-app` preset (per `packages/create-app` template-sync rules) is unresolved; if so, the template-sync checklist applies from Phase 1.
2. **Image transformation** — spec 4 Open Question 4. Responsive `srcset` needs width variants; whether `storage-s3` provides them is unverified and blocks the LCP budget if it does not.
3. **Analytics and consent** — no analytics is specified. A real storefront needs GA4 or equivalent behind a consent banner, and consent interacts with `consent_flags` in checkout and promotions. Out of scope, and a real gap before a production launch.
4. ~~**PWA / offline** — the roadmap listed offline as a non-goal. Whether a service worker for asset caching alone is worth it is unaddressed.~~ **Resolved 2026-09-22.** This question's own premise does not hold — the word "offline" does not appear anywhere in `2026-08-14-ecommerce-suite-roadmap.md` prior to [ADR-11](./2026-08-14-ecommerce-suite-roadmap.md#adr-11--field-mode-assembles-offline-commits-online); there was no non-goal here to reverse, only an open question the roadmap had never actually foreclosed. Recorded as a discrepancy in this spec's own changelog rather than silently corrected. The resolution itself: offline is scoped as **field mode**, a client-only route subtree (`/field/*`) over a server-built, buyer-priced offline pack — not a service worker for asset caching, and not "the app works offline." Full design in [Offline Field Mode](./2026-09-22-offline-field-mode.md); see §3.3a and §5.8 below for what that adds to this spec's own surface.

---

## 15) Final Compliance Report

| Requirement | Status |
|---|---|
| No `@open-mercato/core` dependency | Enforced by lint; only `@open-mercato/storefront-ui` is permitted |
| `storefront-ui` isolation | Zero `@open-mercato/*` imports, asserted by lint; 45 kB and 24-export budget in CI |
| Design system rules | No hardcoded status colours, no arbitrary values, no `dark:` on semantic tokens, no hex in `className` |
| i18n | All copy through the locale files; no hard-coded user-facing strings |
| Accessibility | WCAG 2.2 AA as a phase gate: axe per route per PR, manual pass per release |
| Performance | Budgets enforced in CI; a breach fails the build |
| Security | Cart token httpOnly and never in a URL; authenticated responses `no-store`; structured data anonymous-priced only |
| API consumption | Only public endpoints; no privileged surface reachable from the app |
| Content pages | Read through `GET /pages/:slug`; the `content` module is never imported, so the source stays swappable. Body HTML is sanitized by the API and not re-sanitized here (§5.7); an unknown `body.format` degrades rather than rendering raw markup |
| Dialog UX | `Cmd/Ctrl+Enter` submits, `Escape` cancels, per root `AGENTS.md` |
| Field mode | A separate client-only subtree (`/field/*`) over a server-built offline pack, not this spec's server-first rendering extended offline (§3.3a); own bundle budget (§9); full spec: [Offline Field Mode](./2026-09-22-offline-field-mode.md) |
| Integration coverage | §12, shipping in the same change |

---

## 16) User Story Map (Prototype Input)

Added 2026-09-16 to support the `om-mockup-prototype` click-through. Derived from §4's route tree, §5's components, §6–§8's design, responsive and accessibility rules; no new scope. The actor is a storefront visitor unless stated.

**Not covered here.** The checkout funnel and the account area are routes in §4 and phases in §13, but their behaviour is specified by [Checkout Funnel](./2026-03-19-checkout-simple-checkout.md) and [Storefront Customer Account](./2026-08-14-storefront-customer-account.md), and their user stories live there. Repeating them would create a second, drifting copy of a flow this spec only hosts.

### Epic A — Landing and navigation

- **US-A1** — As a visitor, I want a home page assembled from the store's own merchandising placements, so that what I see first is what the merchant chose, not a fixed template.
  - AC: the page renders `home.main` placements; a store with none configured shows the catalogue entry points rather than an empty page.
  - AC: branding tokens are SSR-injected as CSS custom properties, so the first paint is already the merchant's palette and there is no flash of default styling (§6).
  - AC: the header carries a skip link as its first focusable element (§4, §8).

### Epic B — Browsing a catalogue

- **US-B1** — As a visitor, I want to filter a category listing and see how many products match, so that I can narrow a large catalogue without losing my place.
  - AC: filters render as a sidebar at `≥1024`, a sheet below it (§7); the grid is 4 / 3 / 2 columns across the three breakpoints.
  - AC: result-count and filter changes are announced through an `aria-live="polite"` region (§5.4).
  - AC: active filters are reflected in the URL and restored from it.

- **US-B2** — As a visitor, I want the sort options I am offered to be the ones the server will actually perform, so that I am never given an ordering the catalogue cannot produce.
  - AC: options are rendered from the listing response's `availableSorts` and **never** from a literal list in the client (§5.4a) — a channel that withdrew price sorting simply offers fewer options, with no storefront deploy.
  - AC: the control shows the server's `appliedSort` as its current value, not the value the visitor last clicked.
  - AC: changing the sort resets pagination to page 1 and is reflected in the URL.
  - AC: the change announces the new result order through the same `aria-live` region as the result count.

- **US-B3** — As a visitor following a shared link whose sort this catalogue will not perform, I want the catalogue, so that a link someone sent me is never a dead end.
  - AC: `?sort=price_asc` on a channel with `price_sort_fallback: 'unavailable'` renders the listing in the order the server applied, with a one-line note — not a `400`, and not silently in a different order (§5.4a).
  - AC: the note is rendered from `X-Sort-Unavailable` / `X-Sort-Approximate` and the two read differently: one says the sort is not offered for this catalogue, the other that the order shown is approximate.
  - AC: the sort control itself shows the applied sort, so the control and the note agree.

- **US-B4** — As a visitor, I want a product I may not see to be indistinguishable from one that does not exist, so that the catalogue cannot be probed.
  - AC: a restricted product's URL renders the same `not-found.tsx` a deleted product does.

### Epic C — Product detail

- **US-C1** — As a visitor, I want to choose a variant and see its price, availability and images update, so that what I add to the cart is what I looked at.
  - AC: a variant combination that does not exist is shown unavailable rather than hidden, so the visitor can see why their selection failed (§5.1).
  - AC: price is the buyer's resolved price, not a list price, and a buyer-specific price is labelled as such (§5.3).
  - AC: the add-to-cart control reflects quantity rules — minimum, step — before submission rather than failing after it (§5.2).

### Epic D — Cart

- **US-D1** — As a visitor, I want to change quantities and remove lines with the totals following, so that I can see the cost of a change before committing to it.
  - AC: an empty cart states what to do next rather than showing an empty table.
  - AC: quantity steppers meet the 44×44 touch-target minimum (§7).
  - AC: a line that became unavailable is flagged in place, never silently dropped.

### Epic E — Content pages

- **US-E1** — As a visitor, I want a merchant's static page to render whichever way it was authored, so that the same URL works for an HTML page and a block-composed one.
  - AC: `format: 'html'` renders as received — the app does **not** re-sanitize, because a second allowlist is how two sanitizers drift until the weaker one is the one that matters (§5.7).
  - AC: `format: 'blocks'` is delegated to the same `BlockRenderer` merchandising placements use, not to a second implementation.
  - AC: an **unrecognized** `format` renders the page title and a neutral fallback and reports through the error boundary; it never renders `value` as markup (§5.7, R9).
  - AC: body headings are offset so the page's own `<h1>` stays unique (§8).

### Epic F — Field mode (offline), added 2026-09-23

Full behavioural spec: [Offline Field Mode](./2026-09-22-offline-field-mode.md). The actor is a buyer assembling an order without a network connection.

- **US-F1** — As a buyer on a device that may be shared, I want to explicitly enable field mode and see what will be stored locally and for how long before anything downloads, so that I can decide the tradeoff rather than have it decided for me.
  - AC: `OfflinePackPolicy.enabled` is off by default; enabling requires an explicit confirm step naming what is stored and the TTL (offline spec §6, §8).
  - AC: the enable/status screen shows `last-synced-at` and the pack `generatedAt` timestamp once a pack exists.
  - AC: disabling field mode purges the local pack (offline spec §6).

- **US-F2** — As a buyer returning to an already-enabled device, I want to pass a local passcode or biometric gate every time I open field mode, so that someone else holding the unlocked device still cannot read my prices.
  - AC: the gate is presented on every app open, not once per session (offline spec §6).
  - AC: a device unlocked at the OS level is not sufficient on its own — failing or dismissing the gate blocks pack access entirely.
  - AC: where no platform authenticator is available, an app-level passcode prompt is offered instead of silently skipping the gate; the passcode is at least 8 characters and not all digits, never a numeric PIN (offline spec §6).

- **US-F3** — As a buyer with no signal, I want to browse the catalogue I downloaded earlier with the same prices, tiers and quantity rules it had when I last synced, so that I can plan an order without a page pretending to be live.
  - AC: a persistent "prices as of `generatedAt`, offline" banner is visible for as long as the device has no connection (offline spec §3.2).
  - AC: price tiers and quantity rules render exactly as carried in the pack entry; nothing is recomputed on the client (offline spec §3.2, ADR-2).
  - AC: a product outside the downloaded pack's scope renders as unavailable in field mode, not as a dead link.

- **US-F4** — As a buyer offline, I want to add items to a local queue and review it like a cart, so that I can compose and adjust an order before I have a connection to submit it.
  - AC: the outbox lists each queued intent with quantity and the price shown at queue time, editable and removable before sync (offline spec §3.3, §4.2).
  - AC: the queue is capped at 200 lines; reaching the cap blocks further offline adds with a visible message, never a silent drop (offline spec §9 R7).
  - AC: the outbox persists across an app reload or relaunch while still offline (offline spec §10).

- **US-F5** — As a buyer reconnecting, I want my queued items replayed into my real cart and to see exactly what happened to each one, so that I am never surprised by a price or availability difference between what I saw offline and what actually landed.
  - AC: the reconciliation screen classifies every intent as accepted, quantity-adjusted, or rejected, reusing the cart's existing `priceChanges`/`warnings` surfaces and merge-summary visual pattern rather than a second screen (offline spec §2.3, §3.3; this spec's §5.8).
  - AC: a queued item whose product was already in the cart is shown as added to the existing quantity, not as a changed quantity (offline spec §9 R4).
  - AC: queued items are replayed only for the buyer who queued them; another buyer logging in on the same device sees a held queue they cannot read or replay (offline spec §3.3).
  - AC: replay re-resolves the buyer's context online before mutating the cart, so a stale or wrong-identity pack can change what the buyer previewed but never what they purchase (offline spec §9 R5).
  - AC: no route under `/field/*` reaches checkout without a live connectivity check (offline spec §3.3).

- **US-F6** — As a buyer done with field mode on a device, I want my locally stored catalogue cleared — explicitly or automatically — so that handing the device to someone else doesn't hand over my priced catalogue with it.
  - AC: a visible "Clear field data" control purges the local pack on demand (offline spec §6).
  - AC: logout, TTL expiry, a resolved-identity mismatch, and field mode being disabled by the merchant each purge the pack automatically, without user action (offline spec §6, §9 R1/R5).
  - AC: clearing or expiring the pack never deletes a non-empty outbox — the two have independent lifetimes (offline spec §6, §9 R8).

### Epic G — Assisted selling

*Added 2026-09-22. Behaviour is specified by [Assisted Selling](./2026-09-22-assisted-selling.md) and [Cart Module](./2026-08-14-cart-module.md) §7a; these stories cover only what this application renders.*

- **US-G1** — As a visitor, I want suggestions from the shop to arrive somewhere I can consider them, so that nothing is added to my basket without me agreeing to it.
  - AC: a proposal renders in the tray (§5.9), never inside the basket — a suggestion I have not accepted is not in my basket, and showing it there would say it is.
  - AC: the tray states who suggested it — a named person for a rep, an unambiguous agent label for AI. An unattributed suggestion is indistinguishable from the shop's own merchandising.
  - AC: a session with no conversation sees no tray and no panel, and nothing polls on its behalf (§3.3).

- **US-G2** — As a visitor, I want to take two of five suggested items and leave the rest, so that a helpful suggestion is not an all-or-nothing decision.
  - AC: each line carries its own control, accepted by default; a whole-proposal accept and reject are also available.
  - AC: the lines I did not take are reported back as declined — not silently dropped and not quietly added (cart §7.2).
  - AC: my basket totals update after acceptance and the change is announced through the same `aria-live="polite"` region cart updates use (§5.2).

- **US-G3** — As a visitor, I want to see what a suggestion will actually cost me before I accept it, so that the price I agree to is the price I pay.
  - AC: confirming is preceded by a preview showing the proposed price, the price now and the difference per line — including when nothing has changed, so the step is predictable rather than an alarm (§5.9).
  - AC: if the suggestion changes while I have it open, I am shown the new difference in place and asked again; it reads as a change, not as an error.
  - AC: a line that became unavailable is shown as such and is not merged.

- **US-G4** — As a visitor, I want to know when a person from the shop is in my conversation, so that I am never observed without being told.
  - AC: the disclosure is persistent while that person is present and is not dismissible; collapsing the conversation panel does not remove it (R11).
  - AC: no store configuration suppresses it — the setting does not exist.
  - AC: when an AI assistant is in the conversation I am told so persistently, and every AI message is labelled as AI; no store configuration suppresses that either.

- **US-G5** — As a visitor whose connection or network blocks the live channel, I want the conversation to keep working, so that a suggestion does not silently never arrive.
  - AC: the client falls back to polling on connection failure or heartbeat timeout and recovers to streaming later (§5.10) — the browser having `EventSource` is not evidence the stream reaches it.
  - AC: the transport tells the client only that something changed; the client re-reads state through the API (R4).

- **US-G6** — As a visitor, I want a suggestion that has gone stale to say so, so that I do not act on a price that is no longer offered.
  - AC: an expired proposal stays in the tray, visibly expired, with its accept controls removed rather than present-and-failing.
  - AC: expiry follows the server's status, not the browser clock (R13).

### Cross-cutting rules

- Every route works at 2 columns / sheet filters below `640` and 4 columns / sidebar at `≥1024` (§7); touch targets are at least 44×44.
- Motion is wrapped in `prefers-reduced-motion: reduce`; there are no full-page transitions, only skeletons (§6).
- `axe-core` reports zero `serious` or `critical` violations on every route, anonymous and authenticated, at both widths (§8).
- Server-decided sets and states — sort options (§5.4a), checkout steps (§5.5), proposal status (§5.9) — are always rendered from the response, never from a literal list or a local computation in the client.
- Live surfaces render what the server sent and never derive session state from a signal; a transport that carries content instead of a signal is a defect, not an optimization (R4, §5.10).

---

## 17) Changelog

### 2026-12-22
- Shell: the header stays at the top of every shop page; the listing toolbar stays under it on desktop, and the document carries scroll padding for both bars (WCAG 2.4.11). Page content stops at 1600 px; colour bands still run edge to edge.
- Listing head: title with the result count, subcategories as a row of text tabs, one toolbar with filter chips and sort. A chip shows three states: idle, open, and filled with the chosen value in its label. "Clear all" sits in the toolbar; phones and tablets keep the applied filters as a row of removable chips. The category description moved under the grid.
- Product tile: on mouse hover or keyboard focus the tile fetches up to five photos and the first option's values through the app route `/api/product-preview`, because list items carry only `defaultMediaUrl`. Desktop only; the row for the values is reserved so the grid does not jump.
- Favourites: kept in the cookie `storefront_favourites` because the API has no wishlist, so the list is per device. Heart on every tile and on the product gallery, a header link, the page `/favourites`.
- Empty cart, empty favourites and not-found share one screen: the title, one way back and eight products from the catalogue.
- Product page: reduction percent beside the regular price and beside the 30-day low; share (the system share sheet, otherwise the address is copied); a product or variant that cannot be fulfilled replaces the purchase row with one notice. Rendered only when the payload carries them, and not served by the API yet: `brand`, `rating`, `reviews`, `highlights`, `attributes`, `safety` (manufacturer and EU responsible person, Regulation (EU) 2023/988 Art. 19), and `media[].kind: 'video'` with `posterUrl`.
- Back-in-stock sign-up: shown only when the store context carries `capabilities.stockNotifications: true`; it posts `{ productId, variantId, email }` to `POST /stock-notifications`. Neither exists in the API yet. With the capability on, a variant that is out of stock can be chosen, so the sign-up is about that variant; without it the choice is refused as before.
- Content pages (§5.7): `/pages/[slug]` reads `GET /pages/:slug` and the footer lists `GET /pages`; both are fetched without the buyer's session and cached for 300 s. `ContentPageBody` renders `format: 'html'` as received, with authored headings moved one level down when the body starts its own first-level heading. Deviation from §5.7: `format: 'blocks'` shows the neutral fallback for now, because `BlockRenderer` (§5.6) is not built. An unknown format shows the fallback and never its value (R9). The sign-up form links the page with the slug `privacy` when the shop has published one; the API has no other way to tell which page is the privacy policy.
- Tests after this slice: Jest 99, Playwright 78 passed and 2 skipped on the phone project (hover and desktop chips), with axe WCAG 2.2 AA on listing, product page, cart, favourites, home and a content page.

### 2026-11-20
- First implementation slice: `apps/storefront` scaffold with the shell (header, phone menu, footer, skip link, branding CSS from the store context), the category listing, the all-products listing, search results, not-found and error pages. It consumes only the public storefront API and `@open-mercato/storefront-ui`.
- Listing: filters and sort live in the URL; desktop shows a filter row, phones a floating bar that opens bottom sheets; the product grid runs to the page edges with touching 4:5 photos; the empty state offers "Clear all" and four products to continue with. Subcategories from the category landing response render as links with counts.
- Deviation from §6: no bold weights. Hierarchy comes from size (28 for page titles, 40 at most for the home hero title, 22 for section and empty-state titles, 14 to 16 for body), following `.ai/specs/2026-10-30-storefront-ui-design-system.md`.
- Net price lists state the tax mode once, next to the result count, instead of on every tile. The Omnibus lowest-prior-price line stays on each promoted tile.
- Left out because no backend exists for them yet: ratings, favourites, subscriptions, quick add from a tile, merchandising cells in the grid, checkout.
- Product page (`/products/[handle]`): swipeable gallery on phones and a two-column photo grid from `lg`, variant choice from `optionSchema` matched against `variants[].optionValues` (a choice with no fulfillable variant is refused), price and Omnibus line of the chosen variant, tier price table, quantity rules as stepper limits, availability line, description and SKU, related products from `relatedProducts`.
- Cart: the cart token returned once by `POST /api/cart/current` is kept in an httpOnly cookie (`storefront_cart_token`) and forwarded as `X-Cart-Token` from server actions; add, change quantity, remove, apply and remove a promo code. Mutations from the cart page send the optimistic-lock header with the cart's `updatedAt`; adding a line sends an `Idempotency-Key`. Cart lines carry no media or handle, so the cart page joins each line with its product detail. The header shows the item count.
- Checkout: the summary shows a disabled Checkout button with a status line, because no cart-to-order route exists yet.
- Tests: Jest (tile, listing view, header, footer, buy box, variant and cart helpers, cart request builder) and Playwright against a fixture API in `apps/storefront/e2e` (grid geometry, filtering, empty state, 404, product variants, the whole cart flow, axe WCAG 2.2 AA; desktop and phone). The Playwright run is local for now (`yarn workspace @open-mercato/storefront test:e2e`); wiring it into CI is a separate decision.
- API gaps met while building, not worked around: store resolution reads only `Host`, `media[].alt` is always null, cart routes answer 500 for store resolution failures, an invalid promo code is indistinguishable from a used-up one (409 `code_reservation_unavailable`), search `suggestions` is always empty.
- Home (`/`): with no merchandising placements API yet, the page is assembled from the catalogue. The hero is the first product of the `featured` order that has a photo, with the header on top of it. Below 1024 px the photo is full-bleed with the title in it; from 1024 px the photo keeps half of the band beside a dark panel with the title, because a portrait product photo cannot fill a wide screen without a heavy crop; below it come the newest products (whole rows of four, two rows at most) and one row per top-level category that can fill it. Each product appears once on the page. A store with no products shows a single "Nothing here yet" title. The all-products listing moved from `/` to `/products`, a route §4 does not list.
- Routes are split into `(home)` and `(shop)` groups so the home layout can ask for the overlay header only when a hero exists; unmatched addresses go through a catch-all in `(shop)` to keep the shell on the not-found page.
- Search: the header field is a combobox on `GET /search/suggest` through the app route `/api/search-suggest` (two characters minimum, 200 ms debounce, five results per group). Categories come first, then products with photo and price, then a link to all results; Enter without a picked suggestion submits to `/search`. `suggestions` in the API response is always empty and is not rendered.
- Sign-in (`/login`) and account (`/account`): server actions post to `POST /api/customer_accounts/login`, copy the two session cookies from the API response onto the storefront's own host and forward them on later requests; sign-out calls `/portal/logout` and clears them. The account page shows name, email and company, and the header and phone menu link to sign-in or the account. After sign-in the catalogue shows the buyer's prices, tiers and quantity rules.
- Further API gaps: the store context does not expose the organisation id that sign-in needs on platform domains (the app reads it from `STOREFRONT_ORGANIZATION_ID`); sign-in rate limiting sees the storefront server's address for every buyer; branding has no logo variant for dark backgrounds, so an image logo sits on the hero photo as is; no hero image, banner or story content can be configured, which is why the hero uses a product photo.
- Account entry pages on the customer account routes: sign-up (`/signup`, `POST /signup`), email confirmation (`/verify`, `POST /email/verify`), password reset request (`/forgot-password`, `POST /password/reset-request`) and new password (`/reset-password`, `POST /password/reset-confirm`). `/login`, `/verify` and `/reset-password` are the paths the API's mailed links use on a custom domain. Sign-up and the reset request answer the same for a known and an unknown address, as the API does. Email confirmation is a button, not a request on page load, so a mail scanner that opens the link does not use up the token. Pages opened from a mailed link send no referrer. Password fields have a show toggle and one field instead of a repeated one.
- Account page: the buyer can change the name (`PUT /portal/profile`, shown only with the `portal.account.manage` feature, matched with the platform's wildcard rules) and the password (`POST /portal/password-change`). The API ends every session after a password change or reset, so the app clears its cookies and returns to sign-in with a notice.
- Session refresh: `src/proxy.ts` runs only for requests that carry the 30-day session cookie without the 8-hour access cookie, calls `POST /portal/sessions-refresh`, and sets the new access cookie on both the request being rendered and the response. A 401 removes the dead session cookie.
- Every page now has its own document title (WCAG 2.4.2): account pages, all products, cart and search results joined the product and category pages.
- Further API gaps from this slice: `POST /password/reset-request` reads only `tenantId`, which the storefront does not know, so on a platform domain the request is accepted and mails nothing; mailed links on platform domains point at the portal (`/{org}/portal/...`), not at the storefront, so sign-up and reset complete in the storefront only on a custom domain; sign-up needs the organisation id on platform domains, like sign-in.
- Still without pages: orders, addresses, the B2B portal and checkout, which have no backend yet.
- Tests after this slice: Jest 54, Playwright 58 (desktop and phone), including home composition, suggestions, sign-in with a wrong and a right password, buyer prices, sign-out, sign-up, email confirmation, both password reset steps, name and password change, session refresh and an ended session.

### 2026-10-02 — merged with field mode

- **Assisted-selling surfaces renumbered** after develop brought in [Offline Field Mode](./2026-09-22-offline-field-mode.md), which landed first and took §5.8, R10 and Epic F: `ProposalTray` is now §5.9, `AssistedSellingPanel` §5.10, the assisted-selling risks R11 (presence), R12 (bundle) and R13 (derived proposal state), and the assisted-selling stories Epic G (US-G1–US-G6). Entries below that predate the merge are rewritten to the new numbers so every reference in this document resolves; no behaviour changed.

### 2026-09-30 — AI disclosure

- **R11, §5.10 and US-G4 now cover an AI participant as well as a rep.** [Assisted selling](./2026-09-22-assisted-selling.md) rev 3 made AI disclosure non-suppressible (EU AI Act Art. 50) and specified that the AI's replies are posted into the thread; the panel renders a persistent AI notice linking to the provider disclosure, labels every AI message, and renders AI text as plain text.

### 2026-09-30 — field mode specification review
- US-F2's fallback gate is an app-level **passcode** of at least 8 characters, not all digits, matching offline spec §6; it previously said "PIN prompt", which the prototype had rendered as a 4-digit keypad. R10 stays **High**; the offline spec's R9 now rates the same risk High too. The OQ4 resolution links the roadmap decision under its new number, ADR-11 (renumbered because the assisted-selling spec's ADR-10 lands first).

### 2026-09-27 — field mode review fixes
- §5.8, §12 and US-F5/US-F6 aligned with the corrected offline spec: replay produces no server `mergeSummary` (it is a plain `bulkAdd`; a queued line already in the cart sums), runs through this app's route handlers with the cookie-held token and a server-resolved scope, and replays only for the buyer who queued it; merchant-disabled field mode added to the automatic purge triggers.
- The heading-less "§16 user story map added" bullet, which read as part of the 2026-09-22 field-mode entry, now has its own heading. It is dated 2026-09-17, the commit that introduced it (#5384).

### 2026-09-23 — field mode user stories
- **§16 Epic F added.** Field mode (§3.3a, §5.8) shipped without user stories, unlike every other epic in §16 — added six stories (US-F1–US-F6) covering opt-in enablement, the local passcode/biometric gate, offline browsing, the outbox, reconnect reconciliation, and data purge, derived from the offline spec's own §3, §5.8, §6, §9 and §10 with no new scope. Written to support an `om-mockup-prototype` click-through of `/field/*`, the same purpose §16 itself was added for.

### 2026-09-22 (rev 3) — assisted selling surfaces

Adds the storefront half of [Assisted Selling](./2026-09-22-assisted-selling.md) (suite spec 13, [ADR-10](./2026-08-14-ecommerce-suite-roadmap.md#adr-10--a-proposal-is-a-cart-and-acceptance-is-a-merge)). **Surfaces only** — the data model, the proposal lifecycle and the transport contract belong to spec 13 and to cart spec §7a, and restating them here would create a second copy to drift.

- **Added `ProposalTray` (§5.9) and `AssistedSellingPanel` (§5.10).** This spec had no surface at all on which a buyer could receive, weigh or accept a suggestion. That was survivable while nothing could propose one; cart rev 7 §7a makes proposals real, and a proposal with nowhere to render is a contract with no consumer — the same failure mode §5.4a was added to fix for sorting.
- **Recorded that a suggestion is not rendered inside the basket.** The obvious placement is the cart page, and it is wrong: a line the buyer has not accepted is not in the basket, and putting it there asserts the opposite. Stated explicitly because the cheap implementation is the misleading one.
- **Added the rendering-table row and the lazy-mount rule (§3.3).** Without it the natural implementation imports a live-transport client component into every catalogue route, for a surface almost no session uses, against a 180 kB budget — **R12**.
- **Stated the transport rule in this document rather than assuming it.** §5.10 requires SSE with a **runtime** fallback to polling. The pattern this repo already has — `useMessages` choosing between an SSE-backed hook and a polling hook once, at module-evaluation time, on `typeof window.EventSource !== 'undefined'` — is a capability check, not a fallback. It is adequate behind an admin shell where an absent `EventSource` is the only realistic failure. It is not adequate here, because a CDN sits in front of this application (§3.3, R1) and a blocked or buffered stream is present in the browser and never delivers. Copying that pattern would have produced a surface that silently never updates for exactly the users whose networks are the problem.
- **Added R11 — presence is a disclosure obligation, not a banner.** A dismissible or panel-scoped notice means a buyer who collapsed the panel is observed by a named employee with nothing on screen saying so. Rated High and paired with spec 13's decision to give the settings entity no column that could suppress it: the mitigation is that the switch does not exist.
- **Added R13 — the storefront must not derive proposal state the server owns.** Computing "expired" from the browser clock, or summing a cart-plus-proposal total locally, are both the client deriving state R4 says it must not; the second is also the storefront performing arithmetic that ADR-2 keeps in one place one layer down.
- **Added the §12 coverage blocks and Epic G (§16).** Including the assertion that a session with no thread starts no transport, and the fallback test that blocks the stream **in transit** rather than removing the API — the failure a capability check cannot see.
- **Generalized the cross-cutting rule.** It previously covered server-decided *sets* (sort options, checkout steps); proposal status is a server-decided *state* and the same rule applies, so the bullet now names both.

### 2026-09-22 — field mode
- **Resolved §14 Open Question 4.** The question as written said "the roadmap listed offline as a non-goal" — that non-goal does not exist: the word "offline" appears nowhere in `2026-08-14-ecommerce-suite-roadmap.md` prior to today's ADR-10. This is recorded here as a discrepancy in the prior draft, not silently fixed by rewording the question away; nothing was reversed, because nothing had actually been decided against offline before now.
- Added §3.3a (field mode as a separate client-only route subtree, not this spec's rendering table extended offline), a `field/` entry to the route tree (§4), §5.8 (`OfflinePackStatus`, `OfflineCatalog`/`OfflineProductCard`, `OutboxReview`, `SyncReconciliation` — reusing §5.3's `PriceDisplay` and the existing merge-summary surface rather than a new screen), a `/field/*` budget row (§9), R10 (§11 — the service-worker-scope-creep risk), a Field mode test-coverage block (§12), and a Field mode row in §15.
- Full design — the offline pack, the intent outbox, device-at-rest protection, and POS as the contract's second consumer — lives in the new [Offline Field Mode](./2026-09-22-offline-field-mode.md) spec, per that document's own architecture decision (roadmap ADR-10) that reading and writing offline are two independently-risked halves and must not be specified inside this app spec.

### 2026-09-17 — user story map
- **§16 user story map added.** The spec described routes, components and rules but never who wanted what, so a prototype had to infer the flow from a route tree. Six epics derived from §4–§8; no new scope. Checkout and account stories are deliberately left to the specs that own those flows. The changelog moves from §16 to §17.

### 2026-09-16 (b) — sort control
- Added `SortControl` (§5.4a). Sorting appeared in this spec exactly once before, as the word "sort" in a §12 coverage line — no component, no contract, nothing saying where the option list comes from. That was survivable while the option set was fixed; it stopped being survivable when the public API gained a per-channel `price_sort_fallback` (§6.3 there), because a control holding its own literal list keeps offering a price sort the server has declined to perform, and nothing in this document forbade one.
- The rule is the one §5.5 already states for checkout steps — derived from the server response, never hard-coded — applied to the same class of problem.
- Added the §12 coverage block, including the shared-link case (`?sort=price_asc` against a response that does not offer it lands on the catalogue, not an error) and the requirement that the two degradation headers read as different notes rather than as the same shrug.

### 2026-09-16 (a) — content pages
- Gave `pages/[slug]` an actual contract. It had been a single annotated line in the route tree since the initial draft, pointing at the `content` module, which ships hardcoded React pages carrying Open Mercato's own legal entity — so the route as specified had nothing a tenant could publish to and nothing the sitemap could enumerate.
- Bound the route to the public API's `contentPageSource` seam (public API §3.4) instead of to the `content` module, so a CMS module replacing the source later does not reach this app.
- Added `ContentPageBody` (§5.7) handling both arms of the `body` union plus an unknown third, and R9 for the case where a future format arrives at an older deployment. Handling the union now is the reason the swap stays cheap.
- Added the content-page row to the rendering table (§3.3) and stated plainly why it is exempt from the shared-cache rule — an exemption that looks identical to R1's failure mode unless the reason is written down next to it.
- Recorded that the public API spec still lists sitemap ownership as open from its side while §4 here treats it as settled, rather than leaving the two silently disagreeing.

### 2026-08-14
- Initial specification, carrying forward SPEC-029 v3 §14 (app architecture), §15 (components), §16 (design system), §17 (RWD), §18 (WCAG) and the app half of §24 (performance).
- Softened v3 §14.2 per ADR-8: introduced `@open-mercato/storefront-ui` with a hard CI budget instead of prohibiting all shared UI, so accessible primitives are maintained once rather than twice.
- Added the rendering-strategy table and the CDN deployment requirement after concluding that buyer-aware pricing makes naive ISR a cross-buyer disclosure vector (R1) — a consequence v3 did not face because it had no B2B pricing.
- Added `AddToCart` and `CheckoutStepper`, absent from v3 because it had no cart module and its checkout was a withdrawn workflow.
- Added the Omnibus lowest-prior-price requirement to `PriceDisplay`, and the rule that `not_tracked` availability renders no badge.
- Added the structured-data pricing restriction (R2), which v3's anonymous-only model never had to consider.
- Made accessibility a phase gate rather than a hardening-phase audit, and added the WCAG 2.2-specific criteria (2.5.8, 2.4.11, 2.5.7, 3.2.6, 3.3.7) that v3's checklist predated.
