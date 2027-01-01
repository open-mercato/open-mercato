import type { EntityManager } from '@mikro-orm/postgresql'

/**
 * The optional CRM integration boundary. The owner registers a read-only
 * projection under this key. Other modules store IDs plus snapshots and use
 * this capability only for missing display data. No customer ORM types cross
 * this boundary. The route and permission contracts are also safe for clients.
 */
export const customerDisplayReferencesKey = 'core.customerDisplayReferences'
export type CustomerReferenceKind = 'person' | 'company'

export type CustomerDisplayReference = {
  id: string
  kind: CustomerReferenceKind
  displayName: string | null
  primaryEmail: string | null
}

export type CustomerDisplayQuery =
  | { ids: readonly string[]; includeEmail?: boolean }
  | { sampleCompanies: true }

export type CustomerDisplayReferences = (
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  query: CustomerDisplayQuery,
) => Promise<CustomerDisplayReference[]>

export const customerAssignmentFeatures = {
  viewRoles: 'customers.roles.view',
  manageRoles: 'customers.roles.manage',
  manageActivities: 'customers.activities.manage',
  manageInteractions: 'customers.interactions.manage',
  viewInteractions: 'customers.interactions.view',
} as const

export function customerReferenceRoutes(kind: CustomerReferenceKind) {
  const resource = kind === 'company' ? 'customers/companies' : 'customers/people'
  return {
    resource,
    list: (query: URLSearchParams) => `/api/${resource}?${query.toString()}`,
    detail: (id: string) => `/backend/${resource}/${encodeURIComponent(id)}`,
  }
}
