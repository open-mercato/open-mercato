import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'

const ATTACHMENT_PATH_PREFIX = '/api/attachments/'
const MAX_LOGO_URL_LENGTH = 2048

export type DocumentLogoOrganization = Pick<Organization, 'id' | 'logoUrl'>

export type ResolveDocumentLogoOptions = {
  tenantId?: string | null
  organization?: DocumentLogoOrganization | null
}

/**
 * Returns the logo URL when it may be shown on customer-facing documents, otherwise null.
 *
 * Only an absolute `https:` URL qualifies, and never one that points at the private
 * attachments API: attachment URLs stay private even when absolute.
 */
export function toPublicDocumentLogoUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > MAX_LOGO_URL_LENGTH) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null
  if (!parsed.hostname) return null
  const normalizedPath = decodeURIComponentSafe(parsed.pathname).replace(/\/{2,}/g, '/').toLowerCase()
  if (normalizedPath.startsWith(ATTACHMENT_PATH_PREFIX) || normalizedPath === ATTACHMENT_PATH_PREFIX.slice(0, -1)) {
    return null
  }
  return parsed.toString()
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Resolves the public logo URL of an organization for customer-facing documents
 * (quotes opened through the public link or the customer portal).
 *
 * PR 1 applies the `https:` rule to `Organization.logoUrl` only. The uploaded
 * document-logo asset (spec 2026-12-02, Q3 follow-up) will be looked up here first,
 * without changing the signature or the return shape.
 */
export async function resolveDocumentLogoUrl(
  em: EntityManager,
  organizationId: string,
  options: ResolveDocumentLogoOptions = {},
): Promise<string | null> {
  if (!organizationId) return null
  const preloaded = options.organization
  if (preloaded && preloaded.id === organizationId) {
    return toPublicDocumentLogoUrl(preloaded.logoUrl)
  }
  const where: Record<string, unknown> = { id: organizationId, deletedAt: null }
  if (options.tenantId) where.tenant = options.tenantId
  const organization = await findOneWithDecryption(em, Organization, where, {}, {
    tenantId: options.tenantId ?? null,
    organizationId,
  })
  return toPublicDocumentLogoUrl(organization?.logoUrl ?? null)
}
