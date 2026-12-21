import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Organization } from '../data/entities'

export function matchesOrganizationLogoAttachment(
  logoUrl: string | null | undefined,
  attachmentId: string,
): boolean {
  if (typeof logoUrl !== 'string' || !attachmentId) return false
  const match = /^\/api\/attachments\/(file|image)\/([^/?#]+)([/?].*)?$/.exec(logoUrl.trim())
  if (!match) return false
  const [, kind, storedId, suffix] = match
  return storedId === attachmentId && (kind === 'image' || !suffix)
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
