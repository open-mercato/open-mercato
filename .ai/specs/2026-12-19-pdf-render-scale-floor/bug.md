# A tiny PDF with a huge page size makes OCR allocate a multi-gigabyte canvas

Striga finding `89afe60a-8424-4e2d-a07b-97203656a275` (MEDIUM, CWE-770/CWE-400).

## Reproduction

Test: `packages/core/src/modules/attachments/lib/__tests__/pdfRenderScale.test.ts`, recorded with

```
cd packages/core && npx jest src/modules/attachments/lib/__tests__/pdfRenderScale.test.ts
```

A page whose MediaBox is 100000 x 100000 pt reaches `canvasFactory.create(100000, 100000)` (10^10 pixels, about 40 GB of RGBA) instead of a canvas within `MAX_RENDER_PIXELS` (8,000,000). A 10^9 x 1 pt strip reaches `create(1000000000, 1)`. Any user with `attachments.manage` can upload such a PDF of a few hundred bytes; OCR is enqueued on upload, and the worker (or the main process on the in-process queue fallback) runs out of memory.

## Root cause

`packages/core/src/modules/attachments/lib/pdfProcessing.ts`, `resolvePdfRenderScale`: it reduces the scale when the page exceeds `MAX_RENDER_PIXELS`, then returns `Math.max(1, scale)`. For any page larger than about 2000 x 2000 pt (side > ~1414 pt for a square page at the pixel budget) the floor of 1 throws the reduction away, so the canvas is the page's raw declared size, which the PDF author controls without limit. There is also no bound on a single side, so an extreme aspect ratio still yields a canvas side of millions of pixels. The floor dates from the pdfjs-dist rewrite (d120c34de5, #1250); it was meant to avoid down-scaling ordinary pages, which the `MIN_RENDER_SCALE` of 2 already guarantees for them.

## Blast radius

Searched `grep -rlE "getViewport|canvasFactory|createCanvas\(|pdfjs-dist" packages apps external` (excluding build output).

- `attachments/lib/pdfProcessing.ts` `renderPdfPageToImageBuffer`: affected, the only place that renders a PDF page to a canvas. Fixed here.
- `attachments/lib/documentStructure/engines/pdfLayout.ts:462`: not affected, it reads `getViewport({ scale: 1 })` only for text coordinates and allocates no canvas.
- `attachments/lib/ocrService.ts`, `attachments/lib/pdfJsLoader.ts`: not affected, they load pdfjs or text, no rendering.
- `ui/src/backend/crud/CollapsibleZoneLayout.tsx`: not affected, an unrelated browser viewport helper.

##### AC-1: A page with a huge MediaBox renders within the pixel budget
- WHEN a PDF page declares a 100000 x 100000 pt MediaBox and is rendered for OCR
- THEN the canvas allocated has at most `MAX_RENDER_PIXELS` (8,000,000) pixels

##### AC-2: A page with an extreme aspect ratio renders with bounded sides
- WHEN a PDF page declares a 10^9 x 1 pt MediaBox and is rendered for OCR
- THEN no canvas side exceeds 16384 px and the canvas stays within `MAX_RENDER_PIXELS`

##### AC-3: Ordinary pages keep their render resolution
- WHEN an A4 page (595 x 842 pt) is rendered for OCR
- THEN its longest side is still rendered at about 2200 px, as before the fix

## Follow-ups

- None
