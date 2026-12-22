# Reports: Record-Page Embeds

> **Status:** Implemented (2026-12-07). Phases 1-4 on PR #1. QA pass 2026-12-07: TC-REPORTS-001..020 ran on an ephemeral app (Postgres, queue workers): 67 passed; 49 bugs found and fixed on PR #1 with unit tests; TC-REPORTS-006 and -014 pass. Still open: UI screenshots of the three placements and the 1M-row performance target. Spec 6 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on spec 3 (tiers, cache). Extended QA 2026-12-08: TC-REPORTS-001..035 pass on an ephemeral app (178 in the full run, TC-REPORTS-028b's 6 against an app restarted with small limits and S3Mock); bugs found in the round were fixed on PR #1 with unit and integration tests.

## TLDR

- Record pages discover embed spots from module extension points instead of a hard-coded list.
- Admins add a report or dashboard to a record page **from that page** (edit-layout mode), map its parameters to record fields, and pick placement: after the header, an "Analytics" tab, or a sidebar card.
- Visibility rules per embed: required features and a condition on record fields.
- One batched request per spot; each card runs lazily when it scrolls into view or its tab opens, in the `interactive` tier; an empty bound value never widens the query (spec 1, F-A4).

## Overview

PR #1 supports embeds on person, company, deal, sales order, sales quote (`after-header`) and the catalog product form, configured only on `/backend/reports/embeds` by `reports.embed.manage`. Spots are hard-coded in `lib/embed-spots.ts:66` and mirrored in `widgets/injection-table.ts`. Each card fires 2 eager requests on every record open. Embedded dashboards render tiles without charts.

## Problem Statement

- New record pages (or customer modules) cannot host embeds without editing `reports`.
- Admins configure embeds away from the page they affect.
- No per-role or per-record-condition visibility; one fixed slot per page.
- 2N eager requests per record open; heavy embeds slow every record page.
- Embedded dashboards lose charts and layout.

## Proposed Solution

### 1. Spot discovery

- Host modules declare report embed hosts in their `extension-points.ts` (customers already exposes `extensionPoints.hosts.*`):

```ts
reportEmbedHosts: [{
  spotId: 'customers.company.detail',
  entityId: 'customers:customer_company_profile',
  placements: ['after-header', 'tab', 'sidebar'],
  bindableFields: [
    { path: 'id', labelKey: 'customers.fields.id', kind: 'fk', target: 'customers.companies' },
    { path: 'ownerUserId', labelKey: 'customers.fields.owner', kind: 'fk', target: 'auth.users' },
    { path: 'customFields.*', kind: 'custom_field' },
  ],
}]
```

- The generator collects hosts into a generated registry; `lib/embed-spots.ts` reads it. The reports module injects one host widget per declared placement through the standard injection runtime.
- Existing spot ids remain valid (aliases), so stored embeds keep working.

### 2. Placement from the record page

- Users with `reports.embed.manage` see "Customise analytics" on record pages with a declared host.
- Flow: choose report or dashboard (searchable picker with names), map each report parameter to a bindable record field or a fixed value, choose placement, size (compact / normal / tall), collapsed by default yes/no, title.
- Preview renders immediately against the current record.
- Saved through the existing embed commands (undoable). The admin list page stays as an overview with filters by spot.

### 3. Visibility rules

- `visibility_json`: `requiredFeatures[]` and an optional `condition` (filter tree over bindable record fields, e.g. `status in ('active','won') AND customFields.segment = 'enterprise'`).
- The client evaluates the condition on the loaded record to avoid a request; the render endpoint re-evaluates it on the server.
- Users who cannot view the embedded artifact (folder ACL) do not get the embed at all (no error cards).

### 4. Rendering and performance

