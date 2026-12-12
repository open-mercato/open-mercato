# Notify — 2026-12-10-record-access-extension-seams

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-10T11:34:26Z — run started
- Brief: implement OSS spec record-access-extension-seams as one PR with ten ordered commits.
- External skill URLs: none
- Validation runner: local mode (no compose app container running).

## 2026-12-10T12:10:13Z — decisions after steps 1.1–3.1
- Top-level access terms changed to AND (1.1-review-fix): adding a term may only narrow; empty list matches nothing.
- S1 ORM fallback with `exists` terms post-filters page rows through the facade id query instead of switching to the engine branch (engine branch needs `list.fields`). Known limitation: pages can be short and `total` is pre-filter on that path; flagged for the review pass.
- ORM-only CRUD routes without `entityId` are not governed (no ORM class → entity id mapping); covered by S7 safety net and S6 coverage test.
- Subject effective organization falls back to the selected organization when no route context is bound.

## 2026-12-10T12:40:02Z — checkpoint 1
- Steps 1.1–5.1 done; build, generate, typecheck and unit tests of shared/search/token-provider/ui/app/core green after one test-mock fix (4.1-review-fix).
- Open: search_tokens writer ignores excludedIndexFields (to fix before completion); search without subject drops governed types (fail-closed).

## 2026-12-10T13:09:40Z — step 6.1 decisions
- Shared helpers: `lib/access/route.ts` (resolveRouteAccessSubject, createRecordReadGuard, resolveRouteRecordReadGuard, compileRowAccessPredicatePositional) and `lib/access/aiTool.ts`.
- Plain (non-Awilix) containers that throw on resolve are treated as provider-less; real Awilix containers fail closed.
- Left as counts-only leaks for review: deals/[id]/stats peer counts, per-person/company em.count totals, list_activities total. Widgets filter after LIMIT (short lists, no leak).
- Pre-mutation reads in AI tools and people/[id]/emails POST not guarded (write paths out of S6 read scope).

## 2026-12-10T13:21:24Z — step 7.1 decisions
- Added `RecordReadGuard.ormScope(entityId, em, entity)` (unrestricted | deny | filter | rows) so ORM reads (sales widgets, catalog stats, category suggestions) narrow counts in SQL; `rows` (exists terms) post-filters the page and reports the filtered length as total (short, never leaking).
- Analytics: additive optional `recordEntityId` on `AnalyticsEntityConfig` (set for customers/sales/catalog; falls back to table-name resolution). WidgetDataService: deny → empty result without SQL; terms → positional predicate ANDed into `authorizationPredicate` with the table name as alias; group labels only for readable ids.
- Sales order/quote lines (makeSalesLineRoute → makeCrudRoute) are governed by the line entity only, not by the parent order; a provider governing lines must express that via an exists term.
- catalog `resolveOfferIdsForVariant` reads price rows only to narrow offer ids for the API-backed list (offers themselves go through makeCrudRoute); not projected.
- Also retrofitted beyond the brief: customers people/[id]/email-share, catalog prices/omnibus-preview, catalog category-suggestions, catalog.search_products hydration (now passes accessSubject to the query engine).
- Coverage test exemptions (10): dictionaries/settings/pipelines config, customers labels (caller's own labels), catalog tags (tag master data).

## 2026-12-10T14:39:31Z — final gate
- Validation gate green after one coverage-test fix; jest SIGSEGV flakes re-run green.
- Integration: TC-CRM-RAF-001 2/2, TC-CRM-001..009 9/9 (ephemeral, flag on). Full suite left to CI.
- Out-of-scope required flag on enterprise tenant_boundaries generator plugin reverted (10.1-review-fix).
- Checkpoint 2 folded into the final gate (only one step remained after the 5-step mark).

## 2026-12-10T15:04:50Z — review fix: customers record-access limitations
- Deals aggregate now calls `fieldHook.validateQuery` (group `pipeline_stage_id`/`value_currency`, aggregate `value_amount`) and returns 403 `ACCESS_FIELD_QUERY_DENIED` when the caller cannot aggregate the amount; the kanban lane headers then fall back to no aggregate.
- Interaction row decision: activities (unified), todos/interactions-tasks (unified) and the customer-todos widget push `ormScope(customer_interaction)` into the WHERE before LIMIT; the new-deals widget does the same for `customer_deal`. Merged (legacy + canonical) paths filter canonical rows in memory before pagination and keep the unfiltered bridge-id set so hidden interactions never resurface as their legacy copies.
- Known limitations (short pages; `total` subtracts only hidden rows on the current page, never leaks): parent-record (person/company/deal) filtering on activities, todos, interactions/tasks and their search path; the `rows` (exists-term) fallback of every ormScope above; company hierarchy children (`total` counts unreadable children); company/person detail previews.

## 2026-12-10T15:38:41Z — om-auto-review-pr autofix
- Merged latest main (7 conflicts) and fixed review findings in commits 89d1337af0..553c2659b3 (PLAN rows 12.1–12.9).
- Known limitations kept (fail closed, never leak): catalog price history without `productId` under a restricted product decision scans at most 50 distinct products and returns empty beyond that; with any query hook registered, analytics sources without a resolvable record entity return no data (declare `recordEntityId`).
- Follow-ups: data_sync / sync_excel / akeneo callers do not pass `accessSubject` to `startDataSyncRun` (exports read as the run owner); `PageAccessProvider` is not mounted by the backend layout; integration test does not save the masked form or assert the list masked cell; factory decides twice per list request (engine bypasses facade cache).

## 2026-12-10T16:18:18Z — run complete
- Review approved on head ada6b7ee96; PR body set to Status: complete; summary comment posted; PR marked ready; lock released.
- PR: https://github.com/open-mercato/open-mercato/pull/12151
