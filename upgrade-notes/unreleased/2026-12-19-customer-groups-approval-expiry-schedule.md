---
spec: 2026-08-14-customer-groups-and-b2b-terms
---

## Schedule purchase approval expiry for existing tenants (#8822)

Run the `customer_groups.register-approval-expiry-schedule` upgrade action for existing tenants with Customer Groups and Scheduler enabled. The action registers the hourly expiry sweep for pending purchase approvals. If the tenant already has the schedule, the action reuses it. Run the action from the upgrade banner or the upgrade-actions CLI with `UPGRADE_ACTIONS_ENABLED=true`.

This upgrade requires no database migration.
