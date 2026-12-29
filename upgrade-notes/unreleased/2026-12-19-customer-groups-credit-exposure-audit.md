---
spec: 2026-08-14-customer-groups-and-b2b-terms
---

## Audit credit exposure daily for existing organizations (#8822)

Run the `customer_groups.register-credit-exposure-audit-schedule` upgrade action once for each existing organization with Customer Groups and Scheduler enabled. The action registers the daily credit exposure audit (cron `0 3 * * *`, UTC) for that organization. The audit compares each credit account's ledger balance with its recomputed exposure and reports any difference. If the organization already has the schedule, the action leaves it as it is, so a schedule an operator disabled stays disabled. Run the action from the upgrade banner or the upgrade-actions CLI with `UPGRADE_ACTIONS_ENABLED=true`. Organizations created after the upgrade get the schedule automatically.

The new in-app notification type `customer_groups.credit.limit_exceeded` tells the customer's account manager, or staff holding `customer_groups.credit.manage` in the organization, when a credit reservation is refused over the limit or when the audit finds a drifting account above its limit. The notification links to the Credit tab of the customer's page.

This upgrade requires no database migration.
