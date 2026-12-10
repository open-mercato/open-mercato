# CLM (Contract Repository) in CRM Context (index)

> **Package:** `@open-mercato/clm` · module id `clm`
> **Brief:** [`briefs/2026-12-08-clm-contract-repository.md`](briefs/2026-12-08-clm-contract-repository.md)

The CLM is specified in four specs, each shipped as its own PR in this order:

1. [`2026-12-08-clm-1-records-and-legal-entities.md`](2026-12-08-clm-1-records-and-legal-entities.md): foundation (architecture, full data model, encryption, ACL, events, resolved assumptions); the Contract Record as the contract's workspace with a record number, metadata, CRM links, owner handover, Copy Record and delete; Contract Record Types as a configuration entity; our legal entities; list filters and sort.
2. [`2026-12-08-clm-2-files-and-lifecycle.md`](2026-12-08-clm-2-files-and-lifecycle.md): documents and versions inside the record, the Signature Package, the Contract State lifecycle (separate from document Signature Status), signature recording, amendments as linked records (termination as a special amendment), date-driven transitions, the record workspace UI.
3. [`2026-12-08-clm-3-import-and-search.md`](2026-12-08-clm-3-import-and-search.md): import as draft or already signed, text extraction per document version, list and global search.
4. [`2026-12-08-clm-4-crm-tabs.md`](2026-12-08-clm-4-crm-tabs.md): Contracts tab on CRM person, company and deal pages listing Contract Records with a state filter.

## Changelog

### 2026-12-09
- Index of the four-spec series.
