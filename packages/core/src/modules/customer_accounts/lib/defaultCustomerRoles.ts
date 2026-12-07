import type { EntityManager } from '@mikro-orm/postgresql'
import type { TenantSetupScope } from '@open-mercato/shared/modules/setup'
import { tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import { CustomerRole, CustomerRoleAcl } from '../data/entities'
import { collectDefaultCustomerRoleFeatures, collectMissingCustomerRoleFeatures } from './customerRoleAclSync'
import { organizationCustomerRoleSlug } from './customerRoleSlugs'

const DEFAULT_ROLES = [
  {
    name: 'Portal Admin',
    slug: 'portal_admin',
    description: 'Full portal administration access',
    isSystem: true,
    customerAssignable: false,
    isDefault: false,
    acl: {
      isPortalAdmin: true,
      features: ['portal.*'],
    },
  },
  {
    name: 'Buyer',
    slug: 'buyer',
    description: 'Standard buyer access with ordering capabilities',
    isSystem: true,
    customerAssignable: true,
    isDefault: true,
    acl: {
      isPortalAdmin: false,
      features: [
        'portal.account.manage',
        'portal.orders.view',
        'portal.orders.create',
        'portal.quotes.view',
        'portal.quotes.request',
        'portal.invoices.view',
        'portal.catalog.view',
      ],
    },
  },
  {
    name: 'Viewer',
    slug: 'viewer',
    description: 'Read-only portal access',
    isSystem: true,
    customerAssignable: true,
    isDefault: false,
    acl: {
      isPortalAdmin: false,
      features: [
        'portal.account.manage',
        'portal.orders.view',
        'portal.invoices.view',
        'portal.catalog.view',
      ],
    },
  },
] as const

export const DEFAULT_CUSTOMER_ROLE_FEATURES = Object.fromEntries(
  DEFAULT_ROLES.map((role) => [role.slug, [...role.acl.features]]),
)

export async function provisionDefaultCustomerRoles(
  em: EntityManager,
  scope: TenantSetupScope,
  preferCanonicalSlugs = false,
): Promise<void> {
  const declarations = collectDefaultCustomerRoleFeatures(tryGetModules() ?? [])
  await em.transactional(async (tx) => {
    await tx.execute('select pg_advisory_xact_lock(hashtextextended(?, 0))', [
      `customer_accounts:default_roles:${scope.tenantId.toLowerCase()}`,
    ])
    const roles = await tx.find(CustomerRole, scope)
    const hasDefault = roles.some((role) => role.isDefault && !role.deletedAt)
    for (const definition of DEFAULT_ROLES) {
      const scopedSlug = organizationCustomerRoleSlug(definition.slug, scope.organizationId)
      if (roles.some((role) => role.slug === definition.slug || role.slug === scopedSlug)) continue

      const useCanonicalSlug = preferCanonicalSlugs
        && await tx.count(CustomerRole, { tenantId: scope.tenantId, slug: definition.slug }) === 0
      const now = new Date()
      const role = tx.create(CustomerRole, {
        ...scope,
        name: definition.name,
        slug: useCanonicalSlug ? definition.slug : scopedSlug,
        description: definition.description,
        isSystem: true,
        customerAssignable: definition.customerAssignable,
        isDefault: definition.isDefault && !hasDefault,
        createdAt: now,
      })
      const features = [...definition.acl.features]
      const added = collectMissingCustomerRoleFeatures(features, declarations[definition.slug] ?? [])
      const acl = tx.create(CustomerRoleAcl, {
        role,
        tenantId: scope.tenantId,
        featuresJson: [...features, ...added],
        isPortalAdmin: definition.acl.isPortalAdmin,
        createdAt: now,
      })
      tx.persist([role, acl])
    }
  })
}
