# Guided Tours Module (`guided_tours`)

> Status: **Implemented (PR #12162)** · 2026-12-10 · source brief: "Moduł Guided Tour - wymagania" draft v0.1 (Patryk Lewczuk). Requirement ids `GT-*` below refer to that brief and are kept for traceability.

## TLDR

**Key Points:**
- New optional workspace package `@open-mercato/guided-tours` (module id `guided_tours`) that highlights a UI element marked with a stable **anchor** (`data-tour="<module>.<area>.<element>"`), shows an instruction popover, and reports what the user did.
- Two drivers share one anchor registry, one DOM resolver and one renderer:
  - **Embedded driver**: OM runs inside a same-site iframe and is driven by the parent window over a versioned `postMessage` protocol (`om-guided-tour` v1). The first consumer is the Open Mercato × ElevenLabs demo.
  - **Standalone driver**: tours declared in module code, with per-user progress stored in the database. Used for onboarding a customer's users.
- The anchor **convention** (types, `defineTourAnchors`, `tourAnchorProps`) lives in `@open-mercato/shared`. Core modules can then declare and render anchors without depending on the optional package. When the package is absent, anchors are inert `data-*` attributes.

**Scope (v1, single spec, three phases):**
- Anchor convention, `tour-anchors.ts` auto-discovered registry, static CI coverage gate. The v1 modules are `planner`, `workflows` and `customers`.
- `DataTable` row anchors (`tourAnchor` prop, params derived from the row).
- Lazy runtime: resolver, spotlight/pulse overlay, popover. Blocking modes, a11y, reduced motion, light/dark via DS tokens.
- Embedded protocol v1: handshake-bound origin, Zod-validated envelopes, route allowlist, PII-free outbound contract. `frame-ancestors` derived from configuration.
- Standalone tours: `guided-tours.ts` definitions, `GuidedTourState` per-user progress, launch triggers (auto on first visit, help menu, `?tour=<id>`). An `event` advance condition is driven by the existing DOM Event Bridge.
- Configuration through env, plus a per-tenant `feature_toggles` flag for standalone tours.

**Concerns:**
- **Same-site only in v1.** Auth cookies stay `SameSite=Lax` (`packages/core/src/modules/auth/api/login.ts:337-353`), so the host must share a registrable domain with OM. Cross-site embedding needs an auth/CSRF change and is explicitly out of scope.
- Enabling embedded mode widens `frame-ancestors`, which enlarges the clickjacking surface. This is mitigated by an explicit allowlist, a double opt-in flag, and leaving `X-Frame-Options` in place whenever the allowlist is empty.

---

## Overview

Open Mercato needs a contract-level way to point at a piece of UI: "this button", "the 10:00 slot", "the second step of this workflow run". There are two audiences:

1. **External orchestrators (embedded).** A host page, such as a voice-agent demo, embeds the OM backend in an iframe. It decides the scenario and asks OM to highlight an element, wait for a click and navigate. OM only executes and reports; it holds no scenario state.
2. **Product onboarding (standalone).** Module authors and app developers ship short tours with their modules ("How to cancel a booking"). Tours are translated, RBAC-filtered, enabled per tenant, and resumable per user.

Both audiences rely on the same primitive: a **stable anchor id** that survives refactors in the same way an event id or an ACL feature id does.

> **Market Reference.** Studied: **driver.js** (MIT, ~5 kB, SVG-cutout spotlight), **Shepherd.js** (MIT, floating-ui popovers, a11y-first dialog steps), **Intro.js** (AGPL/commercial), **Reactour**, and SaaS tools **Pendo/Appcues/Userpilot** (CSS-selector targeting with `data-*` attribute recommendations).
> **Adopted:** the driver.js SVG-cutout overlay technique (one element, cheap repositioning); Shepherd's dialog semantics and "advance on" conditions; Pendo's advice to target dedicated `data-*` attributes instead of CSS selectors, taken further into a *registered, versioned* anchor id with a CI gate.
> **Rejected:** taking any of these as a dependency. Intro.js is ruled out by its license. driver.js and Shepherd duplicate what we already ship (Radix Popover with virtual anchors, DS tokens) and target selectors rather than a registry. Selector-based targeting is rejected because it breaks silently on refactor. In-app visual tour builders, as offered by SaaS tools, are out of scope.

## Problem Statement

- There is no stable way to address an OM UI element from outside the app. CSS selectors and DOM structure change between releases, which silently breaks demos, onboarding scripts and docs screenshots.
- The ElevenLabs demo shell must drive OM in an iframe without OM knowing the script. It needs to point at an element, wait for the user's click and react to navigation.
- Production forbids framing today (`X-Frame-Options: SAMEORIGIN`, `frame-ancestors 'self'`; `apps/mercato/next.config.ts:30-49`). There is no sanctioned, audited way to allow a trusted host.
- Customers want in-product onboarding that respects i18n, RBAC and tenant enablement, and that does not regress main-bundle size for tenants who do not use it.

## Proposed Solution

Three layers in two packages.

| Layer | Lives in | Responsibility |
| --- | --- | --- |
| **Anchor convention** | `@open-mercato/shared/lib/guided-tours/*` | Anchor id/params types and Zod schemas, `defineTourAnchors()`, `tourAnchorProps()`, route-pattern matcher. Zero runtime cost, no React. |
| **Registry generation** | `@open-mercato/cli` generators | Discovers `<module>/tour-anchors.ts` and `<module>/guided-tours.ts`, then emits `tour-anchors.generated.ts` and `guided-tours.generated.ts` (ephemeral, in `.mercato/generated`). |
| **Runtime + drivers** | `@open-mercato/guided-tours` (module `guided_tours`) | Lazy client runtime (resolver, overlay, popover), embedded driver (postMessage), standalone driver (tour engine, progress API, launchers), config API, `frame-ancestors` helper. |

The runtime is mounted through a single injection widget on `backend:layout:footer`. The widget is lazily loaded by the injection loader. It renders nothing and registers no listeners unless the server-resolved config says a driver is active (GT-R8).

### Design Decisions

| Decision | Rationale |
| --- | --- |
| Anchor convention in `shared`, runtime in an optional package | Core modules (`customers`, `planner`, `workflows`) must not import an optional package (`core` → Cross-Module Coupling). Anchors degrade to inert attributes when the package is absent. |
| Anchor ids are a **contract surface** (ADDITIVE-ONLY) | External hosts and tour definitions depend on them. Rename or removal follows the deprecation protocol (GT-A9 is upgraded from SHOULD to MUST). |
| `tourAnchorProps(id, params)` helper and a `DataTable` `tourAnchor` prop, with no new props on `Button` and the other primitives | Avoids widening every primitive's prop surface (contract churn). A spread helper works on any element, including third-party ones. `DataTable` gets a dedicated prop because rows are generated internally (Q6). |
| Static coverage gate (scan module source for literal anchor usage) | Deterministic and fast, with no instrumentation of the test runtime (Q5). Implemented as a Jest test inside `packages/guided-tours`, so `yarn test` enforces it in CI. |
| Radix Popover with a virtual anchor and an SVG-cutout overlay, built in-house | No new production dependency. Radix is already in `@open-mercato/ui`. One SVG path is cheaper than four masking divs. |
| Embedded driver is stateless (GT-E8) | The host owns the scenario. After a reload, OM re-announces `tour.ready` and the host replays the current step. |
| Same-site iframes only in v1 (Q3) | Keeps `SameSite=Lax` auth cookies and avoids a cross-module auth/CSRF change. Cross-site support is a follow-up spec. |
| Server-delivered runtime config (`GET /api/guided_tours/config`) | Client code cannot read non-`NEXT_PUBLIC` env. The endpoint also folds in the tenant toggle and the user's features, so the client makes one call. |
| Standalone tour progress is **not undoable** | It is a per-user UI-state record written by the runtime, not a business mutation. "Restart tour" is the user-facing inverse. Writes still go through a command for auditability and events (see Undo Contract). |

### Alternatives Considered

| Alternative | Why Rejected |
| --- | --- |
| Put the module in `packages/core/src/modules/guided_tours` | Contradicts the modules-as-packages direction for 1.0 and forces the runtime onto every app (Q2). |
| `tourAnchor`/`tourParams` props on `Button`, `IconButton`, `Card` etc. | Changes many STABLE primitive signatures for a niche feature, and still misses non-primitive elements. |
| Coverage measured from rendered component/e2e tests | Requires instrumenting both runners and is flaky. Rejected in Q5. |
| Cross-site embedding via `SameSite=None` cookies | Security-relevant change to auth across modules. Deferred (Q3). |
| `targetOrigin: "*"` with payload signing | Unnecessary complexity. Handshake-bound origin plus the allowlist covers the threat model (GT-E3). |
| Two separate specs (embedded / standalone) | The user chose one spec (Q1). Phases keep them independently shippable. |

## User Stories / Use Cases

### Epic E — Driven from a host (embedded)

- **US-E1**: A **demo host developer** wants to **send `tour.highlight` for `planner.schedule.slot` with `{ weekday: 1, time: "10:00" }`** so that **the voice agent can say "click the Monday 10:00 slot" and know when the user did**.
  - AC: only the matching slot is highlighted, not other slots.
  - AC: `tour.highlighted` is sent once the element is painted.
  - AC: clicking the slot runs its normal action first, then `tour.anchorClicked` is sent.
  - AC: an element rendered late (after a fetch) is still highlighted.
  - AC: a missing anchor produces `tour.anchorMissing` after the timeout.
  - AC: blocking `outside` swallows clicks outside the cutout.
- **US-E2**: A **demo host developer** wants to **receive `tour.routeChanged` for user-initiated navigation and to request `tour.navigate`** so that **the scenario can resynchronise when the user wanders off**.
  - AC: every pathname change emits `{ route, path }`, never including the query string.
  - AC: a route outside the allowlist produces `tour.error route_not_allowed`.
  - AC: a route change clears the highlight unless the anchor exists on the new route.
- **US-E3**: An **end user in the demo** wants to **dismiss the popover with Escape or the Close button without losing focus on the highlighted control** so that **the guidance never traps them**.
  - AC: `tour.dismissed` is sent.
  - AC: focus stays on the page.
  - AC: the overlay respects dark mode and reduced motion.
- **US-E4**: A **host developer** wants to **recover after the iframe reloads** so that **the scenario continues**.
  - AC: the module sends `tour.ready` again after `tour.hello`, including the anchors for the current route.
  - AC: messages from a disallowed origin are ignored.

### Epic S — Product onboarding (standalone)

- **US-S1**: A **tenant admin** wants to **enable onboarding tours for one tenant only** so that **customers in a pilot see them without affecting others**.
  - AC: with the toggle off, there is no help-menu entry, no auto-start, and `/tours` returns 404.
  - AC: with the toggle on, both appear.
- **US-S2**: A **new back-office user** wants to **browse available tours from the help menu and start one** so that **they learn a flow on demand**.
  - AC: the dialog lists only tours the user's features allow, with each tour's status (new, in progress at step N/M, completed).
  - AC: Start and Restart actions work.
  - AC: `Escape` closes the dialog.
  - AC: there is an empty state when no tours are available.
- **US-S3**: A **new back-office user** wants to **follow steps that advance on click, Next, route change or a domain event, and resume after a reload** so that **onboarding does not restart from scratch**.
  - AC: progress is saved per step.
  - AC: a reload resumes at the saved step.
  - AC: a version bump resets progress.
  - AC: a missing anchor shows a "can't find this element" state with Skip step and End tour actions.
- **US-S4**: A **new back-office user** wants to **skip or finish a tour** so that **it doesn't reappear**.
  - AC: Dismiss persists `dismissed`.
  - AC: finishing persists `completed` with a completion message.
  - AC: auto-start never re-fires for a dismissed or completed tour.

### Epic A — Anchor contract (developer)

- **US-A1**: A **module author** wants to **declare anchors once in `tour-anchors.ts`** so that **CI fails when a refactor drops an anchor that hosts or tours rely on**.
  - AC: the coverage test fails when an id is missing from the source.
  - AC: the coverage test fails when a tour step references an unknown anchor.
  - AC: `DataTable` `tourAnchor` emits `data-tour` and `data-tour-params` on every row.

## Architecture

```
┌──────────────── host (same-site parent window) ────────────────┐
│  postMessage(om-guided-tour v1)  ▲  replies/events (origin-bound)│
└──────────────────────────────────┼──────────────────────────────┘
                                   │
┌─ OM backend shell (iframe) ──────┼──────────────────────────────┐
│ backend:layout:footer → GuidedToursBootstrap (lazy widget, ~1 kB)│
│   ├─ GET /api/guided_tours/config  (server-resolved, per user)   │
│   ├─ if embedded active  → import('runtime/embedded')            │
│   └─ else if standalone  → import('runtime/standalone')          │
│                                                                  │
│ runtime/core: AnchorResolver · TourOverlay · TourPopover         │
│   reads tour-anchors.generated (lazy chunk, not main bundle)     │
│ runtime/embedded: MessageChannelGuard · ProtocolRouter           │
│ runtime/standalone: TourEngine · launchers · useAppEvent         │
│                     └─ PUT /api/guided_tours/states/:tourId      │
└──────────────────────────────────────────────────────────────────┘
```

### Package layout

```
packages/shared/src/lib/guided-tours/
  anchor.ts            # TourAnchorId, TourAnchorParams, anchorIdSchema, tourAnchorProps()
  registry.ts          # defineTourAnchors(), TourAnchorDefinition
  tour-definition.ts   # defineGuidedTours(), step schema (shared so modules need no optional import)
  route-pattern.ts     # matchRoutePattern('/backend/customers/:id', path)
packages/guided-tours/
  package.json         # @open-mercato/guided-tours
  src/modules/guided_tours/
    index.ts acl.ts setup.ts di.ts events.ts
    data/entities.ts data/validators.ts
    commands/tour-state.ts
    api/config/route.ts api/tours/route.ts api/states/[tourId]/route.ts
    widgets/injection-table.ts
    widgets/injection/guided-tours-bootstrap/widget.client.tsx
    widgets/menu/help-tours.ts          # menu:topbar:profile-dropdown item
    lib/config.ts lib/frame-ancestors.ts lib/protocol.ts
    runtime/core/{resolver,overlay,popover,tracker}.ts(x)
    runtime/embedded/{channel,router}.ts
    runtime/standalone/{engine,launchers}.ts
    i18n/{en,pl,de,es}.json
    migrations/
    __tests__/anchor-coverage.test.ts
```

### Anchor resolution (GT-A10 – GT-A13)

1. Build the selector `[data-tour="<id>"]`. Filter candidates by `data-tour-params` deep equality on the **requested keys only**: requested params must be a subset of the element's params.
2. Pick the first **visible** candidate. Visible means a non-zero rect, no `hidden`/`inert` ancestor, `visibility !== hidden`, and at least partially inside a scrollable ancestor's scroll box after scrolling.
3. If there are no candidates, observe `document.body` with a `MutationObserver` (`childList`, `subtree`, `attributes` filtered to `data-tour*`). Stop at `GUIDED_TOUR_ANCHOR_TIMEOUT_MS`, then report `anchorMissing`. If candidates exist but none is visible at timeout, that is also `anchorMissing` (GT-A11).
4. `scrollIntoView({ block: 'center', inline: 'nearest' })` handles nested scroll containers natively. Smooth scrolling is used unless `prefers-reduced-motion` is set.
5. Track the element with `ResizeObserver` (element and `documentElement`), capture-phase `scroll` listeners on `window`, and an rAF-throttled reposition. The tracker detaches on clear, route change or unmount (GT-N3).
6. The resolver is a pure DOM module with no React, so it can be unit-tested under jsdom with fake timers.

### Rendering (GT-R1 – GT-R8)

- **Overlay**: one fixed `<svg>` sized to the viewport at `z-overlay`. A single `<path>` with `fill-rule="evenodd"` cuts out the target rect plus padding, with `rounded-md` geometry.
  - The fill reuses the **same backdrop as `Dialog`** (`bg-black/50`, the DS-sanctioned scrim, identical in both themes), so the spotlight reads as "modal-like".
  - The ring is a 2 px `--accent-indigo` stroke, the DS interaction accent already used for checkboxes and focus.
  - No new token is introduced. If DS later adds an `overlay` token, both `Dialog` and the spotlight migrate together.
  - Popover surfaces use `bg-popover`/`text-popover-foreground`, which switch with the theme.
- **Variants**: `spotlight` (default) and `pulse` (no dim; a token-coloured ring with a CSS pulse, disabled under `prefers-reduced-motion`; GT-R4/R7).
- **Blocking** (GT-R3) is implemented with `pointer-events`:
  - `none`: the overlay has `pointer-events: none`.
  - `outside`: the overlay path captures events and the cutout is transparent to them. A capture-phase listener swallows clicks outside the target rect.
  - `all`: a full transparent catcher, cutout included.
- **Popover**: Radix `Popover` with `Popover.Anchor virtualRef` pointing at the tracked rect. It offers `side`/`align` from `placement` (`auto | top | right | bottom | left`) with collision-aware flipping.
  - Content: a title and a body rendered by a **restricted markdown renderer** limited to bold, inline code and links. Links must be `https:` or app-relative, `rel="noopener noreferrer"`. HTML is never parsed.
  - It uses DS primitives only (`Button` for Next/Close, an `IconButton` with `aria-label`, Tailwind text scale) and contains no inline `<svg>` icons (lucide-react).
- **Accessibility** (GT-R6): the popover has `role="dialog"`, `aria-modal="false"`, `aria-labelledby`/`aria-describedby`, and `onOpenAutoFocus={e => e.preventDefault()}`, so focus is never stolen from the highlighted element. A visually hidden `aria-live="polite"` region announces the step title.
  - `Escape` closes the popover. Embedded mode then emits `tour.dismissed`; standalone mode marks the tour dismissed.
  - The popover has no form, so `Cmd/Ctrl+Enter` advances when the step is `advanceOn: next`.
- **Lazy loading** (GT-R8, GT-N1): the bootstrap widget is the only code the injection loader pulls, and it is code-split by the loader. Runtime chunks load through dynamic `import()` only after config says a driver is active. The generated anchor registry is imported only from runtime chunks.

### Embedded protocol (`om-guided-tour` v1)

**Activation (GT-E1).** All of the following must hold:
- `GUIDED_TOUR_ENABLED=true` and `GUIDED_TOUR_EMBEDDED_ENABLED=true`, with the allowlist non-empty (server-resolved).
- `window.top !== window.self`.
- A valid `tour.hello` has arrived from an origin in `allowedOrigins`.

Until the handshake completes, every message except `tour.hello` is dropped silently. Messages from disallowed origins are logged with `logger.debug` (GT-E2). After the handshake:
- the bound origin is the only accepted `event.origin`, and `event.source` must be `window.parent`;
- every outbound message uses `targetOrigin = boundOrigin` (GT-E3);
- a second `tour.hello` from the same origin re-runs the handshake and re-emits `tour.ready`. A hello from a different allowed origin is ignored until the iframe reloads.

**Envelope (Zod, `lib/protocol.ts`, exported for host SDK authors):**

```ts
const envelope = z.object({
  protocol: z.literal('om-guided-tour'),
  v: z.literal(1),
  id: z.string().min(1).max(64),
  replyTo: z.string().max(64).optional(),
  type: z.string().max(64),
  payload: z.unknown(),
})
```

Unknown `type` or `v !== 1` produces `tour.error { code: 'unsupported', replyTo }`. A payload that fails its schema produces `tour.error { code: 'invalid_payload', replyTo }`.

**Host → module** (payload schemas strict, unknown keys rejected):

| Type | Payload | Behaviour / reply |
| --- | --- | --- |
| `tour.hello` | `{ hostVersion: string }` | Bind origin. Reply `tour.ready`. |
| `tour.highlight` | `{ anchor, params?, title?, body?, placement?, block?: 'none'\|'outside'\|'all', variant?: 'spotlight'\|'pulse', advanceOn?: 'click'\|'none' }` | Replaces the current highlight (GT-E6). Reply `tour.highlighted` or `tour.anchorMissing`. `anchor` must exist in the registry, otherwise `tour.error { code: 'unknown_anchor' }`. `title` ≤ 120 chars, `body` ≤ 1000 chars. |
| `tour.clear` | `{}` | Remove the overlay and popover. Reply `tour.cleared`. |
| `tour.navigate` | `{ route, params? }` | `route` must match a `GUIDED_TOUR_NAV_ALLOWLIST` pattern after param substitution (GT-E5). Otherwise reply `tour.error { code: 'route_not_allowed' }`. Uses the Next router `push`; `tour.routeChanged` follows. |
| `tour.setBlocking` | `{ block }` | Change the blocking mode only. Reply `tour.blockingChanged`. |
| `tour.ping` | `{}` | Reply `tour.pong`. |

**Module → host:**

| Type | Payload | When |
| --- | --- | --- |
| `tour.ready` | `{ moduleVersion, route, anchors: string[] }` | After the handshake and after each iframe reload (GT-E8). `route` is the matched route **pattern**. `anchors` are the registry ids whose `routes` match the current path. |
| `tour.highlighted` | `{ anchor, params }` | The element was resolved and painted. |
| `tour.anchorMissing` | `{ anchor, params, route }` | Timeout (GT-A10/A11). |
| `tour.anchorClicked` | `{ anchor, params }` | `advanceOn: 'click'`. Dispatched on a `setTimeout(0)` after the bubbling click, so the element's default action runs first (GT-E9). |
| `tour.routeChanged` | `{ route, path }` | Every pathname change. `path` is the **pathname only**, with no query string or hash, because a query may carry search terms (GT-E4). |
| `tour.dismissed` | `{ anchor }` | Escape or the Close button. |
| `tour.cleared` / `tour.blockingChanged` / `tour.pong` | `{}` | Acknowledgements (`replyTo` set). |
| `tour.error` | `{ code: 'unsupported'\|'invalid_payload'\|'unknown_anchor'\|'route_not_allowed'\|'not_ready'\|'blocking_timeout', message, replyTo? }` | Failure. `message` is a fixed English string per code and never echoes input. |

**Observability.** These signals are visible to operators:
- At server start, if the effective `frame-ancestors` is non-default, `lib/config.ts` logs it at `info` (`createLogger('guided_tours')`).
- A `tour.hello` from a non-allowlisted origin is logged on the client at `warn`, once per origin per page load, with the origin only. The brief's "debug" level is raised so that misconfiguration is noticed in the browser console.
- Invalid config values (wildcards, non-https origins in production) fail fast at startup with a `[internal]` error. They are never silently ignored.

**PII contract (GT-E4):** every outbound payload is built from a closed Zod schema (`outboundMessageSchema`, `.strict()`). `params` values are restricted to `string | number` primitives, ≤ 64 chars, and only for keys declared in the anchor's registry `params`. A contract test asserts that all outbound builders pass the schema and that no builder reads DOM text or form values.

**Route changes (GT-E7):** on pathname change the highlight is kept only if the current anchor's registry `routes` match the new path *and* the element re-resolves within the timeout. Otherwise it is cleared silently: the host already receives `tour.routeChanged`.

### Standalone driver

- **Definitions** live in `<module>/guided-tours.ts`, written with `defineGuidedTours([...])` (Zod-validated at generate time and in the coverage test):

```ts
{
  id: 'workflows.first-run',               // <module>.<kebab>
  version: 1,
  titleKey: 'workflows.tours.firstRun.title',
  requiredFeatures: ['workflows.definitions.view', 'workflows.instances.create'],
  autoStart: false,                        // GT-S4 auto on first visit, per tour
  steps: [
    { key: 'open-definition', anchor: 'workflows.definitions.row', route: '/backend/definitions',
      titleKey: '…', bodyKey: '…', advanceOn: { type: 'route', route: '/backend/definitions/:id' } },
    { key: 'explain-steps', anchor: 'workflows.definition.steps', advanceOn: { type: 'next' } },
    { key: 'start', anchor: 'workflows.definition.start-button', advanceOn: { type: 'event', event: 'workflows.instance.started' } },
    { key: 'see-run', anchor: 'workflows.nav.instances', advanceOn: { type: 'click' } },
  ],
}
```

- **Advance conditions** (GT-S1/S2):
  - `click`: same capture as embedded mode.
  - `next`: the popover Next button or `Cmd/Ctrl+Enter`.
  - `route`: `matchRoutePattern`.
  - `event`: `useAppEvent(event, …)` from `@open-mercato/ui/backend/injection/useAppEvent`. The referenced event must be declared with `clientBroadcast: true`; this is validated by the coverage test against the generated events registry. No new realtime channel is added (resolves brief open question 2).
- **Launchers** (GT-S4):
  1. Auto-start the first eligible `autoStart` tour that has no state row, at most once per page load.
  2. A help-menu item (`menu:topbar:profile-dropdown` → "Guided tours") opens a `Dialog` listing tours from `GET /api/guided_tours/tours`, with `Escape` and `Cmd/Ctrl+Enter` support.
  3. A `?tour=<id>` query param starts or restarts that tour if it is eligible, then strips the param with `router.replace`.
- **i18n** (GT-S5): all step text is i18n keys resolved with `useT()`. Literal text is rejected by the definition schema.
- **Mutual exclusion** (GT-S6): when `window.top !== window.self` and embedded mode is enabled server-side, the standalone driver is never loaded, even before the handshake. When embedded is disabled but OM is still framed (e.g. a same-origin preview), standalone works normally.

### Commands & Events

- **Command** `guided_tours.tour_state.save` upserts `GuidedTourState` for the current user. It uses the shared command pattern so that writes pass mutation guards and emit events.
- **Events** (`events.ts`, `createModuleEvents`, persistent, `clientBroadcast: false`):
  - `guided_tours.tour.started`: `{ tourId, tourVersion, userId }`
  - `guided_tours.tour.completed`: `{ tourId, tourVersion, userId }`
  - `guided_tours.tour.dismissed`: `{ tourId, tourVersion, userId, stepKey }`
- Embedded-mode interactions emit **no** server events. They stay in the browser by design (GT-E8, no analytics scope).

### Undo Contract

`guided_tours.tour_state.save` is declared **non-undoable** (`undoable: false`), with this justification:
- It records per-user UI progress. It has no business data and no cross-entity effect.
- The user-facing inverse is "Restart tour", which is the same command with `status: 'in_progress', stepKey: <first>`.
- Audit logs still capture the before/after snapshot through the command's `buildLog`.

### Configuration

| Key | Default | Read by | Notes |
| --- | --- | --- | --- |
| `GUIDED_TOUR_ENABLED` | `false` | `lib/config.ts` (server) | Master switch. When false, `/config` returns `{ enabled: false }` and the bootstrap stops. |
| `GUIDED_TOUR_EMBEDDED_ENABLED` | `false` | server + `next.config.ts` | Embedded driver and `frame-ancestors` widening. |
| `GUIDED_TOUR_ALLOWED_ORIGINS` | empty | server + `next.config.ts` | Comma-separated exact origins (`https://demo.openmercato.com`). Validated as `URL.origin` with `https:` required outside development. Wildcards are rejected. |
| `GUIDED_TOUR_NAV_ALLOWLIST` | empty | server | Comma-separated route patterns (`/backend/planner/availability-rulesets`, `/backend/customers/people/:id`). |
| `GUIDED_TOUR_ANCHOR_TIMEOUT_MS` | `5000` | server → client | Clamped to 500–30000. |
| Toggle `guided_tours.standalone` | off | `featureTogglesService` (DI) | The `FeatureToggle` row is **global**, created idempotently (find-first by `identifier`, as in `customers/setup.ts` `seedInteractionFeatureToggles`) with `defaultValue: false`. Per-tenant enablement is a `feature_toggle_overrides` row managed in the existing Feature Toggles admin UI (GT §8 per-tenant flag). |

**`frame-ancestors` (`apps/mercato/next.config.ts`).** Today `buildSecurityHeaders(allowLoopbackFraming: boolean)` passes `frameAncestorOrigins` to `createContentSecurityPolicy` and omits XFO only when the loopback flag is set. The change refactors it to `buildSecurityHeaders({ allowLoopbackFraming, extraFrameAncestorOrigins })`:
- `frameAncestorOrigins = [...(allowLoopbackFraming ? loopback : []), ...extraFrameAncestorOrigins]`.
- The global `X-Frame-Options: SAMEORIGIN` header is omitted when `allowLoopbackFraming || extraFrameAncestorOrigins.length > 0`. CSP `frame-ancestors` supersedes XFO, and XFO cannot express an allowlist.
- `extraFrameAncestorOrigins = resolveGuidedTourFrameAncestors(process.env)`. The helper lives in `@open-mercato/shared/lib/guided-tours/frame-ancestors.ts`, so the app config does not import the optional package. It returns `[]` unless both flags are true and the list is non-empty.
- Sandboxed file routes and the Autopay launch page keep their own restrictive headers unchanged.
- This is an `apps/mercato` edit, so it **must** be mirrored into the create-app template (`yarn template:sync:fix`) together with `.env.example`.

## Data Models

### `GuidedTourState` (table `guided_tour_states`)

Standalone only. No PII beyond the user FK, so no encryption map entry is needed (it holds no free text and no contact data).

| Column | Type | Notes |
| --- | --- | --- |
| `id` | uuid PK | |
| `tenant_id` | uuid, not null | |
| `organization_id` | uuid, not null | Scoping. All queries filter by tenant and organization. |
| `user_id` | uuid, not null | FK id to `auth` users. No ORM relation (cross-module). |
| `tour_id` | text, not null | `<module>.<kebab>`, validated against the generated registry on write. |
| `tour_version` | int, not null | If it is below the definition version on read, the state is treated as absent and reset on the next save (GT-S3). |
| `status` | text enum `in_progress \| completed \| dismissed` | |
| `step_key` | text, null | Current step. |
| `started_at`, `completed_at`, `dismissed_at` | timestamptz, null | |
| `created_at`, `updated_at` | timestamptz | `updated_at` is returned in responses (optimistic locking, see below). |
| `deleted_at` | timestamptz, null | Soft delete for user-erasure flows. |

Unique index: `(tenant_id, organization_id, user_id, tour_id) WHERE deleted_at IS NULL`. The column order is deliberate: its `(tenant_id, organization_id, user_id)` prefix serves the per-user read in `GET /tours`, so no extra index is needed.

**Optimistic locking (canonical).**
- The runtime wraps the write with `withScopedApiRequestHeaders(buildOptimisticLockHeader(state.updatedAt), …)`.
- The route enforces it through the shared optimistic-lock guard (`createOptimisticLockGuardService`, resource kind `guided_tours.tour_state`).
- A first save (no row yet) sends no header.

**Conflict policy (two tabs).** On 409 the runtime refetches the state and applies a **"most advanced wins"** merge. The order is `completed` > `dismissed` > `in_progress`; within `in_progress`, the higher step index wins. The runtime re-sends only if its local state is strictly more advanced. Otherwise it adopts the server state and moves the overlay to it. Nothing is silently overwritten backwards.

**Orphans.** State rows whose `tour_id` no longer exists in the registry are ignored by `GET /tours` and kept for audit. They are removed only by user data-exit or erasure. No cleanup job in v1.

**Retention / data exit.** `privacy.ts`/`data-exit.ts` export and erase rows by `user_id`.

**No money fields.**

## API Contracts

All routes export `openApi`, use Zod validators from `data/validators.ts`, require auth (`requireAuth`), and scope every query by `tenantId` and `organizationId` from the request context. HTTP calls from the runtime go through `apiCall`. Writes go through `useGuardedMutation` (the runtime is not a `CrudForm`).

### `GET /api/guided_tours/config`

- Guard: `requireAuth`.
- Caching:
  - HTTP: `Cache-Control: private, no-store`, so a toggle change is visible on the next navigation.
  - Server: env parsing is memoised per process. The toggle lookup goes through `featureTogglesService`, which already uses the DI cache with per-tenant keys and invalidates on override writes. No new cache tags.
  - Client: the bootstrap fetches config once per full page load, not per client-side route change.
- Feature checks use the shared wildcard-aware matcher, so `*` and superadmin pass `guided_tours.view`.
- Response:

```json
{
  "enabled": true,
  "embedded": { "enabled": true, "allowedOrigins": ["https://demo.openmercato.com"], "navAllowlist": ["/backend/customers/people/:id"] },
  "standalone": { "enabled": false },
  "anchorTimeoutMs": 5000,
  "moduleVersion": "0.x.y"
}
```

- `standalone.enabled` is true only when the tenant toggle `guided_tours.standalone` is on **and** the user has `guided_tours.view`.

### `GET /api/guided_tours/tours`

- Guard: `requireFeatures(['guided_tours.view'])` and the tenant toggle on (otherwise `404`).
- Response: `{ items: [{ id, version, titleKey, autoStart, stepCount, state: { status, stepKey, tourVersion, updatedAt } | null }] }`. Tours whose `requiredFeatures` the user lacks are filtered out using wildcard-aware feature matching from `shared`.
- Not a `makeCrudRoute` list: the items come from a code registry joined with the user's own state rows. It is not an indexed entity list, so `makeCrudRoute` does not apply (documented exception).

### `PUT /api/guided_tours/states/:tourId`

- Guard: `requireFeatures(['guided_tours.view'])` and the tenant toggle.
- Body: `{ tourVersion: int, status: 'in_progress'|'completed'|'dismissed', stepKey?: string }`. Rejected unless `tourId` and `stepKey` exist in the registry for that version.
- Executes `guided_tours.tour_state.save` for the **current user only** (`user_id` is taken from auth context, never from the body).
- **Mutation guards.** This is a custom write route, not `makeCrudRoute`, so it follows the custom-route guard contract from `core` → API Routes:
  - `runMutationGuards` runs before the command, with resource kind `guided_tours.tour_state` and the resource id equal to the state id, or `null` on first save.
  - A guard rejection maps to its own status.
  - `afterSuccessCallbacks` run with the committed id after the command succeeds.
  - The optimistic-lock guard is one of these guards.
- Response: `{ state: {…, updatedAt } }`. Status codes: `409` on optimistic-lock conflict, `422` on validation failure.

### `postMessage` protocol

See *Embedded protocol* above. The Zod schemas are exported from `@open-mercato/guided-tours/protocol` as the public host-facing contract. That export is a contract surface (ADDITIVE-ONLY; breaking changes bump `v`).

### ACL (`acl.ts`)

- `guided_tours.view`: use standalone tours. `setup.ts` `defaultRoleFeatures` grants it to all default roles (`admin`, `employee`).
- Embedded mode requires no feature. It is gated by env and the origin handshake, and it is read-only toward data.

## Anchors in v1 (`planner`, `workflows`, `customers`)

Each module adds `tour-anchors.ts` with `defineTourAnchors([...])` (`id`, `description`, `routes: string[]`, `params?: Record<string, 'string'|'number'>`). Initial set (final ids are set in Phase 1, Step 1.5):

| Module | Anchor | Params | Route |
| --- | --- | --- | --- |
| `planner` | `planner.rulesets.create-button` | — | `/backend/planner/availability-rulesets` |
| `planner` | `planner.rulesets.row` (DataTable) | `{ id }` | same |
| `planner` | `planner.schedule.slot` | `{ weekday, time }` | `/backend/planner/availability-rulesets/:id` |
| `planner` | `planner.schedule.slot-remove` | `{ weekday, time }` | same |
| `workflows` | `workflows.definitions.row` (DataTable) | `{ id }` | `/backend/definitions` |
| `workflows` | `workflows.definition.steps` | — | `/backend/definitions/:id` |
| `workflows` | `workflows.definition.start-button` | — | same |
| `workflows` | `workflows.nav.instances` | — | all `/backend/**` (sidebar) |
| `workflows` | `workflows.instances.row` (DataTable) | `{ id }` | `/backend/instances` |
| `workflows` | `workflows.instance.step` | `{ stepKey }` | `/backend/instances/:id` |
| `workflows` | `workflows.tasks.complete-button` | — | `/backend/tasks/:id` |
| `customers` | `customers.people.create-button` | — | `/backend/customers/people` |
| `customers` | `customers.people.row` (DataTable) | `{ id }` | same |
| `customers` | `customers.person.call-notes` | — | `/backend/customers/people/:id` |
| `customers` | `customers.person.add-activity` | — | same |

(Route paths are verified against the generated backend route manifest in Step 1.5; the table above is indicative.)

**`DataTable` support (Q6).** A new optional prop is added to `@open-mercato/ui/backend/DataTable` (ADDITIVE):

```ts
tourAnchor?: { anchor: string; params?: (row: T) => Record<string, string | number> }
```

The prop spreads `tourAnchorProps(anchor, params(row))` onto each body `TableRow`, including virtualised rows. The default `params` is `{ id: resolveDataTableRowId(row) }`. It does nothing when absent.

### Coverage gate (GT-A8, Q5)

`packages/guided-tours/src/modules/guided_tours/__tests__/anchor-coverage.test.ts` imports the generated registries and checks the following:

1. Every id matches `^[a-z][a-z0-9_]*(\.[a-z0-9-]+){2,}$`, its first segment equals the declaring module id, and it is unique across modules.
2. Every registry id appears as a literal in the declaring module's source tree (`*.tsx`/`*.ts`, excluding `__tests__` and `tour-anchors.ts`) in one of these forms: `data-tour="<id>"`, `tourAnchorProps('<id>'`, or `anchor: '<id>'` inside a `tourAnchor` prop. The check is done with ripgrep-style regexes, not AST. Dynamic ids are forbidden by convention.
3. Every tour step anchor exists in the registry. Every step `route` and anchor `routes` entry matches a route in the generated backend route manifest.
4. Every `event` advance condition references a declared event with `clientBroadcast: true`.
5. Every `titleKey`/`bodyKey` exists in the module's `en` locale.

## Frontend Architecture Contract

### Server/Client Boundary Map

| Route / surface | Server root | Client islands | Data owner | Notes |
| --- | --- | --- | --- | --- |
| Every `/backend/**` route (shell) | existing `AppShell` layout (unchanged) | `GuidedToursBootstrap` via `backend:layout:footer` injection | `GET /api/guided_tours/config` | No page-root changes. Lazily loaded by the injection loader. |
| Help menu | existing topbar | `GuidedToursDialog` (lazy on open) | `GET /api/guided_tours/tours` | Rendered menu widget (`backend:topbar:profile-menu`) checks effective config. |
| Anchored pages (`planner`, `workflows`, `customers`) | existing pages | existing clients | — | Only `data-tour` attributes are added. No new client files. |

### `"use client"` Ledger

| File | Reason | Imported by | Heavy deps? | Cleanup / hydration risk | Alternative rejected |
| --- | --- | --- | --- | --- | --- |
| `widgets/injection/guided-tours-bootstrap/widget.client.tsx` | Reads `window.top`, fetches config, dynamic `import()` | injection loader | No (< 1 kB gz) | Renders `null` on server and on first client render, so there is no hydration mismatch | Server component: it cannot detect framing |
| `runtime/core/overlay.tsx` | `ResizeObserver`, scroll listeners, SVG geometry | runtime chunks only | No | Every listener is removed in effect cleanup. Unmount test required. | CSS-only highlight: it cannot block outside clicks |
| `runtime/core/popover.tsx` | Radix Popover with a virtual anchor | `overlay.tsx` | Radix (already in the bundle) | Focus is not stolen | Custom positioning code duplicates Radix |
| `runtime/embedded/channel.ts` (used from a client component) | `window.addEventListener('message')` | embedded chunk | No | Listener removed on unmount. Origin bound. | — |
| `runtime/standalone/engine.tsx` | `useAppEvent`, router hooks | standalone chunk | No | Subscriptions are cleaned per step | — |
| `widgets/guided-tours-dialog.client.tsx` | Dialog state | help menu (lazy) | No | — | — |

### Client Blob Guardrail

No file over 300 LOC. The resolver, tracker, overlay, popover, protocol router and engine are separate leaves. The runtime never imports `DataTable`, editors or charts.

### Budgets

| Budget | Default target | Spec value |
| --- | --- | --- |
| Generated backend page-root `"use client"` | 0 new unallowlisted | 0 |
| Touched client page/root files over 300 LOC | 0 unless justified | 0 |
| Heavy browser libraries at page/provider root | 0 | 0 |
| Main/shell chunk delta | — | **0 kB** when disabled, ≤ 1 kB gz bootstrap when enabled (GT-N1) |
| Embedded runtime chunk | — | ≤ 15 kB gz (GT-N1) |
| `tour.highlight` → painted (element present) | — | < 100 ms p95 in Playwright (GT-N2) |
| Per-route hydration smoke test | required | Backend dashboard, plus one anchored page per module |
| Performance evidence | static check + one signal | `yarn check:client-boundaries`, a bundle-analyzer diff of the shell chunk, and a Playwright timing assertion |

### Provider / Bootstrap Scope

| Provider/bootstrap | Global? | Scope | Why | Exit criteria to narrow |
| --- | --- | --- | --- | --- |
| `backend:layout:footer` injection widget | Backend shell only | Authenticated backend routes | Must observe every route for `tour.routeChanged` and the standalone launchers | None. Already the narrowest shell-wide spot. Portal is out of scope. |

No new React context providers.

## Risks & Impact Review

| # | Failure scenario | Severity | Area | Mitigation | Residual risk |
| --- | --- | --- | --- | --- | --- |
| R1 | Misconfigured `GUIDED_TOUR_ALLOWED_ORIGINS` (e.g. an attacker-controlled origin) enables clickjacking of the authenticated backend | High | Security | Double opt-in flag. Exact-origin validation with no wildcards, and `https` required in production. Startup warning log listing the effective `frame-ancestors`. Docs page with a threat note. XFO is kept when the list is empty. | Operator error remains possible. Documented. |
| R2 | A malicious script on an allowed host drives navigation or clicks | Medium | Security | The host can only highlight, block and navigate to allowlisted routes. It cannot click, read DOM or form data, or invoke APIs. Blocking `all` is the worst case (UI denial), which ends on reload. | A host that is trusted by configuration can mislead the user visually. Accepted. |
| R3 | PII leaks to the host through params or paths | High | Privacy / GDPR | Strict outbound schema. Params limited to registry-declared keys and primitives. Pathname only, never query or hash. Contract test (acceptance #7). GT-A4 lint in the coverage test: param keys may not be named `email`, `name`, `phone` or `address`. | Record UUIDs in paths are visible to the host. Same-site and same-operator, so accepted. |
| R4 | A refactor removes or renames an anchor and breaks the demo or tours silently | Medium | Contract | Coverage gate (literal presence). Anchor ids are ADDITIVE-ONLY per `BACKWARD_COMPATIBILITY.md`. Deprecation via `deprecated: { replacedBy, earliestRemoval }` in the registry, which keeps the old id resolvable as an alias. | An anchor kept in source but moved to an unrendered branch passes the gate. E2E acceptance tests cover the demo-critical anchors. |
| R5 | Overlay listeners leak or block the app after the host stops responding | Medium | Stability | Each highlight owns an `AbortController`, and cleanup runs on clear, route change and unmount. Blocking `all` is lifted locally if no host message arrives within 60 s, and the module sends `tour.error { code: 'blocking_timeout' }` so the host can re-sync. | Low. |
| R6 | `frame-ancestors` change regresses the existing header tests or template | Medium | Infra | Extend `frame-security-headers.test.ts` with enabled/disabled cases. Template sync in the same PR. | Low. |
| R7 | Cross-site host (different registrable domain) shows the login page in the iframe | Medium | UX | Documented same-site requirement. The config endpoint is unreachable unauthenticated, so the bootstrap stays idle and the host times out on `tour.hello`. Docs explain the diagnosis. | Cross-site needs a follow-up spec. |
| R8 | Auto-start tours annoy users or fire for every user of a tenant | Low | UX | Off by default per tenant. At most once per page load. Dismissal is persisted. | Low. |
| R9 | Generator changes (new convention files) slow `yarn generate` or break standalone apps | Low | Tooling | Follows the existing `resolveConventionFile` pattern (as `ai-tools`). Standalone-app harness refresh (`om-refresh-standalone-harness`). | Low. |

**Backward compatibility.** The change is purely additive:
- new convention files (`tour-anchors.ts`, `guided-tours.ts`) and new generated files;
- a new optional `DataTable` prop;
- a new package, ACL feature, events, API routes and DB table;
- new `shared` exports.

The only behaviour change to an existing surface is the response headers when the new flags are on. With the defaults, headers are unchanged. All of it goes into `UPGRADE_NOTES.md` as "new, opt-in".

## Implementation Plan

Every step leaves the app working, and each phase is a shippable PR.

### Phase 1 — Anchor contract (no runtime)

1. **Shared convention.** Add `packages/shared/src/lib/guided-tours/{anchor,registry,tour-definition,route-pattern,frame-ancestors}.ts` with unit tests (id schema, params serialisation as stable sorted JSON, pattern matching, origin parsing).
2. **Generator.** Discover `tour-anchors.ts` and `guided-tours.ts` in `packages/cli/src/lib/generators` (module facts + convention list). Emit `tour-anchors.generated.ts` and `guided-tours.generated.ts`. Add generator tests and run `yarn generate`.
3. **`DataTable` `tourAnchor` prop.** Add the prop and a unit test asserting row attributes, including virtualised rows.
4. **Scaffold the package.** Create `packages/guided-tours` (`package.json`, build config, module `index.ts`, `acl.ts`, i18n stubs). Register it in `apps/mercato/src/modules.ts` and in the create-app template module list (disabled by default env), then build the packages.
5. **Anchors in `planner`, `workflows`, `customers`.** Add `tour-anchors.ts` per module and the attributes or `tourAnchorProps` in pages. Use `DataTable` `tourAnchor` on the three lists. Verify routes against the manifest.
6. **Coverage gate.** Add `anchor-coverage.test.ts` (rules 1–3 and 5; rule 4 arrives in Phase 3), and make it fail on a deliberately removed anchor (local check).

### Phase 2 — Runtime core + embedded driver (demo)

1. **Config.** Add `lib/config.ts` (env parsing and clamping) and `GET /api/guided_tours/config` with `openApi` and unit tests.
2. **`frame-ancestors`.** Wire `resolveGuidedTourFrameAncestors` into `apps/mercato/next.config.ts`. Extend `frame-security-headers.test.ts`, update `.env.example`, and run `yarn template:sync:fix`.
3. **Resolver and tracker.** Build the pure DOM modules and test them under jsdom (delayed element, multiple matches with params subset, invisible-only, timeout, scroll container).
4. **Overlay and popover.** Spotlight and pulse variants, blocking modes, restricted markdown, a11y and reduced motion. Add component tests, including listener cleanup on unmount.
5. **Bootstrap widget.** Inject it at `backend:layout:footer`, with dynamic imports of the runtime chunks. Add a hydration smoke test.
6. **Protocol.** Zod schemas in `lib/protocol.ts` and the `./protocol` package export. Add the outbound contract test (acceptance #7).
7. **Embedded driver.** Handshake, origin binding, router for all message types, `tour.routeChanged`, `advanceOn: click` after the default action, and the navigation allowlist.
8. **Host fixture and Playwright.** Add a static host page under `__integration__/fixtures/host.html`, served cross-origin on loopback (`localhost` vs `127.0.0.1`, already allowed in dev framing). It covers acceptance tests 1–7 and 9.
9. **Docs.** Add `apps/docs/docs/framework/guided-tours/embedded.mdx` covering the protocol reference, configuration, the same-site requirement and the threat note.

### Phase 3 — Standalone tours

1. **Entity and migration.** Add the `GuidedTourState` entity and migration (`yarn db:generate`, keeping only this module's SQL), and update the snapshot.
2. **Command, events and API.** Add the `guided_tours.tour_state.save` command, the events, `GET /tours` and `PUT /states/:tourId` with `openApi`, plus `privacy.ts`/data-exit.
3. **Setup.** In `setup.ts`, seed `defaultRoleFeatures` (`guided_tours.view`) and the `guided_tours.standalone` toggle (default off).
4. **Engine.** Steps and advance conditions (`click`/`next`/`route`/`event` via `useAppEvent`) with persistence through `useGuardedMutation` and 409 refetch. Add `?tour=` and auto-start launchers, and enforce mutual exclusion with embedded mode.
5. **Help menu and dialog.** Add the help-menu item and the `GuidedToursDialog`.
6. **Example tour and gate rule 4.** Add a single reference tour, `workflows.first-run` in `workflows/guided-tours.ts`, which exercises all four advance types. Enable coverage-gate rule 4. More tours are content work outside this spec.
7. **Integration tests.** Toggle off → no tours. Start, reload and resume. Complete. Version bump resets progress. RBAC filtering. Event-driven advance.
8. **Docs.** Add `standalone.mdx` and an authoring guide for anchors and tours. Add the `UPGRADE_NOTES.md` entry and the changelog.

### Integration test coverage (ships with each phase)

| Path | Test |
| --- | --- |
| `GET /api/guided_tours/config` | Disabled/enabled matrix, toggle on/off, unauthenticated → 401 |
| `GET /api/guided_tours/tours` | Feature filtering, toggle-off 404, tenant isolation (a second tenant sees no state rows) |
| `PUT /api/guided_tours/states/:tourId` | Upsert, unknown tour/step → 422, 409 on stale `updatedAt`, cannot write another user's state |
| Embedded UI | Acceptance 1–7, 9 (Playwright with host fixture) |
| Standalone UI | Launch from help menu, `?tour=`, resume after reload, dark mode, keyboard-only |
| Coverage gate | Runs in `yarn test` |

Every test creates its own fixtures (users, toggle overrides, records) through the API and cleans up in `finally`.

## Final Compliance Report — 2026-12-10

### AGENTS.md Files Reviewed
- `AGENTS.md` (root), `BACKWARD_COMPATIBILITY.md`
- `packages/core/AGENTS.md` (API Routes, Module Setup, Events, Widgets, Cross-Module Coupling, Access Control, Encryption)
- `packages/ui/AGENTS.md`, `packages/ui/src/backend/AGENTS.md`, `.ai/ds-rules.md`, `.ai/ui-components.md`
- `packages/shared/AGENTS.md`, `packages/events/AGENTS.md` (DOM Event Bridge), `packages/cli/AGENTS.md`, `packages/create-app/AGENTS.md`
- `.ai/qa/AGENTS.md`, `.ai/specs/AGENTS.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
| --- | --- | --- | --- |
| root | Modules plural snake_case | Compliant | `guided_tours` |
| root | Event ids `module.entity.action`, singular, past tense | Compliant | `guided_tours.tour.started` etc. Command `guided_tours.tour_state.save`. |
| root | Tables plural snake_case; standard columns | Compliant | `guided_tour_states` |
| root | Filter by `organization_id`; no cross-tenant data | Compliant | All state queries are scoped. `user_id` comes from auth context. |
| root | No direct ORM relations across modules | Compliant | `user_id` is an FK id only |
| root / core Cross-Module Coupling | Optional peer must not be hard-required | Compliant | Core modules depend only on `shared` anchor helpers |
| root | Zod validation in `data/validators.ts` | Compliant | API bodies and protocol payloads |
| root | Optimistic locking on new user-editable entities | Compliant | `updated_at` exposed. Runtime sends the lock header and handles 409. |
| root | Undoability default | Compliant (justified exception) | See Undo Contract |
| root | `apiCall` only; `useGuardedMutation` for non-CrudForm writes | Compliant | |
| root | No hard-coded user-facing strings | Compliant | i18n keys only. Host-provided `title`/`body` are host content, not OM strings. |
| root | Never edit generated files | Compliant | New generators |
| root | Mirror `apps/mercato` edits into the create-app template | Compliant | Phase 2 Step 2 |
| root | Ask before adding production dependencies | Compliant | None added |
| core → API Routes | Export `openApi`; `makeCrudRoute` for CRUD | Compliant (justified exception) | Registry-joined reads are not CRUD lists |
| core → Encryption | Sensitive columns in encryption maps | N/A | No PII or free-text columns |
| core → Module Setup | Features in `acl.ts` and `defaultRoleFeatures` | Compliant | `guided_tours.view` |
| core → Access Control | Wildcard-aware feature checks | Compliant | `requiredFeatures` filtered with the shared matcher |
| events → DOM Event Bridge | Use `clientBroadcast` + `useAppEvent` | Compliant | `event` advance |
| ui → DataTable | Additive props only | Compliant | `tourAnchor` |
| DS rules | Semantic tokens, text scale, lucide icons, `aria-label`, dialog shortcuts | Compliant | Overlay uses tokens. Dialog has `Escape` and `Cmd/Ctrl+Enter`. |
| BACKWARD_COMPATIBILITY | New contract surfaces declared and classified | Compliant | Anchor ids, protocol schemas and convention files are ADDITIVE-ONLY |
| .ai/qa | Integration tests for every API path and key UI path, self-contained | Compliant | See the coverage table |

### Internal Consistency Check
- Config keys, endpoints, entity and event names match across the Architecture, API, Data Model and Implementation Plan sections.
- The embedded driver writes nothing to the server, which is consistent with GT-E8 and with the absence of embedded events.
- Brief open questions 1–3 are resolved by Q2 (package), the DOM Event Bridge (existing channel) and Q6 (DataTable in v1).

### Non-compliant / follow-ups
- Cross-site embedding (`SameSite=None`) needs a separate spec.
- Portal (customer-facing) tours are out of scope.

## Changelog

- 2026-12-10 — Skeleton created from brief draft v0.1; Open Questions Q1–Q6 raised.
- 2026-12-10 — Q1–Q6 answered (one spec; new package; same-site only; `planner`+`workflows`+`customers`; static coverage gate; DataTable anchors in v1). Full design, protocol, data model, API, FE contract, phases, risks and compliance report added.
- 2026-12-10 — Independent scope-cohesion review applied:
  - Example tour now uses the client-broadcast `workflows.instance.started` event and the real features.
  - The overlay reuses the `Dialog` scrim and the `accent-indigo` ring; no invented token.
  - `next.config` refactor described precisely.
  - Global toggle plus per-tenant override.
  - Mutation guards on `PUT /states`, a canonical optimistic lock with a "most advanced wins" conflict policy, cache/`no-store` policy, an index rationale, orphan rows, observability, and a `blocking_timeout` error.
  - Reference tours reduced to one.
  - Split re-raised by the reviewer; kept as one spec per Q1.
- 2026-12-10 — User stories given IDs (US-E1..E4, US-S1..S4, US-A1) with acceptance criteria. Interactive prototype added at `.ai/prototypes/guided-tours/`.
- 2026-12-10 — Implementation landed on PR #12162. Deltas versus this spec:
  - The `workflows.nav.instances` anchor was dropped: the sidebar is generated by the shell and has no stable element to mark.
  - Workflow definition anchors live on `/backend/definitions/visual-editor`, because the `:id` route redirects there.
  - `customers.person.call-notes` anchors the activity composer description.
  - Protocol messages from foreign origins are logged at `warn`.
  - The initial help menu item was gated by the `guided_tours.view` feature only; corrected on 2026-12-17 (issue #13041) to hide it unless the effective config enables both the module and standalone tours.
  - `PUT /states/{tourId}` requires `tourVersion` to equal the tour's current version (`422` otherwise).
  - An in-progress tour auto-resumes on page load.
  - Generated registries are wired through a loader indirection, `registerGuidedTourRegistryLoader`.
  - Locales include `ko` in addition to `en`, `pl`, `de` and `es`.

- 2026-12-17 — Fixed #13041: use the existing rendered profile-menu injection slot to gate the entry on the memoized effective config (hidden while loading, disabled, or unavailable); match account-menu row spacing, close the account menu when selecting a rendered menu item, and use “Przewodniki” consistently in Polish. Regression coverage includes disabled/standalone-off/access-denied/request-failure cases and the enabled dialog launcher; existing config, tours, dialog and bootstrap suites cover the related API/runtime behavior.

- 2026-12-17 — PR #13046 review follow-up: key the shared config request by organization-scope epoch, reload launcher and runtime on tenant/organization changes, and discard obsolete responses. Real-loader tests cover enabled/disabled transitions, remount deduplication, denied access and late success/failure races. Updated the Polish standalone viewport test selector.

- 2026-12-18 — Reused QA task 41d324cc evidence (six scenarios passed at ae2f491e8c) to confirm two follow-ups: config availability must use the authorized selected organization, matching the tours API and feature-check; closing the lazy dialog must restore focus to the surviving account-menu trigger. Scope-denial and real-dialog close regressions cover both fixes. Prior browser results remain evidence for that head only; no new QA boot or weaker scenario criteria.
