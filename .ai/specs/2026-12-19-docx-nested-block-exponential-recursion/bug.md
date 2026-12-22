# DOCX export of a document with nested lists or tables burns the render worker until it times out

## Reproduction

Two real-worker tests in `packages/documents/src/modules/documents/__tests__/docxRenderer.test.ts` render 40 levels of `<ul><li>` and 40 levels of `<table><tr><td>` with a 5 s render deadline.

Recorded with:

```
cd packages/documents && npx jest src/modules/documents/__tests__/docxRenderer.test.ts -t AC-
```

On origin/main both fail with `DocxRenderTimeoutError`: the worker never finishes a few hundred bytes of HTML. In production the deadline is 20 s and the pool has 2 active slots and 4 queued, so a handful of small `POST /api/documents/{id}/export?format=docx` requests by any user with `documents.view` keeps the process-wide DOCX renderer busy and every other DOCX export gets 503 `documents.export.overloaded`. Expected: the conversion is linear in the size of the HTML and the tests finish in milliseconds.

## Root cause

`packages/documents/src/modules/documents/lib/docxRenderer.ts`, inside the worker source string, `blockNodes()`:

- list items: `content: blockNodes(item.children).length ? blockNodes(item.children) : [...]`
- table cells: `content: blockNodes(cell.children).length ? blockNodes(cell.children) : [...]`

Each `<li>` and each `<td>/<th>` converts its whole subtree twice: once to test for emptiness, once to use the result. Every nesting level doubles the work, so D nested levels cost O(2^D). The byte limit (2 MiB) does not bound depth, and nothing else in the worker caps it.

## Blast radius

Searched: `grep -rnE '([A-Za-z]+)\(([^()]*)\)\.length \? \1\(\2\)'` over `packages/` and `apps/mercato/src` (`.ts/.tsx/.js/.mjs`), plus definitions and callers of `blockNodes`, `inlineNodes`, `parseHtml`, `htmlToDocumentJson`.

- `docxRenderer.ts` list item branch: affected (AC-1).
- `docxRenderer.ts` table cell branch: affected (AC-2).
- `docxRenderer.ts` generic fallback branch (`inlineNodes(child.children, [])` called twice when there is no block content): same shape, but `inlineNodes` does not call `blockNodes`, so the cost is a constant factor, not exponential. Fixed in the same edit because it is the same one-line pattern; not a separate criterion.
- `docxRenderer.ts` `renderList` / `renderTable` / `renderBlock`: each node rendered once; not affected.
- `pdfHtml.ts` (PDF export): string building with no recursive tree walk; not affected.
- No other copy of the converter in the repo (the grep found only the two lines above).

##### AC-1: Nested lists convert in linear time
- WHEN a DOCX export renders HTML with 40 levels of nested `<ul><li>`
- THEN the worker returns a valid archive containing the innermost text well within the render deadline

##### AC-2: Nested tables convert in linear time
- WHEN a DOCX export renders HTML with 40 levels of nested `<table><tr><td>`
- THEN the worker returns a valid archive containing the innermost text well within the render deadline

## Follow-ups
- None
