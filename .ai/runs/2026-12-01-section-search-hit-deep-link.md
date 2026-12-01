# Execution plan — section search hits link to the section

Source doc: .ai/specs/2026-10-21-document-structure-extraction.md

## Goal

A document-section search hit opens the cited section page
(`/backend/storage/attachments/:id/sections/:anchorKey`) instead of the attachments
library root. Coverage audit PR #9648, feature row 39 (Per-section search), open
remainder of gap B-8.

## Scope

- `packages/core/src/modules/attachments/search.ts` — `resolveUrl` builds the section
  link with the existing `buildDocumentSectionHref(attachmentId, anchorKey)` from
  `attachment_id` + `anchor_key` on the indexed record (snake or camel case); falls back
  to `DOCUMENT_SECTION_SEARCH_URL` when either is missing. The exported constant stays.
- `packages/core/src/modules/attachments/__tests__/search-config.test.ts` — regression
  tests for the section link, camelCase records, URL-encoding and the fallback.
- Spec `.ai/specs/2026-10-21-document-structure-extraction.md` — update the
  "no deep link" / "still link to the library root (B-8)" lines and add a changelog entry.

## Non-goals

- The CI-skipped section-search integration tests (other half of row 39).
- Agent context retrieval / CLI passing a principal (fail-closed by design).
- The owner-access gap B-15.
- Forcing a reindex: fulltext/vector entries indexed earlier keep the root URL until
  reindexed (harmless, current behaviour).

## Implementation Plan

### Phase 1: Section deep link for search hits

1. Resolve the hit URL to the section page in `search.ts`, with unit tests.
2. Update the spec lines and changelog.

## Risks

- Opening the link re-checks scope and attachment access through the scoped sections
  API; unknown/out-of-scope links show "Cited section not found". No new data path.
- Section rows are replaced and reindexed on re-extraction, so stored links follow them.

## Progress

PR: #11377

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Section deep link for search hits

- [x] 1.1 Resolve section search hits to the section page — 60b57370d2
- [x] 1.2 Update the document-structure spec — 30fbe79cd2
