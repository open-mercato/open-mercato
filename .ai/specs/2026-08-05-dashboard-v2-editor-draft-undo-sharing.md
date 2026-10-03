# Dashboard v2 Editor: Draft Mode, Undo/Redo, Catalog Drawer, View Sharing

## TLDR
**Key Points:**
- Replace live auto-save editing on the Dashboard v2 home with an explicit draft session: changes stay local until **Zapisz**, **Anuluj** discards them, and a multi-step undo/redo history (~50 steps, `Cmd+Z` / `Shift+Cmd+Z`) covers every layout operation.
- Replace the bare-list "Dodaj widżet" modal with a 400 px Drawer catalog: search, module categories, cards with icon + translated title/description, multiple instances of the same widget allowed.
- Consolidate the five per-card edit icons into a drag handle plus one `⋯` menu (Rozmiar, Kolor, Ustawienia, Duplikuj, Usuń) with a new Duplicate action.
- Add view sharing for every user with `dashboards.configure`: share a saved view to users/roles, recipients see it read-only under a "Udostępnione" group and can copy it; an admin-gated toggle marks a shared view as the recipients' default.

**Scope:**
- `packages/ui/src/backend/dashboard/v2/*` (DashboardScreenV2, DashboardHeader, WidgetCardV2, new CatalogDrawer, new history helper) plus focused tests.
- `packages/core/src/modules/dashboards`: layout API accepts duplicate `widgetId`s (verify validators), new share entity + API routes, ACL feature for setting defaults.
- App-level i18n keys (en/pl/es/de) in `apps/mercato/src/i18n` mirrored to `packages/create-app/template/src/i18n`.

**Out of scope:**
- No separate full-screen builder, no dashboard tabs/pages, no free 2D canvas, no widget height control, no template gallery, no versioning history.
- No new AI surface; the existing custom-metric "Opisz z pomocą AI" stays unchanged.
- No changes to widget data APIs, charts, or the global date-range mechanism.

## Related Context
- Base branch: PR #3766 `feat/dashboard-v2-analytics-home` (Dashboard v2 lives only there).
- Current editor: `packages/ui/src/backend/dashboard/v2/DashboardScreenV2.tsx` (auto-save via `useGuardedMutation` on every `updateLayout`), `GridLayout.tsx` (dnd-kit reorder + 4-step width snap), `PresetSwitcher.tsx` (private views, max 12).
- Role-scoped widget availability already exists (`dashboards.admin.assign-widgets`, role entity in `data/entities.ts`) — sharing reuses the role concept for recipients.
- DS: `@open-mercato/ui/primitives/drawer` (width 400), `SearchInput`, `DropdownMenu`, `IconButton`; rules in `.ai/ds-rules.md`.

## Problem Statement
The current editor supports only per-user personalization and saves every click immediately to the live dashboard: a slip during editing is instantly persisted, there is no undo, no cancel, and no way to hand a good layout to anyone else. The add-widget dialog is a flat list of names with one instance per widget type, and five header icons crush card titles in narrow columns. Users cannot recover from mistakes and cannot share their work — both are prerequisites for dashboards that teams actually standardize on.

## Design Decisions
1. **Draft session per edit** — entering "Dostosuj" snapshots the saved layout; all operations mutate a local draft with an operation history (max 50 entries). Top bar: `Edytujesz: {nazwa}` + chip `Szkic`, actions `Cofnij` `Ponów` `Anuluj` `Zapisz` (primary until sharing lands, then `Udostępnij…` joins). Removing a widget shows a 5 s toast "Usunięto widżet {tytuł}" with `Cofnij` instead of a confirm dialog.
2. **Cancel semantics** — `Anuluj` restores the pre-edit snapshot; a confirm dialog appears only when the draft differs: "Odrzucić zmiany w widoku {nazwa}? ({n} zmian)".
3. **Catalog drawer** — Drawer (400) with `SearchInput` ("Szukaj widżetów..."), sections per module category (Analityka, Klienci, Sprzedaż, Zespół, Inne), one card per widget: icon tile, translated title + description, `Dodaj` button; adding does not close the drawer; empty search shows "Brak widżetów pasujących do „{fraza}"." Duplicates allowed — layout items are keyed by `item.id`, not `widgetId`.
4. **Card actions** — edit header shows drag handle + `⋯` (DropdownMenu): Rozmiar (submenu sm/md/lg/full), Kolor (submenu), Ustawienia, Duplikuj, Usuń. Duplicate clones size/accent/settings and inserts after the source.
5. **Sharing (phase 2)** — new entity `DashboardViewShare` (viewId/preset ref, ownerUserId, recipient user/role, isDefault flag, tenant/org scope). Every user with `dashboards.configure` may share; the "Ustaw jako domyślny widok odbiorców" toggle requires a new `dashboards.views.set-default` feature. Recipients see shared views read-only in a "Udostępnione" group with "Zapisz jako mój widok" (copy) and "Ukryj z listy"; owner updates propagate to the shared original, never to copies; a personal choice always beats a pushed default.

## Rollout
- Phase A (UI only, this spec's first PR-sized slice): decisions 1–4 + tests.
- Phase B (backend): decision 5 with migration files included in the change, integration coverage for share/list/default APIs.

## Changelog
- 2026-08-11: Follow-up scope shipped on the same branch:
  - **Card height control** — `DashboardLayoutItem.height?: 'sm' | 'md' | 'lg'` (additive; absent = auto). Steps map to `min-h-48 / min-h-80 / min-h-112` on the grid item; charts stretch via `ResponsiveContainer height="100%"`. Picker lives in the card `⋯` menu ("Wysokość": Auto/Niska/Średnia/Wysoka). Field is whitelisted in the client save payload, the layout PUT sanitizers (top-level + presets), the item PATCH route, `dashboardLayoutItemSchema`/`dashboardLayoutItemPatchSchema`, and `normalizeLayoutItems`.
  - **Section headers** — implemented as a widget (`dashboards.layout.sectionHeader`, `widgets/dashboard/section-header/`), not a layout-model change: full-width, `chromelessCard` + `hideCardHeader`, settings = title + optional description, renders as a slim typographic divider (`h2` + muted description), returns `null` in view mode when untitled. Inherits drag/undo/draft/sharing/persistence from the existing item machinery. `WidgetCardV2` now applies `min-h-40` only to chromed cards so chromeless dividers stay slim.
  - Known platform caveat surfaced during testing: tenants with explicit `dashboard_role_widgets` assignments do not see newly registered widgets until an admin re-saves assignments (the allowed set is a frozen id list).
