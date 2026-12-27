import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { createAttachmentAccessContext, evaluateAttachmentAccess } from '@open-mercato/core/modules/attachments/lib/access-runner'
import { resolveAttachmentPartition } from '@open-mercato/core/modules/attachments/lib/partitionScope'
import { hasUploadProvenance } from '@open-mercato/core/modules/attachments/lib/uploadProvenance'
import { E } from '#generated/entities.ids.generated'
import { WarrantyClaimRegistration } from '../data/entities'

const REGISTRATION_ATTACHMENT_ENTITY_ID = E.warranty_claims.warranty_claim_registration
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ProofAttachmentScope = { organizationId: string; tenantId: string }

/**
 * Verifies that a caller-supplied `proofAttachmentId` belongs to the caller's
 * tenant/organization scope and is bound to `warranty_claims:warranty_claim_registration`
 * (either already owned by the target registration, or uploaded by the caller and not
 * owned by another registration), and passes attachment owner-access policies.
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
  const ownedByThisRegistration = registrationId !== null
    && attachment.recordId.toLowerCase() === registrationId.toLowerCase()
  if (!ownedByThisRegistration) {
    if (!hasUploadProvenance(attachment.storageMetadata, scopedAuth)) throw denyError()
    if (UUID_RE.test(attachment.recordId)) {
      const existingOwnerCount = await em.count(WarrantyClaimRegistration, {
        id: attachment.recordId,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        deletedAt: null,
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
  })
  if (!access.ok) throw denyError()
}
