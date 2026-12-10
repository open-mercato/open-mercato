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
