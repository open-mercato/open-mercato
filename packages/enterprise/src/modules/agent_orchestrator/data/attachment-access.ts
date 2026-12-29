/**
 * Declares that `agent_orchestrator` enforces full attachment owner-access
 * policies on every attachment read via `attachmentService.describeManyAuthorized`
 * and `attachmentService.readAuthorized` (no direct `Attachment` or storage-driver
 * reads). Clears `agent_orchestrator` from `listUnguardedAttachmentReaders()`.
 */
export const enforcesOwnerAccessOnDirectReads = true
