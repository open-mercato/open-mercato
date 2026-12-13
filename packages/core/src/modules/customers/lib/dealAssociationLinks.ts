import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerDealCompanyLink, CustomerDealPersonLink } from '../data/entities'

type ScopedDeal = { id: string; tenantId: string | null; organizationId: string | null }

export async function loadDealAssociationLinks(
  container: AwilixContainer,
  actorId: string | undefined,
  deals: readonly ScopedDeal[],
  orderBy?: { createdAt: 'asc'; id: 'asc' },
): Promise<{ people: CustomerDealPersonLink[]; companies: CustomerDealCompanyLink[] }> {
  const groups = new Map<string, { tenantId: string; organizationId: string; ids: string[] }>()
  for (const { id, tenantId, organizationId } of deals) {
    if (!tenantId || !organizationId) continue
    const key = `${tenantId}:${organizationId}`
    const group = groups.get(key)
    if (group) group.ids.push(id)
    else groups.set(key, { tenantId, organizationId, ids: [id] })
  }
  if (!actorId || !groups.size) return { people: [], companies: [] }

  const em = container.resolve<EntityManager>('em')
  const rbac = container.resolve<RbacService>('rbacService')
  const associations = await Promise.all(Array.from(groups.values(), async ({ tenantId, organizationId, ids }) => {
    const scope = { tenantId, organizationId }
    const deal = { id: { $in: ids }, ...scope }
    const [canViewPeople, canViewCompanies] = await Promise.all([
      rbac.userHasAllFeatures(actorId, ['customers.people.view'], scope),
      rbac.userHasAllFeatures(actorId, ['customers.companies.view'], scope),
    ])
    return Promise.all([
      canViewPeople
        ? findWithDecryption(em, CustomerDealPersonLink, {
            deal, person: { ...scope, kind: 'person', deletedAt: null },
          }, { populate: ['person'], orderBy }, scope)
        : [],
      canViewCompanies
        ? findWithDecryption(em, CustomerDealCompanyLink, {
            deal, company: { ...scope, kind: 'company', deletedAt: null },
          }, { populate: ['company'], orderBy }, scope)
        : [],
    ])
  }))
  return {
    people: associations.flatMap(([people]) => people),
    companies: associations.flatMap(([, companies]) => companies),
  }
}
