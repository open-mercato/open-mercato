# OCR of a PDF reads the whole text layer with no character budget

## Reproduction
`packages/core/src/modules/attachments/lib/__tests__/pdfProcessing.test.ts` (AC-1 and AC-2 cases), recorded with
`node .ai/sdd/sdd.mjs repro --command "cd packages/core && npx jest src/modules/attachments/lib/__tests__/pdfProcessing.test.ts"`.

With `OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS=20`, `preparePdfPagesForOcr` materializes every text item of every page through `page.getTextContent()`, joins them all, and returns the full text of every selected page. Expected: the text layer is streamed, reading stops once the budget is spent, and later pages are not opened. With `alwaysRender: true` the text layer is read even though its text is discarded.

A user with `attachments.manage` can upload a small PDF whose compressed content stream expands into a huge number of text items. When an OCR provider is configured, the OCR worker (or the in-process fallback) holds all of them for up to 50 pages, and `processAttachmentOcr` writes the joined result to `attachment.content` without any length check.

## Root cause
`packages/core/src/modules/attachments/lib/pdfProcessing.ts`, `preparePdfPagesForOcr` (line 156) and `extractPdfTextContent` (line 78): the page text is read with `page.getTextContent()`, which builds every item in memory, and joined with no character limit. The plain-text path `extractPdfText` in `textExtraction.ts` already streams with `streamTextContent()` and stops at `OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS` (default 500,000); the OCR path was never given the same budget.

## Blast radius
Searched `grep -rln "preparePdfPagesForOcr\|getTextContent\|streamTextContent" packages apps` (excluding build output).

- `lib/ocrHost.ts` `processPdf` (managed OCR provider): affected through `preparePdfPagesForOcr`; repaired by this fix.
- `lib/ocrService.ts` (legacy OCR service): affected through `preparePdfPagesForOcr`; repaired by this fix.
- `lib/documentStructure/engines/ocr.ts`: calls `preparePdfPagesForOcr` with `alwaysRender: true`; the text layer was read and discarded. Repaired by this fix (AC-2).
- `lib/textExtraction.ts` `extractPdfText`: not affected by the unbounded read, it already streams under a budget. While checking the fix against the real `pdfjs-dist`, its `reader.cancel()` at the budget was found to crash the Node process (`Controller is already closed`), a different cause. Follow-up. This fix therefore reads the stream to the end and discards chunks past the budget instead of cancelling it.
- `lib/documentStructure/engines/pdfLayout.ts` `readPdfJsPage` (line 463): same unbounded `getTextContent()` per page, up to `OM_ATTACHMENT_STRUCTURE_MAX_PAGES` (1000) pages, but it needs positioned runs for layout analysis, so the fix differs. Follow-up.
- `packages/documents/.../TC-DOCUMENTS-017.spec.ts`: test only, not affected.

##### AC-1: The OCR path stops reading a PDF's text layer at the character budget
- WHEN `preparePdfPagesForOcr` prepares pages whose text layer exceeds `OM_ATTACHMENT_TEXT_EXTRACTION_MAX_CHARS`
- THEN it streams the text layer, keeps no text past the budget shared across pages, truncates that page's text to the budget, and does not open later pages

##### AC-2: Rendering every page does not read the text layer
- WHEN `preparePdfPagesForOcr` runs with `alwaysRender: true`
- THEN it does not read the page text layer and renders every selected page

## Follow-ups
- `documentStructure/engines/pdfLayout.ts` `readPdfJsPage` materializes each page's full text layer with no item or character budget: https://github.com/open-mercato/open-mercato/issues/13217
- `textExtraction.ts` `extractPdfText` cancels the pdfjs text stream at the budget, which crashes the Node process: https://github.com/open-mercato/open-mercato/issues/13218
