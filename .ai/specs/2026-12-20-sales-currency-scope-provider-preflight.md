# Sales currency read scope and shipping provider preflight

Status: Technical source implemented; acceptance and release gates remain open.
Implementation reference: `7c06525ba7593f26cbe5f936d3abdbc7997ad7e6` (tree `21a995a7b90ce180a45dd96fb4d3dce01da89ace`).
Issues: #13082 and #11223. Original source PR: #13109.

## TLDR

Align currency precision reads with the existing authorized selected organization and validate the order's active shipping provider before creating a charged shipment. Preserve tenant/RBAC boundaries, native quote snapshots and existing Money/tax/provider contracts. This technical supplement does not decide the separate populated-header currency contract or grant a BC/security exception.

The technical repairs are coherent on exact-source inspection. Unit stdout/JSON record 20 observed passes, but their complete execution receipt is not accepted. The independent five-locale guard and its cleanup have verified receipts. Real API/financial acceptance, native checks and hosted CI remain unestablished.

## Overview

This supplements [Sales document currency integrity](2026-12-18-sales-document-currency-integrity.md). It records the authorized technical correction and its evidence status; it is not an implemented/deployed lifecycle claim, replacement compatibility record or approval of the inherited header restriction. It introduces no new module, endpoint, public organization selector, ACL feature or financial precision/FX/reporting policy.

## Problem Statement

The API dispatcher authorizes currency reads in the selected organization, but the prior custom currencies GET filtered by the authenticated home organization. An operator with home A and authorized selected B could therefore receive A's precision. Client scope verification safely refused that row, but could not complete a valid B operation.

The selected shipment method also need not match the provider in the order's persisted `shippingMethodSnapshot`. Tagging only the selected method's override could commit a shipment before the active order provider regenerated a foreign charge that the document currency guard refused.

## Proposed Solution

The implemented correction resolves currencies GET scope through the existing `organizationScopeService.resolveForRequest` host contract, which reuses the dispatcher-bound scope. It also reads the current scoped order before a checked shipping-charge mutation and refuses unsupported provider combinations before shipment creation. It retains existing automatic same-currency behavior, manual override metadata and later transport-error warnings. No native quote is rewritten and no rate, conversion or supersession policy is inferred.

## Architecture

Source references: [currencies GET](../../packages/core/src/modules/currencies/api/currencies/route.ts), [shipment dialog](../../packages/core/src/modules/sales/components/documents/ShipmentDialog.tsx), [Money precision loader](../../packages/core/src/modules/sales/components/documents/currencyDecimalPlaces.ts), [currency API acceptance](../../packages/core/src/modules/currencies/__integration__/TC-CUR-13082-selected-precision.spec.ts), and [financial acceptance](../../packages/core/src/modules/sales/__integration__/TC-SALES-13082-currency-shipping.spec.ts).

| Boundary | Existing mechanism and responsibility |
| --- | --- |
| Currency request authorization | API dispatcher metadata retains `requireAuth` and `currencies.view`; its feature scope is bound to the request. |
| Currency organization selection | The `organizationScopeService.resolveForRequest` host contract consumes the actual request and dispatcher-bound authorized scope; no raw query/body organization ID is trusted. The shared `getRouteFeatureContext` preserves the dispatcher-authorized nullable organization ID; without bound route context the route retains selected/home/first-allowed selection. Existing denied/stale-selection responses are unchanged. |
| Currency persistence read | Existing custom GET retains authenticated tenant, `deletedAt`, row shape and page-size limit; ordinary null scope cannot become tenant-wide. |
| Client precision and Money | Returned tenant/org must match the document. `moneyInputSchema` and `resolveMoney` resolve explicit amounts in that scope; negative/overprecision inputs are refused. |
| Shipping preflight | Client `ShipmentDialog` uses existing `apiCall` order list-by-ID, verifies ID/tenant/org/document currency and inspects the actual persisted native provider. |
| Mutations and totals | Existing `CrudForm`, CRUD helpers, optimistic version checks, commands and DI calculation service remain. Matching manual charges retain `shipping-provider:<key>` and `metadata.manualOverride`. |

The currencies GET preserves the existing `allowAllOrganizations` behavior to preserve legitimate superadmin selected/All-organization reads within the tenant. Ordinary home/selected scopes remain concrete and authorized. Scope errors retain their bodies/status/headers, including 403 denial and 422 stale-selection expiry. Unknown host-service errors remain errors instead of a successful fallback. Direct handler invocation without dispatcher authorization is not permission-boundary evidence.

Before a create operation with shipping charge checked, the order read must match the document context. A manual charge cannot target a different active provider, including a selected non-provider method. An automatic charge is also refused when the active provider quote is foreign; otherwise regeneration can deterministically fail after the shipment commits. An absent active provider and ordinary same-currency/unchecked paths retain their existing handling.

