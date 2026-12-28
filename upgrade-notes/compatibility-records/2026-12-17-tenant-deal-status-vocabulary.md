## Tenant deal-status vocabulary compatibility (2026-12-17)

Source: #9815, composed head `8e8e04a4ebcafe46ed803451b738ceb1052f443b`; replacement #12997.
Spec: `.ai/specs/2026-10-18-deal-status-vocabulary.md`.

Existing status helper exports, call signatures, default constants, routes, event IDs and closure outcome enums remain available. Optional explicit vocabulary arguments are additive; omitted values preserve shipped defaults. Historical won/lost/closed aliases remain readable under tenant overrides. Stored deal statuses and recorded closure outcomes are not rewritten.

GET/PUT `/api/customers/settings/deal-status-vocabulary` are additive. Configuration is tenant-scoped, with tenant/environment/default precedence and retained reset versions. Writes and undo require full tenant authorization, mutation guards, optimistic locking and fresh impact confirmation when stored deals would be reclassified. Confirmation fingerprints grant no permission.

See the [complete upgrade contract and operator actions](../unreleased/2026-12-10-tenant-deal-status-vocabulary.md), including historical won reporting consistency and filter transport guarantees. Current record-access policies and per-entity approved dashboard organization scopes remain enforced before normalization and aggregation.