- `GET /api/reports/embeds/render?spot=&recordId=` returns, in one call, the visible embeds for the spot: id, title, placement, size, artifact type, artifact name, report definition summary needed to render (type, chart config, column descriptors), and resolved parameter values (server-side resolution of bindings from the record).
- Each card runs `POST /api/reports/reports/:id/run` (or the dashboard tile endpoint) in the `interactive` tier when visible (`IntersectionObserver`) or when its tab opens. Collapsed cards do not run until expanded.
- Results are cached (spec 3); materialised reports serve instantly.
- **Empty binding:** if a bound value is empty, the card shows "No data for this record" and does not run.
- **Index guard:** the configurator warns when a binding filters a field not in the dataset's `indexedFields` on a dataset marked `large: true`; such embeds default to collapsed.
- Embedded dashboards use the read-only dashboard grid with tile titles and charts (spec 5 per-tile endpoint).

### 5. Related-list style chart

- Size `compact` renders a small chart with the total and a "View report" link that drills down with the record filter applied, similar to Salesforce report charts on record pages.

## Data Models

### ReportEmbed (`reports_embeds`), changed
- `placement` text default `after-header` (`after-header` | `tab` | `sidebar`), `size` text default `normal` (`compact` | `normal` | `tall`), `collapsed` boolean default false, `visibility_json` jsonb null.
- Order and title reuse the existing `position` and `display_title` columns (as-built note 4).
- Index `reports_embeds_scope_spot_idx (tenant_id, organization_id, host_spot_id) where deleted_at is null`.

## API Contracts

| Method & path | Change |
|---|---|
| `GET /api/reports/embeds/render` | new; batched, ACL- and visibility-filtered |
| `GET /api/reports/embeds` | filters by artifact ACL (no error cards); `z.coerce.boolean` bug fixed |
| `POST/PUT /api/reports/embeds` | placement, size, visibility, title; spot validated against the generated registry |
| `GET /api/reports/embeds/hosts` | new; declared hosts with bindable fields (for the configurator) |

AI/MCP tools: `reports.list_record_embeds`, `reports.create_record_embed` (approval required as a write).

## UI/UX

- Record page: "Customise analytics" (pencil) in the analytics area; Analytics tab when any tab embed exists.
- Cards: `SectionHeader` with title, "As of", refresh, open report; collapsible.
- Configurator as a dialog (Cmd/Ctrl+Enter save, Escape cancel).

## Migration & Compatibility

- Existing embeds migrate to `placement = 'after-header'`, `collapsed = false`.
- Hard-coded spots become generated entries declared by customers, sales and catalog in their `extension-points.ts`.

## Implementation Plan

1. Extension-point host contract + generator + registry; declare hosts in customers, sales, catalog.
2. Render endpoint + lazy cards + empty-binding behaviour + tab and sidebar placements.
3. In-page configurator with preview; visibility rules.
4. Embedded dashboards with charts; compact related-list chart; index guard.

### Testing Strategy
- Unit: binding resolution, condition evaluation, host registry generation.
- Integration: company page loads embeds lazily (no run request until scrolled), empty binding shows empty state, visibility by feature and by condition, user without folder access sees no card, embed created from the record page appears for other users.
- Performance: record page with 5 embeds issues 1 render request on load; first visible card ≤ 300 ms on the 1M dataset with an indexed FK.

## Implementation Status

