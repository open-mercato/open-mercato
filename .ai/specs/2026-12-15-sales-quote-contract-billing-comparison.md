# Compare quote, signed terms, and billing basis

## TLDR

Operations staff can compare a converted quote with signed terms and the current billing basis from the Sales order. The comparison is read-only and uses exact saved prices.

## Overview and problem

A converted quote is deleted. The conversion audit records the quote lines and recurring terms at handoff. Staff currently have to reconcile that information with the signed paperwork and current billing basis manually.

## Proposed solution and architecture

Add a **Compare billing terms** action to the Sales order detail page. The operator transcribes signed terms and identifies each line by its quote line number. For an order-only line, use its order line number. A three-column results table lists differences in currency, line presence, item, quantity and unit, net unit price, discounts, and recurring schedule including cancellation. Open Mercato preserves quote-line identifiers on conversion, so the order side can distinguish a renumbered line from a replaced one. Values remain exact and recurring amounts are per period.

The order supplies the current lines and billing schedule. The quote source is the conversion audit snapshot in the same tenant and organization. Reads of current order terms share a read-only repeatable-read transaction. Both permissions and record access apply, and the report contains only projected terms. If record policy prevents access to the deleted quote or its lines, the comparison is unavailable. A conversion snapshot proves what was converted. The operator supplies the signed terms independently.

## Data models and API contract

There are no migrations or new entities. An authenticated `GET /api/sales/billing-comparison?orderId=…` provides scoped quote and order line references for the form. An authenticated `POST /api/sales/billing-comparison` accepts an order identifier and structured signed terms. It returns the differences or an explicit reason that the quote or comparison data is unavailable. The request makes no changes and the signed terms are not persisted. Existing documents, pricing and billing operations require no changes.

## Risks and impact

- A retained quote snapshot can be missing, stripped or inaccessible. Return an unavailable state instead of treating this as agreement.
- Different currencies and sub-cent prices can hide discrepancies if rounded. Compare exact decimal values and currencies without calculating new totals or converting currencies.
- Line numbers are operator-supplied. Reject duplicate numbers and report added or missing lines separately.
- Signed terms are sensitive. Fetch the report only on demand and return only the terms needed to explain differences.

## Integration coverage

Exercise the order detail action and submitted comparison with a synthetic converted quote and changed billing line. Check the live route response and that the order still contains its saved terms.

## Migration and backward compatibility

Existing document routes and conversion behavior are unaffected.

## Compliance

Use scoped document reads, record access, original auditing, shared money and decimal values, the existing sales schedule rules, and translated shared UI components.

## Changelog

- 2026-12-15: Add the order-level comparison and synthetic coverage.
