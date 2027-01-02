# Catalog price batch writes

## TLDR

Add `POST /api/catalog/prices/batch` for up to 50 price creates, updates, and deletes in one request. Each row uses the existing Catalog price command and reports its own outcome. The Catalog product and variant forms use the endpoint where they save multiple prices.

## Overview

[Issue #8069](https://github.com/open-mercato/open-mercato/issues/8069) covers price writes in the Catalog module.

## Problem Statement

Catalog forms and integrations currently issue one request per price. Existing prices have independent versions, history, and undo entries. A batch must preserve those properties when several price writes share one HTTP request.

## Proposed Solution

Validate the batch envelope before processing. Execute the upserts in order, followed by the deletes. Scope and authorize each row, use the row's version for updates and deletes, and report successful writes and recoverable failures to the caller.

## Architecture

The route uses the request's authenticated actor and the same pricing permission and organization selection as the single-price endpoints. For each row, use the standard mutation guard registry and the legacy guard bridge. Revalidate transformed data and keep the requested target, expected version, and trusted scope fixed.

Each write runs through the corresponding `catalog.prices` command, with the version checked against the scoped, write-locked record inside the row's transaction. Keep the existing audit, undo, price history, event, search, and cache hooks. Later rows can proceed after a row fails. Mutation guard success callbacks run after a successful write and callback errors are handled independently of its result.

`CommandBus.executeInTransaction` owns each row transaction. It performs the existing legacy recovery admission check before acquiring the write connection, then pins the tenant write key around the complete transaction and its completion callbacks. It delegates to the existing ambient command lifecycle, including isolated data-engine effects and transactional audit snapshots. Handlers must honor `transactionalEm` and `beforeTransactionalWrite`. Existing transactions and replay inputs are rejected by this entry point. The existing `execute` method and the safe recovery protocol retain their behavior. A PostgreSQL fixture with the stock recovery ledger and a single-connection pool verifies that admission cannot wait on the row's own connection.

## Data Models

The batch writes existing Catalog price and price history records. It uses the existing price inputs, amount and exact-amount fields, and custom fields. The existing privacy and data-exit declarations cover these records.

## API Contracts

`POST /api/catalog/prices/batch` requires `catalog.pricing.manage` and a trusted organization scope. The JSON body accepts `upserts` and `deletes`. Either array may be omitted. The combined count is 1–50.

- An upsert without an `id` takes the existing create fields. An upsert with an `id` takes the existing update fields and requires `expectedUpdatedAt`.
- Deletes take `id` and `expectedUpdatedAt`. Each existing price may occur once across both arrays.
- Individual upserts accept the custom field payload forms used by single-price writes. Omitting custom fields retains their values on update. An explicit empty map clears them.
- An invalid envelope, including duplicate IDs, returns 400 before any write. Individual validation, access, or version failures appear in the associated row result.
- Once the envelope is accepted, the route returns 200 with a `results` array ordered by upsert, then delete. Each result includes `index` within its input array, `action`, and `ok`. Successful results include `id`, `updatedAt`, and operation metadata when the single-price command produces it. A delete may return a null version if it leaves no persisted version.
- Failed results carry an HTTP-style `status` and a public `error` value. Stale rows carry the structured optimistic-lock conflict, including the expected and current versions. The current version is disclosed only for a price in the authorized scope.

The OpenAPI entry documents the request, ordering, response, and partial success. An example combining creation and deletion is:

```json
{
  "upserts": [{
    "variantId": "a238608a-9cce-4f16-93b0-a7b1b50fc665",
    "priceKindId": "b38fcad8-fed9-4bf3-a11e-a9901ebcdec3",
    "currencyCode": "USD",
    "unitPriceNet": 42
  }],
  "deletes": [{
    "id": "aa328878-59e1-4065-8e95-7bf4de5ad008",
    "expectedUpdatedAt": "2026-12-23T09:30:00.000Z"
  }]
}
```

## UI and Frontend Architecture

Use the shared mutation client inside the existing Catalog client components for product creation, variant creation, and variant editing. The same forms, route entries, and providers hydrate as before. Each batch carries its child version in the body and preserves the form's non-version request headers. Split larger form submissions into requests within the endpoint limit and use canonical flash/conflict feedback.

Handle successful rows independently of failures so retrying the pending work does not replay successful creates. Reuse the existing single-price form and audit UI for individual price operations and undo. This change introduces no client entry points or runtime packages.

## Risks & Impact Review

| Risk | Severity | Mitigation |
| --- | --- | --- |
| A concurrent save overwrites price changes | High | Lock and compare each existing price version inside its write transaction. Test competing writes. |
| An out-of-scope ID discloses a record or version | High | Load each price under trusted tenant and organization scope before comparing versions. Test with a restricted actor. |
| A retry replays a successful price creation | High | Report outcomes deterministically and retain acknowledgements in the form. A caller must reconcile outstanding rows after a transport failure before replaying a create. |
| A write loses price history or side effects | High | Run the existing price commands and check persisted history and undo through the existing APIs. |
| A new request path increases work per row | Medium | Reuse the request context and cap execution at 50 price commands. Keep transaction isolation per row. |

## Migration & Backward Compatibility

The batch route is additive. Existing single-price routes, payloads, price command IDs, events, and storage schema retain their public contracts. Clients can adopt the new route independently. There are no database migrations or release upgrade steps.

The shared command bus gains the additive `executeInTransaction(commandId, options)` method for transaction-aware legacy handlers. It does not expose a way to skip recovery admission, enable safe recovery, or replay an existing command. Callers must reconcile an unknown transport outcome before retrying creates.

## Phasing and Integration Coverage

1. Add the documented batch route and verify bounded requests, permission and scope enforcement, malformed and stale rows, guard transformations, and independent write outcomes.
2. Connect product and variant price saves to the route. Use Playwright to cover product creation, variant creation, and variant editing. Cover the partial-success retry path in focused client tests.
3. Exercise mixed creates, updates, and deletes through the API. Assert result order, version conflicts, unchanged failed rows, custom field set/retain/clear, price history, undo, and organization isolation. TC-CAT-8069 exercises these API behaviors and concurrent writes. The PostgreSQL price-provider suite injects a history write error to verify rollback and continuation. Generate the route registry, run the focused validation, then review the diff.

## Final Compliance Report

The design uses an auto-discovered Catalog route, the existing pricing ACL and price commands, standard mutation guards and optimistic-lock conflicts, and the shared UI data client. It adds integration coverage for the new route and the changed editor flow.

## Verification and Review

Validation ran locally on Windows with isolated Docker PostgreSQL instances. The managed integration runner built and initialized a temporary application and database.

- The Catalog module Jest run passed 2,741 tests across 221 suites before the final review corrections. After those corrections, focused backend regression runs passed 79 tests and UI regression runs passed 218 tests.
- Five PostgreSQL tests passed, including concurrent version checks and rollback when price history insertion fails.
- The final managed Playwright run passed all 21 tests in TC-CAT-8069, TC-CAT-PRICES-002, and TC-CAT-OMNI-007, including the English and Polish browser paths.
- The changed source and integration files passed TypeScript checking. Workspace package builds, route generation, OpenAPI generation, and the managed production application build completed.
- Translation synchronization, key usage, and the value baseline passed. The repository template check reported existing drift in two example integration tests and official-modules.generated.ts.
- Diff review identified and corrected single-write versus batch concurrency, verified home-organization fallback, association restoration during undo, the price index refresh after custom-field undo, hydrated price-input clearing, and timestamp normalization.
- After rebasing onto the current upstream main, 2,830 Catalog tests passed. One unrelated upstream performance-seeding test fails on Windows because it expects POSIX paths. All five PostgreSQL tests passed again with the stock recovery ledger and a one-connection pool. The shared command regression suite passed 376 tests across 27 suites, including write-key pinning before transaction acquisition.

## Changelog

- 2026-12-23 — Specify and implement the batch price API and editor integration for issue #8069. Add route, editor, PostgreSQL, and Playwright coverage.

- 2026-12-24 — Complete code review corrections and validate all 21 managed integration scenarios.
- 2026-12-25 — Integrate the current main and move recovery admission before row transaction acquisition. Cover atomic audit and effect handling and the stock ledger with a one-connection pool.
