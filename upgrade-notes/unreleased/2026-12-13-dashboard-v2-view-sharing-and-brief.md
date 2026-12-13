---
pr: 12167
spec: .ai/specs/2026-11-26-dashboard-v2-filters-and-date-meaning.md
---

## Dashboard v2 view sharing, Brief and order watch (#12167)

Run `yarn db:migrate`. Two new tables, `dashboard_view_shares` and `dashboard_attention_states`, hold views shared with other people and roles, and each user's dismissed or snoozed Brief items. Both are tenant and organization scoped. The dashboards privacy handler now exports and erases them together with `dashboard_layouts` and `dashboard_user_widgets`, and the `auth.user.deleted` cleanup removes them too.

Three additive ACL features, `dashboards.views.share`, `dashboards.views.share-organization` and `dashboards.views.set-default`, reach existing roles with `yarn mercato auth sync-role-acls`.

New API routes are additive: `dashboards/views/shares`, `dashboards/views/shared`, `dashboards/views/share-recipients`, `dashboards/attention`, `dashboards/attention/state`, `dashboards/analytics/filter-values`, `dashboards/compose`, `dashboards/generate`, `sales/order-follow-ups` and `sales/dashboard/order-watch`. The order watch widget needs the `perspectives` module.
