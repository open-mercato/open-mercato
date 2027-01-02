---
pr: 14690
---

## PDF Form XObject invocation budget during pre-extraction validation (#14690)

No database migration.

- `checkPdfExpansionBudget` (called by `openPdfDocument` across attachment text extraction, PDF OCR preparation, and the PDF document-structure layout engine) now counts nested PDF Form XObject `Do` invocations (including caller `/Resources` inheritance, `/ExtGState` `/SMask` `/G`, tiling `/Pattern`, Type 3 `/CharProcs`, and cyclic form graphs) and rejects PDFs exceeding the cap with the additive `PdfExpansionBudgetFailureReason` value `'too_many_form_invocations'`.
- The default limit is **1,000** Form XObject invocations per PDF (`DEFAULT_PDF_MAX_FORM_INVOCATIONS`) and can be overridden via the `OM_ATTACHMENT_PDF_MAX_FORM_INVOCATIONS` environment variable or `PdfExpansionBudgetOptions.maxFormInvocations`.
- PDFs that exceed the limit are still uploaded and stored normally, but text extraction returns `null` (and PDF layout structuring maps `'too_many_form_invocations'` to `DocumentStructureFileTooLargeError`). Operators processing CAD drawings or maps with unusually high legitimate symbol reuse can raise `OM_ATTACHMENT_PDF_MAX_FORM_INVOCATIONS`.
