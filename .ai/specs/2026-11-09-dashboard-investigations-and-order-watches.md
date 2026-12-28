# Dashboard investigations and order watches

The Brief should carry a selected finding into Ask, and let a user return to specific orders that still need action. The first investigation compares revenue, order count and average order value. The first watch follows paid orders waiting for shipment.

## Interaction and data

- Opening an investigation preserves its metric, period and comparison. An ambiguous reference to several declines requires a selection. Calculations use scoped dashboard analytics. Results distinguish changes in count, basket size, both, or insufficient evidence. The orders link uses the same placement dates as the metric.
- A user confirms an editable watch threshold and reviews records added, retained and removed since their acknowledged review. Leaving the result set does not establish a shipping outcome.
- Selected orders become references in a task draft. An operator chooses an assignee and date before creation. Subsequent reviews should show the assignment only to permitted viewers.

## Implementation

- `POST /api/dashboards/generate` accepts an optional investigation containing the selected KPI, date range, comparison and the numeric facts that were visible when it was selected. It checks access to the relevant analytics entities before sending those facts to the configured model. Without a model, the same comparison determines the order of the charts. Money comparisons need a verified common currency.
- The order table accepts `placedAtFrom` and `placedAtTo` as inclusive UTC calendar days. Changing organization or date range starts a fresh Brief.
- `GET /api/sales/dashboard/order-watch` resolves the active selection, applies dashboard and sales permissions, and reads matching orders or requested record IDs. The threshold runs from order placement. A personal perspective stores the threshold and the last acknowledged set of IDs per user and effective organization scope. Users confirm a new baseline after reviewing changes. The maximum snapshot is 10,000 orders.
- `GET /api/sales/order-follow-ups` returns visible open assignments for the requested orders. POST creates a CRM task through the existing interaction command with order references, an owner, and a due date. A CRM task belongs to one customer. Only orders for that customer in the current organization can be grouped together. Orders without a CRM customer can still be reviewed.
- The demo seed runs in a single transaction and does not run as part of normal tenant initialization.
- Module ownership: the order watch belongs to `sales`. Its panel, its follow-up task list and its client live in `sales/widgets/injection/order-watch/` and are injected into the brief through the host `dashboards.brief:watch` (declared in `dashboards/extension-points.ts`). The brief renders the host as an always-on section and, when a watch is registered and the ask is recognised as one, as the answer to that ask; without `sales` the brief has no watch and the ask goes to the regular session. The follow-up route lives in `sales` because it joins orders with CRM tasks and `sales` already requires `customers`. Storing the watch needs `perspectives`, which `sales` declares as an optional dependency; without it the panel stays empty.
- The link from a scheduled task to its order comes from `sales` as well: the widget `sales.injection.schedule-order-link` contributes the address of a linked `sales:order` to the schedule's link registry (`linkHrefs`), so `customers` holds no sales address.
- Links from a number to its records are declared by the module that owns the analytics entity (`records` in its `analytics.ts`: the list address and, optionally, its date parameters). The insights route returns the link with each metric; the findings list, the metric explorer and the investigation use it and show no link when none is declared.

## Migration & Backward Compatibility

There is no database migration. Use additive parameters for investigation context and order placement dates. Existing dashboard requests and saved views continue to use their current defaults. Additive contract surface: the injection host `dashboards.brief:watch` (context `{ mode, context, refreshToken?, goal?, onExit? }`), the optional `records` member of an analytics entity config, the optional `linkHrefs` member of a schedule link type widget, and the optional `perspectives` dependency of `sales`. The follow-up route and the seed command had not been released under their earlier addresses.

## Demo

In a disposable organization with a configured base currency run `yarn mercato sales seed-revenue-scenarios --tenant <tenant-uuid> --org <org-uuid>`. This optional seed uses September 2025 and refuses a populated window outside its fixture. Select the demo organization and compare each custom range with the previous period.

| Active range | Revenue | Orders | Average order |
| --- | --- | --- | --- |
| Sep 8–14 | 2,800 → 1,400 | 28 → 14 | 100 → 100 |
| Sep 22–28 | 2,800 → 1,400 | 28 → 28 | 100 → 50 |

Investigate the revenue finding in both periods and open the underlying orders. The respective count and basket comparisons should explain the different layouts.

## Integration coverage

Exercise the Brief entry point, clarification, contextual generation and order list drill-down. Verify watch ownership, baseline updates, unchanged totals with changed membership, and task validation and visible assignments. Use independent fixtures and clean them up after each run.

## Changelog

- 2026-11-09: Added the revenue investigation, watch and task handoff scenarios.
- 2026-11-10: Investigation screen rebuilt on shared dashboard components (conclusion as the title, KPI-style fact cards, charts in one grid, shared prompt field); details in the 2026-11-10 entries of `2026-10-25-dashboard-v2-signal-attention-brief.md`. Captured facts, the generate payload and the orders drill-down link are unchanged.
- 2026-11-10: Order watch panel and its follow-up task list restyled on DS components (session-style header with labelled actions, grouped counts as a segmented control, one paginated order list, confirmation before Stop watching). The watch rule, review baseline, persistence and task creation are unchanged; unit tests updated for the new group controls.
- 2026-11-10: Session screen reads top to bottom as one answer. Order is now header, title with period, numbers, charts, then the refine field and starter chips; the field used to sit between the number and its chart. A single fact is a headline number with its change under the title instead of a full-width card that repeated the chart's header; two or more facts keep their tiles. `Back to Brief` is a ghost button on the left, actions stay on the right, and `View orders in this period` is shortened to `View orders` (five locales). Trends drawn by the custom metric widget (line and bar over a date field, count and sum only) now have a point for every bucket of the period up to today, zero where nothing happened (`lib/seriesGaps.ts`, unit tested); before, quiet days were skipped and the line stopped at the last day with records.
- 2026-12-09: Order watch moved to the `sales` module and injected into the brief through `dashboards.brief:watch`; follow-up route moved to `/api/sales/order-follow-ups`; record links declared per analytics entity; revenue scenarios seed moved to `mercato sales seed-revenue-scenarios`. Reason: main enforces module decoupling and `dashboards` may not reference business modules.
