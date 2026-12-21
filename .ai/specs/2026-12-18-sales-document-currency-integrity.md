# Sales document currency integrity

Status: Implemented source correction; review and live QA pending.
Issues: #11223, #13082.

## Problem

Sales document calculations aggregate scalar amounts without conversion. A line or shipping adjustment in another currency therefore changes the amount payable at face value. Adding the first foreign line also silently changes the document currency.

## Decision

Require lines and adjustments to use the document currency before invoking document calculations, and verify calculator output before persistence. Reject mismatches with a translated 400 response. A missing adjustment currency retains its existing document-currency interpretation. Keep exact amount, discount, tax, UOM, shipping and catalog snapshots intact; do not rewrite existing documents or recalculate their persisted totals as a migration.

Quotes have no booked FX rate. The order exchange rate is not an arbitrary price-currency/document-currency pair. This correction chooses the refusal behavior explicitly allowed by #11223. For #13082, the operator explicitly enters net and gross shipping charges in the document currency when the selected carrier quote uses another currency. Both Money inputs remain blank until entered and are resolved using tenant currency precision, validated for currency, precision and nonnegative value before shipment creation. No FX rate or tax ratio is inferred. The native carrier quote remains unchanged. It does not choose valuation dates, fetch rates, invoke providers, introduce an FX rate, or reinterpret existing numbers. Existing Money/Currency and rate contracts remain unchanged; no new monetary field or calculation is introduced.

Remove the first-line currency auto-switch. The line editor rejects a foreign catalog/service price before mutation. The shipment dialog requires explicit document-currency shipping charges for a checked adjustment with a foreign method currency before creating the shipment, avoiding partial operations caused by invalid input. It serializes resolved Money into the existing order-adjustment API fields. Existing later transport failures retain the previous error flow. A shipment without that optional adjustment remains valid.

## Migration & Backward Compatibility

No routes, payload fields, schemas, permissions, entities, import paths or event IDs change. Invalid cross-currency line/adjustment writes now fail rather than persisting incorrect totals. Callers must supply a price in the document currency. Existing mismatched graphs cannot be recalculated into a new incorrect persisted total; correcting their currency/price is an explicit user action. No automatic data repair or conversion is performed.

## Validation

Focused command tests exercise real quote/order create, line upsert and adjustment upsert with the real calculation service. Rejected foreign writes must leave document currency unchanged and must not persist line/adjustment rows. A same-currency shipping write must preserve the existing line and yield the expected persisted document total. Existing discount, exact amount, tax and UOM tests remain applicable.

Dialog tests exercise actual submit handlers: a foreign service price sends no line mutation, and a checked foreign shipping adjustment with missing/invalid Money creates no shipment. A valid explicit PLN charge on a USD carrier quote creates one shipment and one PLN adjustment; the real adjustment command persists the entered PLN amounts and matching document totals. Browser/API integration with self-contained tenant, USD/PLN, catalog/service and shipping fixtures remains a live QA gate; no shared app/database resources are allocated by this source task.

## Changelog

- 2026-12-19: Route computed return create/undo/redo and explicit display recalculation through the document currency guard before persisting totals. Preserve external source-owned totals behavior. Regression coverage includes computed foreign-line refusal, replay refusal and unchanged external headers. Manual shipping tax, provider override, scoped precision and live integration findings remain pending; no money QA approval is claimed.

## Current-head correction and acceptance gates

Current875 follow-up sorts the five Sales locale dictionaries without changing keys/values. Service fixtures reject foreign currency without mutation; ETH precision uses a coherent ETH document and line. EUDR prefill explicitly creates an EUR order for its EUR line.

Manual shipping now uses the existing explicit tax-class metadata (`taxRateId`, `taxRate`) to account for the entered net/gross difference. No rate is inferred from amounts. Provider-backed manual charges use the existing `shipping-provider:<key>` calculator key and `manualOverride` so the native provider quote is not regenerated into the document total. Precision responses must match the order tenant and organization; denied, missing, or wrong-organization precision rejects before shipment creation. The current currency GET cannot select a different organization from ordinary auth context; positive cross-organization reads remain a contract blocker requiring the endpoint owner's supported scope mechanism.

> 2026-12-20 superseding technical reference: The home-organization-only currency GET limitation in the preceding paragraph records the earlier `0dee`/`8066` source state. The `7c06525b` technical correction now uses the existing request-authorized selected-organization helper. See [Sales currency read scope and shipping provider preflight](2026-12-20-sales-currency-scope-provider-preflight.md) for the current technical behavior, 20 observed unit passes with an incomplete execution gate, independently verified five-locale result/cleanup, and unrun actual API/financial/native/CI limits. This dated reference does not approve or change the separate header-currency/F2/BC text or apply any held records.

The header regression supplies unchanged document currency to trigger the actual interleaved recalculation read, and separately checks that a populated USD-to-EUR update rolls back comment, currency, totals and updatedAt. Supporting that populated currency transition while retaining USD amounts would require an explicit graph repricing policy absent from the current contract. Empty-document currency updates remain supported.

TC-SALES-13082-currency-shipping authors self-contained organization, actor, currency, method, tax and order fixtures. It requires invalid/manual missing/negative/overprecision input to create no shipment or adjustment, valid PLN80/98.40 to create exactly one of each with PLN18.40 additional tax and PLN221.40 grand gross, and unchanged native USD quote. Authoring does not prove execution: focused runtime, integration selectors/API persistence and independent corrected-head review remain pending serial ROOT admission. Ancestor172 tests are not current-head acceptance.
