import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Organization } from '../data/entities'

export function matchesOrganizationLogoAttachment(
  logoUrl: string | null | undefined,
  attachmentId: string,
): boolean {
  if (typeof logoUrl !== 'string') return false
  const trimmed = logoUrl.trim()
  if (!trimmed || !attachmentId) return false
  if (trimmed === `/api/attachments/file/${attachmentId}`) return true
  const imagePrefix = `/api/attachments/image/${attachmentId}`
  return trimmed === imagePrefix || trimmed.startsWith(`${imagePrefix}/`) || trimmed.startsWith(`${imagePrefix}?`)
}

export async function isCurrentOrganizationBrandingLogo(input: {
  em: EntityManager
  tenantId: string
  organizationId: string
  attachmentId: string
}): Promise<boolean> {
  const { em, tenantId, organizationId, attachmentId } = input
  const organization = await findOneWithDecryption(
    em,
    Organization,
    { id: organizationId, tenant: tenantId, deletedAt: null, isActive: true },
    { fields: ['id', 'logoUrl'] },
    { tenantId, organizationId },
  )
  return matchesOrganizationLogoAttachment(organization?.logoUrl, attachmentId)
}
