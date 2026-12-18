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

An authorized editor, the document's owner, and a `documents.manage` holder are unaffected. The same
`create` evaluation runs every other registered owner resolver that matches the upload's owners:

- `customers:customer_deal` (`customers.deal-attachments`): the caller needs `customers.deals.view` and
  a live deal in the upload's tenant and organization, else `404` (`customer_record_not_found`).
- `customers:customer_entity`: the same read check applies, but the stricter manage check from #12327
  already runs first, so contact uploads see no further change.
- `messages:message`: the caller must be the sender or a recipient of the message (the composer's own
  draft uploads keep working), else `404` (`message_not_found`).

Uploads whose owners no resolver covers are unaffected. This runs alongside the customer and
sales-order upload permission check from #12327; it does not change read access to existing attachments.

- **Module authors:** a resolver that declares an explicit `actions` array should add `'create'` if it
  wants to authorize generic uploads targeting its owner type; a resolver with no `actions` array
  (matching every action, like Documents') should confirm its `resolve()` handles `create` the way it
  wants (most should treat it like `reassign`). When `commitBoundary` is `true`, `input.em` is the
  persisting transaction; a resolver that guards its aggregate with a pessimistic lock should take that
  lock on `input.em` there.
- **API clients:** a generic upload that previously succeeded against a `documents:document` the caller
  cannot edit, a customer deal the caller cannot view, or a message the caller does not take part in now
  answers `404`. Use Documents' own upload route for document attachments.
- No database migration is required.
