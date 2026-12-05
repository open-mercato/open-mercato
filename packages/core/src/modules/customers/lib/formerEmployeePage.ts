import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerPersonCompanyLink, type CustomerEntity } from '../data/entities'

type HistoryQuery = { sort: 'recent' | 'name-asc' | 'name-desc'; search?: string; page: number; pageSize: number }
type HistoryKey = { personId: string; displayName: string; endedOn: string }
const batchSize = 100

function compareKeys(left: HistoryKey, right: HistoryKey, sort: HistoryQuery['sort']) {
  if (sort === 'recent') return right.endedOn.localeCompare(left.endedOn)
    || left.displayName.localeCompare(right.displayName) || left.personId.localeCompare(right.personId)
  const names = left.displayName.localeCompare(right.displayName, undefined, { sensitivity: 'base' })
  return (sort === 'name-desc' ? -names : names) || left.personId.localeCompare(right.personId)
}

function pagination(total: number, query: HistoryQuery) {
  const totalPages = Math.max(1, Math.ceil(total / query.pageSize))
  return { total, page: Math.min(query.page, totalPages), totalPages, pageSize: query.pageSize }
}

export async function selectFormerEmployeePage(em: EntityManager, company: CustomerEntity, query: HistoryQuery) {
  const scope = { tenantId: company.tenantId, organizationId: company.organizationId }
  const filter = {
    ...scope, company, deletedAt: null, employmentStatus: 'ended' as const, employmentEndedOn: { $ne: null },
    person: { ...scope, deletedAt: null, kind: 'person' as const },
  }
  let candidates: FilterQuery<CustomerPersonCompanyLink> = filter
  let total: number | undefined
  let preceding = 0
  const search = query.search?.trim().toLowerCase()
  if (query.sort === 'recent' && !search) {
    total = await em.count(CustomerPersonCompanyLink, filter)
    const page = pagination(total, query)
    if (!total) return { ...page, personIds: [] }
    const offset = (page.page - 1) * page.pageSize
    const dates = await findWithDecryption(em, CustomerPersonCompanyLink, filter, {
      fields: ['employmentEndedOn'], orderBy: [{ employmentEndedOn: 'desc' }, { id: 'asc' }],
      offset, limit: page.pageSize, disableIdentityMap: true,
    }, scope)
    const newest = dates[0]?.employmentEndedOn
    const oldest = dates.at(-1)?.employmentEndedOn
    if (!newest || !oldest) return { ...page, personIds: [] }
    candidates = { ...filter, employmentEndedOn: { $gte: oldest, $lte: newest } }
    if (offset > 0) preceding = await em.count(CustomerPersonCompanyLink, { ...filter, employmentEndedOn: { $gt: newest } })
  }

  const keys: HistoryKey[] = []
  const compare = (left: HistoryKey, right: HistoryKey) => compareKeys(left, right, query.sort)
  const keep = Math.ceil(Math.max(query.pageSize, query.page * query.pageSize - preceding))
  let matches = 0
  let after: string | undefined
  for (;;) {
    const where: FilterQuery<CustomerPersonCompanyLink> = after ? { $and: [candidates, { id: { $gt: after } }] } : candidates
    const rows = await findWithDecryption(em, CustomerPersonCompanyLink, where, {
      fields: ['id', 'employmentEndedOn', 'person.id', 'person.displayName', 'person.tenantId', 'person.organizationId'],
      populate: ['person'], orderBy: { id: 'asc' }, limit: batchSize, disableIdentityMap: true,
    }, scope)
    for (const row of rows) {
      const person = row.person
      if (!person || typeof person === 'string' || person.tenantId !== scope.tenantId
        || person.organizationId !== scope.organizationId || !row.employmentEndedOn) continue
      const displayName = person.displayName || person.id
      if (!search || displayName.toLowerCase().includes(search)) {
        matches += 1
        keys.push({ personId: person.id, displayName, endedOn: row.employmentEndedOn })
      }
    }
    if (keys.length > keep + batchSize) {
      keys.sort(compare)
      keys.length = keep
    }
    if (rows.length < batchSize) break
    after = rows[rows.length - 1].id
  }
  keys.sort(compare)
  const page = pagination(total ?? matches, query)
  const start = Math.max(0, (page.page - 1) * page.pageSize - preceding)
  return { ...page, personIds: keys.slice(start, start + page.pageSize).map((key) => key.personId) }
}