There is no transaction spanning the shipment and adjustment requests. Later concurrency, server validation or transport failures can still leave the shipment and the existing visible warning. The fresh order version is not substituted for the caller's optimistic version. No general no-partial-write, retry or idempotency guarantee is added.

## Data Models

No entity, schema, column, encryption map or stored monetary field is added by this technical correction. Existing native snapshots and adjustment fields retain their shapes.

Manual charge controls use explicit `MoneyInput` values (`amount` and `currencyCode`), resolve to domain `Money`/`Currency`, and serialize into the existing order-adjustment API. No new bare-number money value, decimal-string money field, `Exact` pair or `MoneyColumns` embed is introduced here. Existing percentage tax metadata is copied from a scoped selected tax class; neither a tax ratio nor FX rate is inferred from entered amounts.

## API Contracts

- `GET /api/currencies/currencies`: existing `currencies.view`, query/response fields and tenant filter remain. Authorized organization selection follows the existing request scope. Existing 403/422 failures and stale-selection headers are preserved. No public selector or ACL expansion is added.
- `GET /api/sales/orders?id=<id>&pageSize=1`: the existing scoped order response supplies the preflight ID/tenant/org/currency/native snapshot. A missing, inaccessible or changed document context is refused before mutation.
- `POST /api/sales/shipments` and `POST /api/sales/order-adjustments`: existing commands, payload shapes, permissions and optimistic checks remain. Unsupported deterministic combinations are refused before the first write. Later adjustment failure retains the warning behavior.
- Adjustment list responses keep the existing snake_case `currency_code`, `amount_net`, `amount_gross` and `calculator_key` fields. The integration source follows that contract; the API is not changed to fit the test.

## Coverage and Fixtures

The affected ShipmentDialog unit source covers matching/different/absent/no-active provider keys, missing/wrong-org/changed-currency order reads and foreign automatic-charge refusal. Existing same-currency, unchecked, Money precision and tax controls remain. Exact observed outcomes and their receipt limits are recorded below.

`TC-CUR-13082-selected-precision` authors real dispatcher/helper coverage using a non-superadmin home-A/selected-B helper principal and the same unique currency code configured with precision 2 in A and 4 in B. It includes missing/denied/unauthorized/stale selection, ignored raw organization selector, legitimate superadmin selected/All and tenant controls. It has not run; a mocked B row is not a substitute for this actual authorization acceptance.

`TC-SALES-13082-currency-shipping` authors a selected-B financial UI/API journey with real snake_case responses and the actual native USD order provider snapshot. Normal order creation accepts an explicitly supplied zero-cost document-currency manual waiver as its baseline; this existing adjustment contract avoids raw DB fixtures. The scenario expects one NEW charged adjustment and shipment beyond that baseline and asserts persisted override/tax metadata, unchanged actual order/config quote, and PLN 180 net / 221.40 gross / 41.40 tax for PLN 80 net / 98.40 gross shipping.

Blank, negative, overprecision, missing/denied precision and selected non-provider cases author no-write assertions. Versioned parent DELETE uses the existing atomic graph cascade, and subsequent entity/user/role/org cleanup is independently guarded. The baseline already suppresses provider regeneration, so the journey alone does not isolate first activation of an override; the persisted metadata assertions and separate command fixture remain important. Different registered providers have only submit-handler mock coverage, not an exercised second-provider journey.

Both integration scenarios, their selectors/persistence behavior and practical execution within the unchanged global 20-second test limit remain unrun. No timeout/retry/heap increase is part of this correction. Any necessary decomposition must retain all financial assertions under separately authorized source and harness scope.

## Actual Evidence and Remaining Gates

| Exact source | Recorded evidence | Limit |
| --- | --- | --- |
| `0dee688a` | Five-suite run: 106 PASS / 1 FAIL / 107 total; five locale guards passed. Positive tax fixture expected 87.40 but stored explicit zero line tax and received 18.40. | Historical ancestor only; later positive-case assertions were not reached. |
| `80667440` | One named positive case passed; 39 cases intentionally unselected. Tax 87.40, net 380, gross 467.40, line amount, persistence, provider-not-called and unchanged quote assertions were reached. | Historical ancestor only; no full 107-pass result. |
| `7c06525b` unit | Raw stdout/Jest JSON record 20 observed passes, zero failed/pending/todo, including all eight new scenario instances. Both identically named selected-null rows count separately. | Complete unit execution/cleanup gate NOT accepted: actual child exit, owned PID-start/PGID, link inode and duration were not durable. Wrapper exit 1 is the foreign-process fence/evidence failure, not a known unit-child exit. No reconstruction or retroactive isolation claim is supplied. |
| `7c06525b` locale | Independent remaining guard: child exit 0, wrapper exit 0, 0.095 seconds; all five dictionaries preserve old keys/values with exactly one translated `providerMismatch`, sorted and without duplicates. ROOT independently verified durable identities/exit/output and process/group/link/env/ignored cleanup and accepted the slot return. | This complete locale receipt does not repair the missing unit history. |

