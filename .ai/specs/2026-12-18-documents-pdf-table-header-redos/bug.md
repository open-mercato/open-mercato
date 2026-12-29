# Exporting a document with a long mixed header row to PDF stalls the server

## Reproduction

An editor stores a document whose table has a first row of many `<th>` cells followed by a `<td>` cell, then exports it to PDF. `sanitizePdfExportContent` runs `LEADING_TABLE_HEADER_ROW_PATTERN` over the sanitized HTML synchronously, before Chromium is launched, so the 20 s render deadline and the render semaphore do not bound it. Backtracking grows exponentially with the number of header cells (measured: 18 cells 4 ms, 20 cells 15 ms, 22 cells 58 ms, 26 cells ~1.2 s), so a few dozen cells block the Node event loop for minutes.

Test: `packages/documents/src/modules/documents/__tests__/exportRequestPolicy.test.ts`, `AC-1` and `AC-2`.

Recorded command: `cd packages/documents && npx jest --config jest.config.cjs src/modules/documents/__tests__/exportRequestPolicy.test.ts -t "AC-"`

- AC-1 fails: 26 header cells take ~1167 ms (bound 250 ms); it should be near-instant.
- AC-2 fails: for `<tr><th>H</th><td>D</td></tr><tr><th>X</th></tr>` the pattern stretches the first header cell across the `<td>` and the row boundary into the second row's `</th>`, producing a bogus `<thead>` holding both rows and an empty `<tbody>`.

## Root cause

`packages/documents/src/modules/documents/api/[id]/export/route.ts:76`: inside the repeated group `(?:(?:\s*)<th\b[^>]*>[\s\S]*?<\/th>)+` the cell body `[\s\S]*?` may also consume `</th>`, `<td>` and `</tr>`. When the row does not end in `</tr>` right after the header cells, the engine retries every way of splitting the cells among group iterations (2^n), and when it finds a later `</th></tr>` it accepts a "header cell" that spans other cells and rows. The cell body must never cross a `</th>`.

## Blast radius

Searched with:

- `grep -rn "LEADING_TABLE_HEADER_ROW_PATTERN"` and `grep -rnE "/[^/]*<th\\b[^/]*/"` across `packages/` and `apps/mercato/src`: only this pattern. Affected, fixed here.
- `grep -rnE '(\[\\s\\S\]\*\?|\.\*\?|\[\^<\]\*).*\)[+*]'` (a quantified group whose body has a lazy any-character run) across `packages/` and `apps/mercato/src`, excluding tests, dist and generated files: this pattern, plus `HTML_TOKEN` in `packages/core/src/modules/attachments/lib/documentStructure/engines/docx.ts:25`. Not affected: its repeated group `(?:[^>"']|"[^"]*"|'[^']*')*` has disjoint alternatives, so each input has one split.
- Other patterns in the same route (`ENTITY_REF_SPAN_PATTERN`, `HIGHLIGHT_*`, `IMAGE_*`): no repeated group with an ambiguous body. `ENTITY_REF_SPAN_PATTERN`'s lazy body can only degrade on unclosed `<span>` tags, and stored `contentHtml` is always re-serialized from the Yjs document (`collabMaterializer.ts`), which closes every tag. Not affected.

##### AC-1: Header-row promotion runs in linear time on a mixed header row

- WHEN a stored document has a table whose first row holds many `<th>` cells followed by a `<td>` cell, and it is exported to PDF
- THEN `sanitizePdfExportContent` returns promptly (26 cells well under 250 ms) and leaves the row in `<tbody>` without a `<thead>`

##### AC-2: A header cell never spans other cells or rows

- WHEN the first row holds a `<th>` and a `<td>`, and a later row holds only `<th>` cells
- THEN no `<thead>` is produced, and a leading all-`<th>` row is still promoted to `<thead>` as before

## Follow-ups

- None
