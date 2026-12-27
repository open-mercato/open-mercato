import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AttachmentService } from '@open-mercato/core/modules/attachments'
import { WarrantyClaimRegistration } from '../data/entities'

const REGISTRATION_ATTACHMENT_ENTITY_ID = 'warranty_claims:warranty_claim_registration'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ProofAttachmentScope = { organizationId: string; tenantId: string }

/**
 * Atomically verifies and claims a caller-supplied `proofAttachmentId` for a
 * persisted `WarrantyClaimRegistration` inside the same database transaction
 * that inserts or updates the registration row.
 *
 * Delegates row locking, upload-provenance verification, partition protection,
 * source + destination owner-access evaluation, and assignment reassignment to
 * the public `attachmentService.reassignScopedAttachments` DI contract so:
 * - any policy refusal, missing provenance, cross-registration conflict, or
 *   commit error throws and rolls back the registration write cleanly;
 * - concurrent writers serialize on the locked attachment row and cannot leave
 *   duplicate pointers or overwrite a later valid replacement;
 * - GDPR export/erasure (`listByRecordRefs`) and primary-owner deletion always
 *   track committed proof attachments under the registration's ID.
 */
export async function claimProofAttachmentForRegistration(
  tx: EntityManager,
  ctx: Pick<CrudCtx, 'auth' | 'container'>,
  scope: ProofAttachmentScope,
  registrationId: string,
  proofAttachmentId: string | null | undefined,
  translate: (key: string, fallback?: string) => string,
): Promise<void> {
  if (!proofAttachmentId) return
  const denyError = () => new CrudHttpError(403, {
    error: translate(
      'warranty_claims.errors.proofAttachmentNotAccessible',
      'The proof attachment is not accessible for this registration.',
    ),
  })
  if (!ctx.auth?.sub || !registrationId) throw denyError()

  const attachmentService = ctx.container.resolve<AttachmentService>(
    'attachmentService',
    { allowUnregistered: true },
  )
  if (!attachmentService?.reassignScopedAttachments) throw denyError()

  const scopedAuth = {
    ...ctx.auth,
    tenantId: scope.tenantId,
    orgId: scope.organizationId,
  }

  let reassigned: boolean
  try {
    reassigned = await attachmentService.reassignScopedAttachments(
      {
        auth: scopedAuth,
        attachmentIds: [proofAttachmentId],
        expectedOwner: { entityId: REGISTRATION_ATTACHMENT_ENTITY_ID },
        destination: {
          entityId: REGISTRATION_ATTACHMENT_ENTITY_ID,
          recordId: registrationId,
        },
        moveAssignments: true,
        requireUploadProvenance: true,
        requireAllParentEntities: true,
        assertLockedAttachment: async (locked, lockedTx) => {
          // Prevent reusing an attachment referenced by any other (live or soft-deleted) registration.
          const referencedByOther = await lockedTx.count(WarrantyClaimRegistration, {
            proofAttachmentId: locked.id,
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            id: { $ne: registrationId },
          })
          if (referencedByOther > 0) throw denyError()

          const ownedByThisRegistration = locked.recordId.toLowerCase() === registrationId.toLowerCase()
          if (!ownedByThisRegistration && UUID_RE.test(locked.recordId)) {
            // Include soft-deleted registrations so a deleted registration's proof file cannot be hijacked.
            const ownedByOtherRegistration = await lockedTx.count(WarrantyClaimRegistration, {
              id: locked.recordId,
              tenantId: scope.tenantId,
              organizationId: scope.organizationId,
            })
            if (ownedByOtherRegistration > 0) throw denyError()
          }
        },
      },
      tx,
    )
  } catch (error) {
    if (error instanceof CrudHttpError && (error.status === 403 || error.status === 404)) {
      throw denyError()
    }
    throw error
  }

  if (!reassigned) throw denyError()
}
