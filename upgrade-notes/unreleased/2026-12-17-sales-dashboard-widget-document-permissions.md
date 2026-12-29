---
pr: 12984
spec: .ai/specs/implemented/SPEC-009-2026-01-27-sales-dashboard-widgets.md
---

## Sales dashboard widgets require sales document read permissions (#12984, originally #12812)

The **New Orders** (`sales.dashboard.newOrders`) and **New Quotes** (`sales.dashboard.newQuotes`) dashboard
widgets and their API routes now require `sales.orders.view` and `sales.quotes.view` respectively, in addition
to `dashboards.view` and the widget's own feature (`sales.widgets.new-orders` / `sales.widgets.new-quotes`).
Multi-organization and explicit `?organizationId=` requests also verify these grants per organization.

Default sales roles already carry these grants. Operators with custom roles intended to view these widgets
should verify that the corresponding sales document read feature is granted. No data migration is required.
