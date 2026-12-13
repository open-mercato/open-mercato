---
pr: 3766
spec: .ai/specs/2026-07-02-dashboard-v2-analytics-home.md
---

## Dashboard v2 is now the default backend home (#3766)

`DashboardScreen` from `@open-mercato/ui/backend/dashboard` now renders Dashboard v2 at `/backend`. The legacy implementation remains exported as `DashboardScreenLegacy` and is available at `/backend/dashboard/legacy`, so standalone apps can pin the old surface while they verify the new analytics home. Dashboard Views are stored in the existing per-user `layoutJson`; no database migration is required.

After deploying, sync the two additive ACL features and roll the new analytics widgets onto existing tenant role allowlists:

```bash
yarn mercato auth sync-role-acls
yarn mercato dashboards enable-analytics-widgets --tenant <tenantId> [--org <orgId>]
```

The targeted widget command is idempotent. Run it for each tenant that should receive `dashboards.analytics.customMetric` and `dashboards.analytics.aiInsights`.
