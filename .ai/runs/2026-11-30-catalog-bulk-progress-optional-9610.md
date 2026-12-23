# Execution plan: catalog bulk operations without the progress module (#9610)

Source doc: GitHub issue #9610 (split from #9190, refs #10144)

## Goal

Catalog bulk create (products, categories), bulk delete and bulk AI categorization must not fail with a 500 / crash-loop when the optional `progress` module is disabled.

## Scope

- Routes `api/products/bulk-create`, `api/categories/bulk-create`, `api/bulk-delete`, `api/ai-categorization/bulk`: soft-resolve `progressService` via the catalog-local `tryResolve`; when absent return **503** with the existing `{ ok: false, progressJobId: null, message }` shape and a translated message (behavior specified by the issue).
- Libraries `lib/bulkCreateProducts.ts`, `lib/bulkCreateCategories.ts`, `lib/bulkDelete.ts`, `lib/aiCategorization/bulkCategorize.ts`: keep signatures; fail with a descriptive `[internal]` error instead of an `AwilixResolutionError`.
- Workers (product/category bulk create, product bulk delete, product AI categorize bulk path): acknowledge a job with one warning when progress is absent instead of crashing inside `catch` and retrying a job that can never succeed.
- New shared catalog helper `lib/bulkProgress.ts`; new i18n key `catalog.bulk.errors.progressUnavailable` in all catalog locales.

### Degradation decision

Running "without progress" is not sound for these operations: bulk create's retry idempotency (checkpoint/resume), cancellation and the per-row failure summary live only in the progress job, and the UI reads results through `progressJobId`. So the routes refuse up front with a 503 (as #9610 specifies) rather than silently running an untracked, non-resumable job.

## Non-goals

- No change when `progress` is enabled.
- No restructuring of `lib/bulkDelete.ts` / the bulk-delete worker beyond the resolve guard (open PR #11234 rewrites them).
- The AI-categorize on-create path (does not use progress).

## Implementation Plan

### Phase 1: Soft-resolve progress in catalog bulk operations

- 1.1 Add `lib/bulkProgress.ts` helper + i18n key
- 1.2 Guard routes (503), libraries (internal error) and workers (ack with warning)
- 1.3 Unit tests for enabled/disabled progress (helper, routes, workers)

## Risks

- Merge overlap with #11234 in `lib/bulkDelete.ts` and the bulk-delete worker; edits kept to a few lines.

## Progress

PR: #11301

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Soft-resolve progress in catalog bulk operations

- [x] 1.1 Add `lib/bulkProgress.ts` helper + i18n key — bf43b3cfe3
- [x] 1.2 Guard routes (503), libraries (internal error) and workers (ack with warning) — abd759d116
- [x] 1.3 Unit tests for enabled/disabled progress (helper, routes, workers) — ecc1013602
