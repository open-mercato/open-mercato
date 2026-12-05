# Standalone WMS inventory and optional fulfillment

Extends: .ai/specs/2026-04-15-wms-phase-1-core-inventory.md
Extends: .ai/specs/2026-11-05-issue-8784-module-dependency-integrity.md

## TLDR

Warehouse operators can use Catalog and WMS without enabling Sales or Customers. An optional Sales integration preserves order-driven warehouse assignment, reservation, and cancellation. Sales order and quote entry can use document snapshots when the Customers module is absent.

## Overview

The initial WMS implementation declares Sales because fulfillment and inventory live in the same module. WMS owns physical inventory. Sales owns order documents. Customers provides optional ASN vendor resolution and optional Sales customer and address lookup.

## Resolved assumptions (autonomous defaults)

- Choose the optional integration module from #5260. The user approved the proposed architecture and delivery in one PR.
- Keep the existing WMS starter's order fulfillment configuration and offer an inventory-only starter alongside it. A legacy app with both peers gets an additive activation bridge during the compatibility window.
- Include the Customers-specific portion of #9207 so the Sales integration also works in a deployment without Customer records. Catalog remains the inventory item provider.

## Problem Statement

The WMS metadata requires Sales, which requires Customers. Warehouse operators need to configure warehouses and locations, receive stock, and manage provisional reservations for external sources without enabling either module. The current registration also evaluates Sales-dependent enrichers and publishes Sales-specific routes, subscribers and widgets whenever WMS is enabled. Issue [#5260](https://github.com/open-mercato/open-mercato/issues/5260) tracks this dependency. Issue [#9207](https://github.com/open-mercato/open-mercato/issues/9207) tracks the reciprocal obstacle for apps that keep Sales fulfillment and omit Customers.

## Proposed Solution

Run the inventory and fulfillment layers in independently selectable module combinations. Odoo separates its [Inventory module](https://github.com/odoo/odoo/blob/19.0/addons/stock/__manifest__.py) and [Sales stock integration](https://github.com/odoo/odoo/blob/19.0/addons/sale_stock/__manifest__.py), with automatic integration when both peers are present. Open Mercato uses the same dependency direction, with legacy activation scoped to the upgrade window.

## Delta

### Capability: warehouse inventory

- ADDED. WHEN the app enables Catalog and WMS with the platform modules required by Catalog, THEN WMS generates, initializes, and serves warehouse, inventory and receiving operations with Sales and Customers absent.
- ADDED. WHEN an inventory-only app reads a historical Sales reservation source or an ASN vendor ID, THEN WMS returns the existing reference IDs, and operators can release active historical reservations through the normal WMS command.

### Capability: sales fulfillment

- MODIFIED. WHEN an app enables the Sales integration, THEN order confirmation reserves stock, cancellation releases stock, and the order can be assigned to a warehouse through the existing routes. Frozen by: `TC-WMS-004` and the WMS order reservation integration suite.
- ADDED. WHEN Sales fulfillment runs without Customers, THEN authorized users can enter an order or quote using customer and address snapshots and fulfill the order through WMS.
- MODIFIED. WHEN a WMS app enables Customers, THEN the ASN validation and labels are provided by its Customers adapter. Frozen by: WMS ASN vendor and list enricher unit tests.

## Architecture

- `wms` requires `catalog`. WMS owns inventory commands, storage, warehouse assignment persistence and the interfaces for optional reservation source and ASN vendor lookups. Lookup inputs carry organization and tenant scope.
- `wms_sales` requires `wms`, `sales`, and `catalog`. It registers the Sales lifecycle subscribers, order inventory and warehouse assignment routes, Sales enrichers, order widgets and reservation source labels. It uses WMS inventory commands for reservation changes.
- `wms_customers` requires `wms` and `customers`. It implements the ASN vendor resolver using scoped Customers lookups. An ASN can omit its vendor or retain an opaque vendor UUID when the adapter is absent. When the adapter is present, a supplied UUID must resolve in the current organization.
- Catalog delegates Sales tax and channel lookups to contributions supplied by Sales. Catalog owns the offer API and declares the channel entitlement descriptors alongside it. The entitlement IDs are still scoped to the Sales module at runtime.
- `sales` requires Catalog and Dictionaries. Sales stores its own customer and address snapshots and consults Customers only when available. Ecommerce declares its existing Customers dependency directly for linked buyer reads. Customer Accounts and Customer Groups stay optional in Ecommerce.
- The literal Classic and WMS starter configurations register both integrations. The `wms-inventory` starter adds Catalog and WMS to the Empty platform with Catalog's required modules. A resolver bridge adds the appropriate integration to legacy app registrations using the corresponding built-in Core modules.

## Data Models

WMS continues to own the warehouse assignment table and existing UUID references. Sales retains existing customer and address snapshots. This work does not require a database migration.

## API Contracts

The Sales integration keeps the `/api/wms/sales-orders` routes, request and response shapes, scoped mutations and permission checks in combined deployments. Both integrations preserve the existing owner IDs and labels when present. Standalone reservation and ASN lists keep their historical reference IDs. Sales order and quote writes accept manual snapshots with optional IDs. Without Customers, edits retain the existing snapshots when IDs are unchanged. Supplying a different ID clears the corresponding previous snapshot unless the caller supplies a replacement.

## Frontend Architecture Contract

The server-selected module registry controls which Sales widgets and data providers are registered. The stock context and stock column use their existing client boundary and backend APIs. In Sales, customer-linked picker state depends on the enabled module registry and historical snapshots remain readable. Inventory-only builds exercise startup and the Inventory UI without adding a server provider or new client data graph.

## Migration & Backward Compatibility

For at least one minor release, regeneration automatically configures the corresponding integrations for legacy apps using the stock Core peers. An explicit conditional registration whose condition is false suppresses the bridge for that connector. Add explicit `wms_sales` and `wms_customers` entries to long-lived app configurations before the bridge is retired. For inventory-only deployments, configure `wms-inventory` or select Catalog and WMS with Catalog's dependency closure. Keep warehouse assignment records, existing Sales event and command IDs, WMS notification IDs, widget IDs and ACL feature names. Scope and rollback stay tied to the existing commands and records.

## Edge Cases & Failure Scenarios

- With Sales absent, a reservation record created while the integration was enabled still has its original ID and source reference.
- With Customers present, a vendor or address that cannot be resolved in the active scope produces its existing validation response. An operational failure in an enabled provider is still an error.
- Legacy activation requires both corresponding stock modules and an available connector descriptor. Explicit connector registration and the bridge can coexist without generating duplicate route or subscriber registrations.
- Before this change, Sales generated only when Customers was enabled in the application configuration. Upgrades honor those entries. Apps selecting Sales without Customers can use manual snapshots. Module authors whose modules require Customers at runtime must declare it directly.
- With Sales absent, Catalog skips Sales-provided channel and tax lookups. Numeric tax amounts remain available. Catalog channel offers retain their existing Sales entitlement and require Sales to be enabled.

## Risks & Impact Review

| Failure | Severity | Mitigation |
| --- | --- | --- |
| Missing order subscriber or mapping during upgrade | High | Verify legacy config auto-activation and existing confirmation, release and assignment APIs. |
| Historical source rows require a peer that is no longer installed | Medium | Preserve IDs and treat labels as optional enrichment. |
| Cross-organization source resolution | High | Preserve existing organization and tenant scope on all provider reads and existing assignment writes. |
| Snapshot-only document accidentally calls a missing customer API | Medium | Exercise the absent-module Sales UI and order and quote API in the packed lane. |
| Integration enabled twice | Medium | Explicit registration takes precedence and generated route ownership stays singular. |

## Integration coverage

| Configuration | Paths |
| --- | --- |
| Inventory-only WMS | Discovery and production login, warehouse, Catalog product, ASN/vendor fallback, inventory adjustment, reservation and release, and warehouse UI. |
| Sales fulfillment without Customers | Order and quote document writes, warehouse assignment and reservation lifecycle through the legacy WMS URLs, and Sales document UI. |
| Legacy WMS, Sales and Customers | Configuration without explicit connector entries, generation and boot, order assignment, and existing ASN vendor validation or labels. |

## Final Compliance Report

The design uses the existing module registry, scoped data readers, command bus, event subscribers and widget injection. Contract verification requires the packed lane and the existing full-app tests. Implementation evidence is recorded in the execution plan and PR.

## Changelog

- 2026-11-30 — Defined the optional Sales and Customers integration boundaries, transition behavior, and packed verification.

## Phasing

Phase 1 separates implementation ownership and adds compatibility activation. Phase 2 adds the standalone configurations and verifies inventory and fulfillment.

## Implementation Plan

1. Characterize order assignment, reservation and vendor resolution at existing call sites.
2. Split WMS integration registration and preserve scoped reads, writes and historical records.
3. Make Sales customer and address data optional and document dependency adoption.
4. Add the inventory-only starter and packed checks for the three supported configurations.
5. Run the local validation gate and review compatibility, scope and packed CI evidence.
