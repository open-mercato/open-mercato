import { AsyncLocalStorage } from 'node:async_hooks'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getRouteFeatureContext } from '@open-mercato/shared/lib/access/routeContext'
import type { RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { getApiInterceptorsForRoute } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getMatchedApiRoutePath } from '@open-mercato/shared/lib/modules/api-route-identity'
import { composeApiRouteOverrides } from '@open-mercato/shared/modules/overrides'
import { findApiRouteManifestMatch, getApiRouteManifests } from '@open-mercato/shared/modules/registry'
import { E } from '#generated/entities.ids.generated'
import { CustomerPersonCompanyLink, CustomerPersonProfile, type CustomerEntity } from '../data/entities'
import { filterActivePersonCompanyLinks } from './personCompanyLinkTable'
import { summarizePersonCompanies, type PersonCompanySummary } from './personCompanies'

export type LeadAffiliation = { id: string; companyId: string; displayName: string; isPrimary: boolean }

type Scope = { tenantId: string; organizationId: string }
type Batch = { personIds: readonly string[]; scope: Scope; items?: Map<string, LeadAffiliation[]> }

const batchKey = Symbol.for('open-mercato.customers.leadAffiliationBatch')
const runtime = globalThis as typeof globalThis & { [batchKey]?: AsyncLocalStorage<Batch> }
const pendingBatch = (runtime[batchKey] ??= new AsyncLocalStorage<Batch>())
const routePattern = '/customers/people/[id]/companies'
const recordType = E.customers.customer_entity
const routePath = (personId: string) => `customers/people/${personId}/companies`

export function serializePersonCompany(entry: PersonCompanySummary): LeadAffiliation {
  return {
    id: entry.linkId ?? entry.companyId,
    companyId: entry.companyId,
    displayName: entry.displayName,
    isPrimary: entry.isPrimary,
  }
}

export async function readLeadAffiliations(
  personIds: readonly string[],
  scope: Scope | null,
  read: (path: string) => Promise<{ items: LeadAffiliation[] }>,
): Promise<LeadAffiliation[][]> {
  const readPerson = async (id: string) => (await read(`/${routePath(id)}`)).items
  if (!scope || personIds.length < 2) return Promise.all(personIds.map(readPerson))

  const batch: Batch = { personIds, scope }
  const [first, ...others] = personIds
  const firstItems = await pendingBatch.run(batch, () => readPerson(first))
  const items = batch.items
  return [firstItems, ...(items ? others.map((id) => items.get(id) ?? []) : await Promise.all(others.map(readPerson)))]
}

export async function completeLeadAffiliationBatch(
  request: Request,
  em: EntityManager,
  person: CustomerEntity,
  profile: CustomerPersonProfile,
  selectedOrganizationId: string | null,
  access: RecordReadGuard,
): Promise<LeadAffiliation[] | undefined> {
  const batch = pendingBatch.getStore()
  if (!batch || batch.items || person.id !== batch.personIds[0]) return
  const { personIds, scope } = batch
  if (person.tenantId !== scope.tenantId || person.organizationId !== scope.organizationId
    || selectedOrganizationId !== scope.organizationId
    || getRouteFeatureContext(request)?.effectiveOrganizationId !== scope.organizationId
    || getMatchedApiRoutePath(request) !== `/${routePath(person.id)}`) return

  const routes = getApiRouteManifests()
  const matched = findApiRouteManifestMatch(routes, 'GET', `/${routePath(person.id)}`)?.route
  if (matched?.path !== routePattern || matched.moduleId !== 'customers') return
  // Dispatch each request when a per-path override or interceptor can handle it.
  const overrides = composeApiRouteOverrides()
  if (overrides[`GET ${routePattern}`] !== undefined || overrides[`GET /api${routePattern}`] !== undefined) return
  if (personIds.some((id) => {
    const path = routePath(id)
    return findApiRouteManifestMatch(routes, 'GET', `/${path}`)?.route !== matched
      || getApiInterceptorsForRoute(path, 'GET', 'request').some(({ interceptor }) => interceptor.before || interceptor.after)
  })) return

  const otherIds = personIds.slice(1)
  const readablePeople = new Set(await access.filterIds(recordType, otherIds))
  if (otherIds.some((id) => !readablePeople.has(id))) return

  const otherProfiles = await findWithDecryption(em, CustomerPersonProfile, {
    ...scope,
    entity: { ...scope, id: { $in: otherIds }, kind: 'person', deletedAt: null },
  }, { populate: ['company'] }, scope)
  const profilesByPerson = new Map(otherProfiles.map((entry) => [entry.entity.id, entry]))
  if (otherIds.some((id) => !profilesByPerson.has(id))) return
  profilesByPerson.set(person.id, profile)

  const links = await findWithDecryption(em, CustomerPersonCompanyLink, {
    ...scope, person: { $in: [...personIds] }, deletedAt: null, employmentStatus: 'active',
  }, { populate: ['company'], orderBy: { isPrimary: 'desc', createdAt: 'asc' } }, scope)
  const activeLinks = filterActivePersonCompanyLinks(links)
  const inScope = (company: CustomerEntity | null | undefined) => !company
    || (company.tenantId === scope.tenantId && company.organizationId === scope.organizationId)
  if (activeLinks.some(({ company }) => !inScope(company))
    || [...profilesByPerson.values()].some(({ company }) => !inScope(company))) return

  const linksByPerson = new Map<string, CustomerPersonCompanyLink[]>()
  for (const link of activeLinks) {
    const personLinks = linksByPerson.get(link.person.id) ?? []
    personLinks.push(link)
    linksByPerson.set(link.person.id, personLinks)
  }
  const rows = [...profilesByPerson].flatMap(([personId, personProfile]) =>
    summarizePersonCompanies(personProfile, linksByPerson.get(personId) ?? []).map((company) => ({ personId, company })))
  const readable = await access.filterRows(recordType, rows, ({ company }) => company.companyId)
  const items = new Map(personIds.map((id) => [id, [] as LeadAffiliation[]]))
  for (const { personId, company } of readable) items.get(personId)?.push(serializePersonCompany(company))
  batch.items = items
  return items.get(person.id)
}
