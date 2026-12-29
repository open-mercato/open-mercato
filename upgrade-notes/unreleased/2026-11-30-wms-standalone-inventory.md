---
pr: 11280
spec: .ai/specs/2026-11-30-wms-standalone-inventory.md
---

## WMS inventory and optional Sales fulfillment (#5260)

The `wms-inventory` starter enables Catalog and WMS for warehouse, receiving, stock and reservation operations. The `wms` and Classic starters include `wms_sales` for order assignment and automatic stock reservation and `wms_customers` for ASN vendor validation and labels.

For existing apps, regenerate after the upgrade. A compatibility bridge enables each integration for at least one minor release when its corresponding built-in Core modules are enabled. An explicit conditional registration with a false condition keeps that integration disabled. To make the configuration explicit before that bridge is retired, add the applicable registrations to the `enabledModules` array in `src/modules.ts`:

```ts
{ id: 'wms_sales', from: '@open-mercato/core' },
{ id: 'wms_customers', from: '@open-mercato/core' },
```

`wms_sales` requires WMS, Sales, and Catalog. `wms_customers` requires WMS and Customers. The integrations preserve existing warehouse assignments and the WMS Sales-order endpoints. Existing widget overrides continue to use `wms:order-items-stock-column:widget` and `wms:sales-order-stock-context:widget`, including overrides that disable a widget. Sales can also run with document snapshots when Customers is absent. Modules that require Customers at runtime must declare their own Customers dependency.

When upgrading ejected Catalog or Sales source, synchronize the channel ACL declarations with the current Core modules. Keep one declaration for each existing `sales.channels.view` and `sales.channels.manage` feature with `module: 'sales'`. Ejected Sales source also needs the current catalog commerce lookup contribution to supply channel and tax data to Catalog.

See the [standalone WMS specification](../../.ai/specs/2026-11-30-wms-standalone-inventory.md) for the supported combinations and verification plan.
