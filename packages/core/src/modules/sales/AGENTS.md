# Sales Module — Agent Guidelines

Use the sales module for orders, quotes, invoices, shipments, and payments. This module has the most complex business logic in the system.

## Always

1. **MUST use `salesCalculationService` from DI** for document math.
2. **MUST follow document flow**: Quote → Order → Invoice (quote optional)
3. **MUST scope all documents to a channel** — channel selection affects pricing, numbering, and visibility

## Ask First

- Ask before changing the Quote → Order → Invoice flow, workflow states, numbering rules, or channel scoping behavior.
- Ask before changing configuration entity semantics for statuses, methods, channels, price kinds, adjustment kinds, or document numbers.

## Never

- Never reimplement document math inline.
- Never skip configured document workflow states.
- Never modify configuration entities directly; use the admin UI or setup hooks.
- Never inline price calculations.

## Validation Commands

```bash
yarn db:generate
yarn generate
yarn workspace @open-mercato/core build
```

## Document Flow

```
Quote → Order → Invoice
         ↓
    Shipments + Payments
```

- Quotes convert via `sales.quotes.convert_to_order`; orders MAY also be created without a quote
- Orders track shipments and payments independently
- Each entity has its own status workflow — MUST NOT skip workflow states

## Pricing Calculations

Resolve `salesCalculationService` from DI for all document math:

```typescript
const calcService = container.resolve('salesCalculationService')
```

- Dispatches `sales.line.calculate.*` / `sales.document.calculate.*` events
- Register line/totals calculators or override via DI
- **Catalog prices:** `lib/buyerPrice.ts` (`GET /api/sales/buyer-price`) only suggests the customer's price in the line dialog, through `catalogBuyerPricingService`. Saved lines keep the submitted price. Never reimplement price selection here.

## Data Model Constraints

### Core Entities
- **Sales Orders** — confirmed customer orders. MUST have a channel and at least one line
- **Sales Quotes** — proposed orders; deleted on conversion
- **Order/Quote Lines** — individual items. MUST reference valid products
- **Adjustments** — discounts/surcharges. MUST use registered `AdjustmentKind`

### Fulfillment
- **Shipments** — delivery tracking. MUST follow status workflow
- **Payments** — payment recording. MUST follow status workflow
- **Returns** — order returns with line selection; create return generates line-level adjustments (kind `return`, negative amounts), updates `returned_quantity`, recalculates order totals. Use `sales.return.create` command; list via `GET /api/sales/returns?orderId=...`

### Configuration — MUST NOT Modify Directly
- **Channels** — sales channels (web, POS). Configure via admin UI
- **Statuses** (order, payment, shipment, line) — workflow states. Seed via `setup.ts`
- **Payment/Shipping Methods** — configure via admin UI
- **Price Kinds, Adjustment Kinds** — configure via admin UI
- **Document Numbers** — numbering sequences. Configure via `setup.ts`

## Channel Scoping

Sales documents are scoped to channels. Channel selection affects:
- Available pricing tiers
- Document numbering sequences
- Visibility in admin UI

## Key Directories

`api/` (CRUD routes), `backend/` (admin pages), `commands/` (undoable commands), `components/` (shared React UI), `data/` (ORM entities/validators), `emails/` (templates), `lib/` (pricing/shipments/perfSeed), `services/` (calculations/scoping), `subscribers/` (events), `frontend/quote/` (public quote view).

## Reference Patterns

`api/orders/route.ts` (complex CRUD), `backend/sales/` (detail pages), `services/` (calculations), `subscribers/` (emails), `notifications.ts` / `widgets/notifications/`.

## CLI

- `mercato sales seed-perf` — deterministic performance fixtures (`perf-v1`, `XS|S|M|L`, `@open-mercato/shared/lib/perfSeed`, optional `--link-existing` with `--customers-catalog` / `--catalog-catalog`, `manifest.json`/`catalog.json`, `TenantDataEncryptionService`); see `.ai/specs/2026-12-21-sales-performance-seeding.md`. Reindex afterwards (`search reindex` + `query_index reindex`).
