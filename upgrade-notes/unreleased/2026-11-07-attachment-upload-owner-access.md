## Generic attachment uploads recheck owner access (#8891)

`POST /api/attachments` checks the caller’s permission to add an attachment to the primary owner and each assignment. If the owner’s policy denies the write after storage starts, the upload transaction is rolled back and the stored object and quota reservation are cleaned up under the existing recovery protocol.

Clients should handle 403, 404 and 504 responses and refresh the owner’s permissions before retrying. Generic uploads to Documents require edit access to every linked document. Use the Documents attachment endpoint when the file belongs in the editor’s attachment list. Customers owners use their record-kind manage grant, message owners require sender access, and Sync Excel owners require `sync_excel.run` and an in-scope upload.

Module authors should include `create` in an explicit `actions` list when the resolver governs uploads and apply the existing owner write policy. A resolver with no action list also receives `create`. When `commitBoundary` is true, use `input.em` and take the same aggregate lock that guards edits to the owner. Operators should deploy the updated owner modules and regenerate the attachment registrations together, then verify the affected clients with their scoped grants. No database migration is required.
