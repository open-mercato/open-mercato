import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import {
  ATTACHMENT_ROW_WRITE_LOCK,
  moveAttachmentOwnerAssignments,
} from '@open-mercato/core/modules/attachments/lib/access-rows'
import { createAttachmentAccessContext, evaluateAttachmentAccess } from '@open-mercato/core/modules/attachments/lib/access-runner'
import { resolveAttachmentPartition } from '@open-mercato/core/modules/attachments/lib/partitionScope'
import { hasUploadProvenance } from '@open-mercato/core/modules/attachments/lib/uploadProvenance'
import { WarrantyClaimRegistration } from '../data/entities'

const REGISTRATION_ATTACHMENT_ENTITY_ID = 'warranty_claims:warranty_claim_registration'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ProofAttachmentScope = { organizationId: string; tenantId: string }

/**
 * Verifies that a caller-supplied `proofAttachmentId` belongs to the target
 * registration's tenant/organization scope and is bound to
 * `warranty_claims:warranty_claim_registration` (either already owned by the
 * target registration, or uploaded by the caller and not owned or referenced by
 * any other live or soft-deleted registration), and passes attachment
 * owner-access policies across all parent entities.
 */
export async function assertProofAttachmentAuthorized(
  em: EntityManager,
  ctx: Pick<CrudCtx, 'auth' | 'container'>,
  scope: ProofAttachmentScope,
  proofAttachmentId: string | null | undefined,
  registrationId: string | null,
  translate: (key: string, fallback?: string) => string,
): Promise<void> {
  if (!proofAttachmentId) return
  const denyError = () => new CrudHttpError(403, {
    error: translate(
      'warranty_claims.errors.proofAttachmentNotAccessible',
      'The proof attachment is not accessible for this registration.',
    ),
  })
  if (!ctx.auth?.sub) throw denyError()
  const scopedAuth = {
    ...ctx.auth,
    tenantId: scope.tenantId,
    orgId: scope.organizationId,
  }
  const attachment = await findOneWithDecryption(
    em,
    Attachment,
    {
      id: proofAttachmentId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    },
    {},
    scope,
  )
  if (!attachment) throw denyError()
  if (
    attachment.tenantId !== scope.tenantId
    || attachment.organizationId !== scope.organizationId
    || attachment.entityId !== REGISTRATION_ATTACHMENT_ENTITY_ID
  ) {
    throw denyError()
  }

  // Prevent reusing an attachment already referenced by any other (live or soft-deleted) registration.
  const referencedByOtherRegistration = await em.count(WarrantyClaimRegistration, {
    proofAttachmentId: attachment.id,
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    ...(registrationId ? { id: { $ne: registrationId } } : {}),
  })
  if (referencedByOtherRegistration > 0) throw denyError()

  const ownedByThisRegistration = registrationId !== null
    && attachment.recordId.toLowerCase() === registrationId.toLowerCase()
  if (!ownedByThisRegistration) {
    if (!hasUploadProvenance(attachment.storageMetadata, scopedAuth)) throw denyError()
    if (UUID_RE.test(attachment.recordId)) {
      // Include soft-deleted registrations so a deleted registration's proof file cannot be hijacked.
      const existingOwnerCount = await em.count(WarrantyClaimRegistration, {
        id: attachment.recordId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      if (existingOwnerCount > 0) throw denyError()
    }
  }
  const partition = await resolveAttachmentPartition(em, attachment.partitionCode, attachment)
  if (!partition) throw denyError()
  const accessContext = createAttachmentAccessContext(ctx.container)
  const access = await evaluateAttachmentAccess({
    auth: scopedAuth,
    attachment,
    partition,
    action: 'reassign',
    context: accessContext,
    em,
    requireAuthForPublic: true,
    requireParentEntityAccess: true,
    requireAllParentEntities: true,
  })
  if (!access.ok) throw denyError()
}

/**
 * Rebinds a caller-uploaded draft `warranty_claims:warranty_claim_registration`
 * proof attachment to the persisted registration's ID under a row lock so GDPR
 * export/erasure (`listByRecordRefs`) and `requirePrimaryOwnerInTouchedRefs`
 * track it as owned by that registration. If a concurrent writer already claimed
 * the attachment for another registration, clears the duplicate reference on this
 * registration rather than leaving a cross-registration pointer.
 */
export async function rebindDraftProofAttachment(
  em: EntityManager,
  auth: AuthContext | undefined,
  scope: ProofAttachmentScope,
  registrationId: string,
  proofAttachmentId: string | null | undefined,
): Promise<void> {
  if (!proofAttachmentId || !registrationId || !auth?.sub) return
  const scopedAuth = {
    ...auth,
    tenantId: scope.tenantId,
    orgId: scope.organizationId,
  }
  await em.fork().transactional(async (tx) => {
    const attachment = await findOneWithDecryption(
      tx,
      Attachment,
      {
        id: proofAttachmentId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      },
      ATTACHMENT_ROW_WRITE_LOCK,
      scope,
    )
    if (!attachment) return
    if (
      attachment.tenantId !== scope.tenantId
      || attachment.organizationId !== scope.organizationId
      || attachment.entityId !== REGISTRATION_ATTACHMENT_ENTITY_ID
    ) {
      return
    }
    if (attachment.recordId.toLowerCase() === registrationId.toLowerCase()) return
    if (!hasUploadProvenance(attachment.storageMetadata, scopedAuth)) return

    const referencedByOther = await tx.count(WarrantyClaimRegistration, {
      proofAttachmentId: attachment.id,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      id: { $ne: registrationId },
    })
    const ownedByOther = UUID_RE.test(attachment.recordId)
      ? await tx.count(WarrantyClaimRegistration, {
          id: attachment.recordId,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        })
      : 0
    if (referencedByOther > 0 || ownedByOther > 0) {
      await tx.nativeUpdate(
        WarrantyClaimRegistration,
        {
          id: registrationId,
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
        },
        { proofAttachmentId: null },
      )
      return
    }

    attachment.storageMetadata = moveAttachmentOwnerAssignments(attachment, {
      entityId: REGISTRATION_ATTACHMENT_ENTITY_ID,
      recordId: registrationId,
    })
    attachment.recordId = registrationId
    await tx.flush()
  })
}
