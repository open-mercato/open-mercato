import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerRole } from '../data/entities'

export const DEFAULT_CUSTOMER_ROLE_SLUGS = ['portal_admin', 'buyer', 'viewer'] as const

export function organizationCustomerRoleSlug(slug: string, organizationId: string): string {
  return `${slug}:${organizationId.toLowerCase()}`
}

export async function findCustomerRolesForGrant(
  em: EntityManager,
  tenantId: string,
  slug: string,
  organizationId?: string,
): Promise<CustomerRole[]> {
  const scope = { tenantId, ...(organizationId ? { organizationId } : {}), deletedAt: null }
  const exact = await em.findOne(CustomerRole, { ...scope, slug })
  if (!DEFAULT_CUSTOMER_ROLE_SLUGS.some((defaultSlug) => defaultSlug === slug)) return exact ? [exact] : []

  const aliases = await em.find(CustomerRole, {
    ...scope,
    isSystem: true,
    slug: organizationId ? organizationCustomerRoleSlug(slug, organizationId) : { $like: `${slug}:%` },
  })
  const defaults = aliases.filter((role) => role.slug === organizationCustomerRoleSlug(slug, role.organizationId))
  return exact ? [exact, ...defaults] : defaults
}
