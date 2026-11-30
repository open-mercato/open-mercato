# Standalone WMS inventory and optional fulfillment

Extends: .ai/specs/2026-04-15-wms-phase-1-core-inventory.md
Extends: .ai/specs/2026-11-05-issue-8784-module-dependency-integrity.md

## TLDR

Warehouse operators can use Catalog and WMS without installing Sales or Customers. An optional Sales integration preserves order-driven warehouse assignment, reservation, and cancellation. Sales order and quote entry can use document snapshots when the Customers module is absent.

## Overview

The initial WMS implementation declares Sales because fulfillment and inventory live in the same module. WMS owns physical inventory. Sales owns order documents. Customers provides optional ASN vendor resolution and optional Sales customer and address lookup.

## Resolved assumptions (autonomous defaults)

- Choose the optional integration module from #5260. The user approved the proposed architecture and delivery in one PR.
- Keep the existing WMS starter's order fulfillment configuration and offer an inventory-only starter alongside it. A legacy app with both peers gets an additive activation bridge during the compatibility window.
- Include the Customers-specific portion of #9207 so the Sales integration also works in a deployment without Customer records. Catalog remains the inventory item provider.
