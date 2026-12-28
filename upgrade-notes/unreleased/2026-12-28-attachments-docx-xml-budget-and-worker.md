---
pr: 14696
---

## Stricter DOCX XML expansion limits and isolated worker extraction (#14696)

No database migration.

- `fitsDocxExpansionBudget` (`@open-mercato/core/modules/attachments/lib/docxExpansionBudget`) now enforces two additional default limits across UTF-8 and UTF-16 XML entries before passing a `.docx` archive to `mammoth`: at most **300** distinct XML tag names (`DEFAULT_DOCX_MAX_XML_UNIQUE_TAG_NAMES`, overridable via optional `maxXmlUniqueTagNames`) and at most **2,048** UTF-8 bytes per `xmlns` / `xmlns:*` attribute value (`DEFAULT_DOCX_MAX_XML_NAMESPACE_BYTES`, overridable via optional `maxXmlNamespaceBytes`).
- DOCX text extraction (`extractAttachmentContent`) and DOCX document-structure HTML conversion (`docxStructureEngine`) now execute `mammoth` inside a bounded `node:worker_threads` worker with V8 heap limits, bounded concurrency, and a hard deadline (`OM_ATTACHMENT_DOCX_EXTRACTION_TIMEOUT_MS`, default `10000` ms).
- Uploaded `.docx` files that exceed these XML limits or time out during extraction are still stored as attachments, but with `content: null` (no extracted searchable text), matching existing behavior for oversized or unreadable archives.