| Phase | Item | Status | Where |
|---|---|---|---|
| 1 | Host contract `defineReportEmbedHosts` (spot id, aliases, entity, placements, bindable fields incl. `customFields.*`, sample endpoints) | Done | `packages/shared/src/modules/reports/embed-hosts.ts` |
| 1 | Hosts declared by customers (person, company, deal), sales (order, quote), catalog (product) | Done | `customers/extension-points.ts`, `sales/extension-points.ts`, `catalog/extension-points.ts` |
| 1 | Generator plugin → `reports-embed-hosts.generated.ts`; server registry with test seam; normalized host helpers | Done | `reports/generators.ts`, `lib/embed-hosts-registry.ts`, `lib/embed-spots.ts` |
| 1 | One host widget per placement (`after-header`, Analytics tab, sidebar) injected into every declared spot | Done | `widgets/injection-table.ts`, `widgets/injection/record-embed-{host,tab,sidebar}/` |
| 2 | `GET /api/reports/embeds/render` (one request per spot + placement; feature- and folder-ACL-filtered; report definitions and dashboard layouts inline) | Done | `api/embeds/render/route.ts`, `lib/embed-render.ts`, `lib/embed-access.ts` |
| 2 | Lazy cards (`IntersectionObserver`, collapsed cards run on expand), `interactive` tier, "As of", refresh, open link with the record's parameters; empty binding → "No data for this record." | Done | `widgets/injection/record-embed-host/widget.client.tsx` |
| 2 | `GET /api/reports/embeds` filters by artifact ACL; `enabledOnly` boolean bug fixed; placement/size/collapsed/visibility on create/update | Done | `api/embeds/route.ts`, `data/validators.ts`, `commands/embed.ts` |
| 2 | Run guard: an embed run is refused when the embed is hidden from the caller by `requiredFeatures` (404) | Done | `api/reports/[id]/run/route.ts`, `lib/dashboard-request.ts` |
| 3 | In-page configurator dialog ("Customise analytics"): searchable artifact picker, bindings (incl. custom fields), placement, size, collapsed, title, visibility, live preview, delete; optimistic locking | Done | `record-embed-host/EmbedConfiguratorDialog.tsx`, `lib/embed-configurator.ts` |
| 3 | Visibility: `requiredFeatures` (server, wildcard-aware) + record condition tree (client) | Done | `lib/embed-visibility.ts` |
| 3 | Embed commands undoable (create / update / delete) | Done | `commands/embed.ts` |
| 3 | Admin list: spot filter, placement column, version header on toggle/delete; `GET /api/reports/embeds/hosts` | Done | `backend/reports/embeds/page.tsx`, `api/embeds/hosts/route.ts` |
| 4 | Embedded dashboards: read-only grid with tile titles and charts via the spec-5 per-tile endpoint (`embedId` forwarded) | Done | `record-embed-host/EmbeddedDashboard.tsx`, `useDashboardTiles.ts` |
| 4 | `compact` related-list chart with total and "View report" | Done | `record-embed-host/CompactReportChart.tsx`, `backend/reports/[id]/page.tsx` |
| 4 | Index guard: warning in the configurator; new embeds default to collapsed | Done | `lib/embed-spots.ts` (`findUnindexedBindingFields`), `commands/embed.ts` |
| — | Migration `Migration20261207120000` (+ snapshot) | Done | `reports/migrations/` |
| — | AI tools `reports.list_record_embeds`, `reports.create_record_embed` (mutation) | Done | `ai-tools.ts` |
| — | i18n (en/de/es/ko/pl) | Done | `reports/i18n/*.json` |
| — | Unit tests | Done | `__tests__/record-page-embeds.test.ts`, `embed-spots.test.ts`, `embed-card-run.test.tsx`, `embed-configurator.test.tsx`, `ai-tools.test.ts`, `report-dashboard-widget.test.tsx` |
| - | Integration test `TC-REPORTS-006` (hosts, render batching per placement, disabled embed, placement/condition validation, empty-binding refusal) | Done: passes (QA run 2026-12-07) | `__integration__/TC-REPORTS-006.spec.ts` |
| — | Browser checks: lazy loading on a long record page, a second user without folder access, screenshots of the three placements; 1M-row performance target | Open | needs a running app |

## As-built notes

Deviations from the design above, and choices made where the spec was open:

