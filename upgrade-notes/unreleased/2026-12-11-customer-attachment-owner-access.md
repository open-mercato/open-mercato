## Customer attachment owner access

Customer contact and deal files require the caller’s existing read permission for the owning record. The record must exist within the attachment’s tenant and organization. A denied or missing owner yields the existing not-found response.

**Clients.** Continue using the same attachment URLs. Review the customer read grants of service accounts and staff who must access contact or deal attachments.

**Operators.** Keep Customers enabled while synchronizing attachment partition requirements. Verify intended service accounts can read representative customer files before disabling modules or rolling out the change. The change introduces no new ACL feature or database column.

The named Emergency Security Exception acknowledgment is pending. See the [compatibility rationale](../../.ai/specs/2026-10-01-attachment-access-resolvers.md#migration--backward-compatibility).
