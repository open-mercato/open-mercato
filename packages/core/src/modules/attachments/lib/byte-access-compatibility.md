# Byte read authorization and compatibility

File and image routes apply tenant/organization scope, live `attachments.view`
for private partitions, and applicable owner policies before storage or thumbnail
cache access. Documents and Messages already contractually require their owner
policies. Their primary owners and assignments require the named resolver even
if the selected legacy partition has no stored requirement. This applies to
public partitions too. Public partitions still publish globally scoped media
with no applicable owner policy, including form logos. Catalog media retains
its existing partition and scope behavior.

Requiring a policy for every record attachment needs a migration. The existing
resolver contract expressly permits unregistered owners, and a private
partition can hold multiple owners with different audiences. A partition-wide
scope-only exemption for `privateAttachments` would retain implicit access
for every unresolved owner in the shared partition.

| Existing caller | Migration needed before default denial |
| --- | --- |
| Customers people, company and deal pages using `AttachmentsSection` | Declare each owner policy using the corresponding record access policy. Those pages already gate the files section, but the owner types have no attachment resolver. |
| Warranty Claims portal attachments | Coordinate its portal-specific claimant and visibility checks with the staff owner policy. Its response emits a host image URL, so review that URL contract before enforcing a new default. |
| Attachment Library and Messages/channel composition staging using `attachments:library` | Decide which library and staging rows are intentionally scope-only. Classify them separately if they require different audiences. An assignment with a required owner policy must still be checked. |
| Custom entity attachment fields and third-party partitions | Let owners register policies or explicitly declare scope-only access. Review existing public partitions and preserve intentionally published media. |

Rollout requires a persisted, trusted policy assignment or owner declaration
for existing owner/partition combinations, with an explicit scope-only choice.
Inventory and backfill existing combinations before enabling default denial,
validate download and render for the corresponding principals, and retain
stored owner requirements when a provider is disabled. Neither the presence
of a record ID nor the absence of a loaded resolver identifies the intended
audience. The legacy fallback remains for unresolved owners outside the two
established policies until their contracts are migrated.