The old once-only budgets and incomplete receipt remain consumed and preserved. Any separately proposed receipt-complete unit program would be a new source/input-bound call requiring explicit admission, not a reset, automatic retry or reconstruction of the earlier run.

Actual selected-organization API authorization, persisted Money/tax/provider behavior, rollback/version handling and financial UI/API acceptance remain unrun. Native scoped types/lint/build and current-head hosted CI/formal review/QA are unestablished. Local Node 24.22.2 and the JS compiler API 6.0.3 transformer do not establish hosted Node 24.19/native TS7 or complete dependency closure. Static source coherence does not close these gates.

## Migration & Backward Compatibility

This technical subset retains existing route URLs/methods, request/response field shapes, permission IDs, tenant boundaries, Money/FX/tax contracts and native snapshots. It aligns currency reads with the existing authorized selected organization and refuses unsupported provider combinations before mutation. No automatic data repair, historical totals rewrite, new selector or migration is included.

The inherited populated-header currency restriction is a separate pending product/BC decision on the existing `currency-header-contract` card. This supplement does not approve it, provide a bridge or security exception, select a release/version, apply the held F2 records or invent graph repricing. The original spec's F2 discussion remains unchanged. Product approval alone would not satisfy `BACKWARD_COMPATIBILITY.md`; the applicable protocol and actual rollback/version acceptance remain prerequisites to readiness.

## Risks & Impact Review

| Failure scenario | Severity / area | Mitigation in source | Residual risk / required evidence |
| --- | --- | --- | --- |
| Home precision is used for selected B | High / scope and money validation | Existing authorized request helper plus client tenant/org binding; ordinary null scope refuses. | Real dispatched A/B authorization tests are unrun; mock success is insufficient. |
| Selected shipment provider differs from active order provider | High / deterministic partial shipment | Fresh scoped order read and before-write refusal; matching existing override key. | Actual persistence journey is unrun; no general cross-request transaction is claimed. |
| Provider/version changes or transport fails after preflight | High / concurrency and user-visible partial result | Existing caller optimistic version and later warning behavior remain. | A shipment can still remain without a requested charge after later failure; no retry/idempotency promise. |
| Financial fixture masks override activation | Medium / regression coverage | Check actual snapshot and persisted key/metadata; retain separate command fixture. | Zero-cost baseline already suppresses generation; second-provider live coverage is absent. |
| Unit success is overstated after the foreign-process fence | High / validation provenance | Preserve raw 20-pass observations separately from the rejected complete execution gate. | Missing historical exit/identity/duration cannot be recreated; new evidence needs its own admission. |
| Authored scenarios exceed existing time budget or cleanup fails | Medium / test reliability | Independent cleanup actions; unchanged global timeout; no financial assertion removal. | Feasibility is unrun; decompose under authorized scope if required rather than increasing limits. |
| Header restriction is mistaken for approved compatibility policy | High / downstream contracts | Separate pending F2/card/BC disposition and preserve held records. | No bridge, waiver, migration capability or release approval exists. |

## Delivery Phases

1. Technical source correction: implemented in the referenced ten-file descendant and coherent on exact-source review; this is not live acceptance.
2. Documentation correction: record exact observed/accepted evidence and supersede the historical scope limitation without modifying F2 or product code.
3. Acceptance: separately qualify and admit only necessary checks, real API/financial journeys and native/hosted gates. Preserve all old results and budgets.
4. Release readiness: resolve F2 through the existing product/BC route and complete independent current-head review/QA. No publication or backport delivery is inferred.

## Final Compliance Report — 2026-12-20

This is a documentation accuracy assessment, not an implementation, execution, security or release sign-off.

| Guidance | Disposition |
| --- | --- |
| Root Task Router; Core/Sales/Currencies/Shared Money/UI guidance | Existing mechanisms and exact scope are documented; no new architecture, entity or UI primitive is proposed. |
| `.ai/specs/AGENTS.md` | Dated OSS supplement stays in root/in-progress, with explicit API/data/risk/evidence/changelog sections; it is not moved to implemented. |
| Spec-writing guide | Structure and risk review applied to the already fixed technical scope. No new market/architecture decision or duplicate reviewer is introduced. |
| Data, tenancy, money and permissions | Existing tenant/org/RBAC, Money input/resolution and mutation boundaries are stated; no new columns or sensitive fields. Actual live acceptance remains open. |
| `BACKWARD_COMPATIBILITY.md` | F2 remains an explicit unresolved gate; no deprecation bridge, exception or named approval is asserted. |
| Validation and provenance | Exact ancestor/current-code results and missing unit receipt are preserved; real/native/hosted gates are not waived. |

## Changelog

- 2026-12-20: Add the technical supplement for the source implemented at `7c06525b`; record 20 observed unit passes with the incomplete execution gate, independently verified five-locale result/cleanup, risks and unrun acceptance limits. Supersede the prior home-organization-only currency-read statement by a dated reference in the original spec. Documentation only; no product/test/locale change or F2/BC approval.
