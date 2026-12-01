# Execution plan: People and Companies list search with no match (#11369)

## Goal

Return an empty People or Companies search result without the per-row fallback when the token index proves that fallback cannot find anything.

## Scope

- `packages/core/src/modules/customers/api/utils.ts`: new `resolveListSearchEntityIds`; the existing helpers keep their behavior.
- `customers/api/people/route.ts` and `customers/api/companies/route.ts`: use the new helper.
- Unit tests for the helper and both routes, plus one integration spec.

The fallback is skipped only when all of these hold: the token lookup ran and found nothing; it also finds nothing across every organization the list covers; `OM_SEARCH_USE_ILIKE_FOR_NON_ENCRYPTED_FIELDS` is off; the listed organizations have search tokens; the request involves no custom field. In every other case the routes behave as before.

## Non-goals

- Searching descendant organizations (#9007, #9629).
- Tokenizer parity with `ILIKE` (#5383), encrypted-column sorting, the deals map (#11365).
- Deals list, aggregate and map, which keep the existing helper.
- Engine behavior for terms too short to tokenize.

## Implementation Plan

### Phase 1: Skip the redundant fallback

- 1.1 Add the helper, use it in both list routes, and cover every outcome with unit tests.

### Phase 2: Integration coverage

- 2.1 Add an API integration spec: no-match returns empty, matches are found, and a parent organization still finds a descendant record.

## Risks

- A wrong skip condition would silently drop search results. Old and new route behavior were compared against a real Postgres query engine before delivery.
- A parent organization with matches only in a descendant still runs the slow fallback, to keep results unchanged.
- #9629 also edits `utils.ts`; whichever merges second resolves the conflict.
- The issue is assigned to another maintainer (`haxiorz`). No open PR or claim signal beyond the assignee was found. This run does not change the issue's assignment or labels.
- Terms past the `search_text` token cap on records with missing or stale entity tokens could be matched only by the fallback through profile tokens (review finding, declined: covering it adds a lookup to every no-match search).
- Validation gate on `4f150f466b`, re-checked on `2b3242f605` (local runner): build, generate, i18n checks and `build:app` pass. Three failures are outside this change:
  - `typecheck`: `checkout` spec `TC-CHKT-048` (TS2339), unchanged here; #11302 and #11366 edit it.
  - `create-mercato-app` tests: context-budget cases OMH-007, OMH-057, OMH-064 and the Markdown budget test fail the same way on a clean `origin/main` (`6fc2b92db3`).
  - `enterprise` test `engine-distributed-cli`: returns `RECOVERY_BINARY_DISCOVERY_FAILED` on a machine without PostgreSQL client tools.

## Progress

PR: #11434

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Skip the redundant fallback

- [x] 1.1 Add the helper, use it in both list routes, and cover every outcome with unit tests — 95d0283367

### Phase 2: Integration coverage

- [x] 2.1 Add the list search integration spec — 6700bfa966
- [x] Post-review fix: keep the text filter for custom field requests, skip id mapping in the list-wide pass, report probe failures — 28215f10c6
- [x] Post-review fix: cover nested custom field rules and probe failure reporting — 2b3242f605
