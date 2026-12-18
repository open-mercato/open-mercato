# Sales document currency integrity

Status: Implemented source correction; review and live QA pending.
Issues: #11223; partial safeguard for #13082.

## Problem

Sales document calculations aggregate scalar amounts without conversion. A line or shipping adjustment in another currency therefore changes the amount payable at face value. Adding the first foreign line also silently changes the document currency.

## Decision

Require lines and adjustments to use the document currency before invoking document calculations, and verify calculator output before persistence. Reject mismatches with a translated 400 response. A missing adjustment currency retains its existing document-currency interpretation. Keep exact amount, discount, tax, UOM, shipping and catalog snapshots intact; do not rewrite existing documents or recalculate their persisted totals as a migration.

Quotes have no booked FX rate. The order exchange rate is not an arbitrary price-currency/document-currency pair. This correction chooses the refusal behavior explicitly allowed by #11223. For #13082, refusal is a corruption safeguard, not complete acceptance: the automatic shipping charge still needs a supported document-currency charge or FX valuation path. It does not choose valuation dates, fetch rates, invoke providers, introduce an FX rate, or reinterpret existing numbers. Existing Money/Currency and rate contracts remain unchanged; no new monetary field or calculation is introduced.

Remove the first-line currency auto-switch. The line editor rejects a foreign catalog/service price before mutation. The shipment dialog rejects a checked shipping adjustment with a foreign method currency before creating the shipment, avoiding a partially completed shipment/adjustment operation. A shipment without that optional adjustment remains valid.

## Migration & Backward Compatibility

No routes, payload fields, schemas, permissions, entities, import paths or event IDs change. Invalid cross-currency line/adjustment writes now fail rather than persisting incorrect totals. Callers must supply a price in the document currency. Existing mismatched graphs cannot be recalculated into a new incorrect persisted total; correcting their currency/price is an explicit user action. No automatic data repair or conversion is performed.

## Validation

Focused command tests exercise real quote/order create, line upsert and adjustment upsert with the real calculation service. Rejected foreign writes must leave document currency unchanged and must not persist line/adjustment rows. A same-currency shipping write must preserve the existing line and yield the expected persisted document total. Existing discount, exact amount, tax and UOM tests remain applicable.

Dialog tests exercise actual submit handlers: a foreign service price sends no line mutation, and a checked foreign shipping adjustment creates no shipment. Browser/API integration with self-contained tenant, USD/PLN, catalog/service and shipping fixtures remains a live QA gate; no shared app/database resources are allocated by this source task.