1. **Host ids.** The canonical `spotId` of each host is its existing after-header injection spot id (e.g. `detail:customers.company:after-header`, `crud-form:catalog.product`), so stored embeds keep working without a data migration. `aliases` are supported, and a placement spot id also resolves to its host. Hosts declare `placements` as a map placement → injection spot id (not a list), because each placement lives on a different host spot. `after-header` is mandatory.
2. **Injection stays static.** Injection tables are static files, so `widgets/injection-table.ts` lists the declared placement spots explicitly; a unit test fails when it drifts from the host declarations. A new host module must add its spots there (or ship its own injection) — the generated registry covers validation, the configurator and the render endpoint.
3. **Binding and condition evaluation happen on the client.** The record page already holds the record; the render endpoint does not load it (that would need a per-host loader and a second read of a possibly encrypted record). The server enforces everything that protects data: `requiredFeatures` and folder ACL on render, `enabled` + `requiredFeatures` and the empty-binding guard (spec 1, F-A4) on every embed run. The condition is a presentation rule only; it never widens what a user can query. `recordId` is accepted by the render endpoint for future server-side checks.
4. **Columns.** `sort_order` and `title` reuse the existing `position` and `display_title` columns; no duplicate columns were added.
5. **Analytics tab.** Injected tabs are static, so the Analytics tab shows for every user with `reports.view` on a host page; with no tab embeds it shows an empty state and, for `reports.embed.manage`, the "Customise analytics" button. The sidebar renders nothing when empty.
6. **Placements per host.** Sales documents map `tab` to `sales.document.detail.{kind}:tabs` and `sidebar` to the document details surface (`:details`); the catalog product form supports `after-header` only.
7. **Undo.** The embed commands had no undo; create, update and delete now record snapshots and undo through the standard command undo.
8. **ACL-filtered list.** `GET /api/reports/embeds` loads up to 1000 embeds of the scope, drops those whose artifact the caller cannot open, and paginates in memory (the folder ACL is not expressible in the query).
9. **Spot validation moved to the command.** The zod schema accepts any spot string; the command validates it against the generated registry (the registry is async and server-only).
10. **Index guard** only looks at report `parameter` filters fed by record-field bindings, on datasets marked `large: true`; dashboards are not checked. `collapsed` defaults to the guard's result only when the request does not set it.
11. **Compact "View report"** opens the report with the bound parameters (`?params=`), not a drill filter; the report page now applies `params` even without `drill`.
12. **AI tool `reports.create_record_embed`** requires `reports.view` + `reports.embed.manage` and is a mutation (approval via the agent mutation policy); it sets `requiredFeatures` visibility only, not conditions.
13. **Performance target** (1 render request per placement on load; first card ≤ 300 ms on 1M rows) is designed for but not measured; a host page issues one render request per placement it shows (up to three).

## Risks & Impact Review

#### Embed widens data scope
- **Scenario:** binding resolves empty or to a wrong field.
- **Severity:** High
- **Mitigation:** empty binding never runs (enforced on the server for every embed run); bindings validated against declared host fields; integration test. Bindings resolve on the client (as-built note 3), so a wrong but non-empty field narrows to the wrong record, never widens.

#### Record page slowdown
- **Severity:** Medium
- **Mitigation:** lazy runs, collapsed by default on large datasets, interactive tier timeout, cache.

14. **A card saved to another placement appears at once (QA 2026-12-08).** Every placement host listens to the window event `om:reports:embeds-changed` (`notifyEmbedsChanged(entity, recordId)` in `widgets/injection/record-embed-host/widget.client.tsx`) and reloads when the entity and record match; the configurator's `onSaved` fires it. Before, only the host the dialog was opened from reloaded, so a card saved as Sidebar from "Customise analytics" stayed hidden until a page reload. Covered by TC-REPORTS-031.
15. **Configurator artifact search runs on the server (QA 2026-12-08).** The picker calls `GET /api/reports/reports` or `/dashboards` with `q` and `pageSize=50` (250 ms debounce) instead of filtering the first 100 rows in the browser. The selected artifact, and the edited embed's artifact (loaded by `?id=`), stay known across searches. The title field is labelled "Display title".

## Changelog

### 2026-12-02
- Draft created.

### 2026-12-04
- Phases 1–4 implemented on PR #1: host contract and generated registry, tab and sidebar placements, batched render endpoint with lazy cards, in-page configurator with visibility rules and undoable commands, embedded dashboards with charts, compact chart, index guard, AI tools. Unit tests added; `TC-REPORTS-006` written. Status: In progress until the integration test and UI QA run against a live app.

### 2026-12-08
- Extended QA (TC-REPORTS-031, embeds UI, 7 tests): cross-placement reload and server-side artifact search fixed (As-built notes 14 and 15).
