---
pr: 8975
---

## Attachment owner access covers upload (#8891)

`POST /api/attachments` let a caller set the primary `entityId`/`recordId`, or a secondary
`assignments` entry, to a `documents:document` owner without going through the owner-access check the
#6726/#6829 framework already enforces for reads, reassignment and deletion — bypassing the
authorization Documents' own dedicated upload route (`POST /api/documents/[id]/attachments`,
`attachmentService.createScoped`) already applies. `AttachmentAccessAction` gains a new `'create'`
member, evaluated against the normalized primary owner and every assignment right after the upload's
partition is resolved — before any quota reservation or storage write — and again inside the persisting
transaction. Documents' existing resolver (`documents.document-attachments`) now treats `create` the
same as `reassign`/`delete` (requires `canEdit`, not just `canView`), so a viewer/commenter share, a
missing document, an archived document, or an out-of-scope document all deny the upload with the same
`404` (`document_not_found`) the read paths already return.

An authorized editor, the document's owner, and a `documents.manage` holder are unaffected. Uploads
whose owner is not covered by an access resolver are unaffected. This runs alongside the customer and
sales-order upload permission check from #12327; it does not change read access to existing attachments.

- **Module authors:** a resolver that declares an explicit `actions` array should add `'create'` if it
  wants to authorize generic uploads targeting its owner type; a resolver with no `actions` array
  (matching every action, like Documents') should confirm its `resolve()` handles `create` the way it
  wants (most should treat it like `reassign`). When `commitBoundary` is `true`, `input.em` is the
  persisting transaction; a resolver that guards its aggregate with a pessimistic lock should take that
  lock on `input.em` there.
- **API clients:** a generic upload that previously succeeded against a `documents:document` the caller
  cannot edit now answers `404`. Use Documents' own upload route for document attachments.
- No database migration is required.
