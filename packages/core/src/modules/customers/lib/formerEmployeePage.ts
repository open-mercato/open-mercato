import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { RecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { E } from '#generated/entities.ids.generated'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerPersonCompanyLink, type CustomerEntity } from '../data/entities'

type HistoryQuery = { sort: 'recent' | 'name-asc' | 'name-desc'; search?: string; page: number; pageSize: number }
type HistoryKey = { personId: string; displayName: string; endedOn: string }
const batchSize = 100
const bucketCount = 25
const sampleStride = batchSize / bucketCount
const replayLimit = batchSize * bucketCount
const nameCollator = new Intl.Collator(undefined, { sensitivity: 'base' })

function compareKeys(left: HistoryKey, right: HistoryKey, sort: HistoryQuery['sort']) {
  if (sort === 'recent') return right.endedOn.localeCompare(left.endedOn)
    || left.displayName.localeCompare(right.displayName) || left.personId.localeCompare(right.personId)
  const names = nameCollator.compare(left.displayName, right.displayName)
  return (sort === 'name-desc' ? -names : names) || left.personId.localeCompare(right.personId)
}

type Compare = (left: HistoryKey, right: HistoryKey) => number

class KeySample {
  readonly keys: HistoryKey[] = []
  count = 0

  add(key: HistoryKey) {
    this.count += 1
    if (this.keys.length < batchSize) {
      this.keys.push(key)
      return
    }
    const slot = Math.floor(Math.random() * this.count)
    if (slot < batchSize) this.keys[slot] = key
  }
}

function retainFirst(keys: HistoryKey[], key: HistoryKey, limit: number, compare: Compare) {
  keys.push(key)
  if (keys.length >= limit + batchSize) {
    keys.sort(compare)
    keys.length = limit
  }
}

function bucketFor(key: HistoryKey, dividers: HistoryKey[], compare: Compare) {
  let left = 0
  let right = dividers.length
  while (left < right) {
    const middle = Math.floor((left + right) / 2)
    if (compare(key, dividers[middle]) <= 0) right = middle
    else left = middle + 1
  }
  return left
}

async function selectRankedPage(readKeys: () => AsyncIterable<HistoryKey>, compare: Compare, sample: KeySample, offset: number, limit: number) {
  let lower: HistoryKey | undefined
  let upper: HistoryKey | undefined
  if (offset >= sample.count) return []
  let suffix: HistoryKey[] = []
  while (sample.count > batchSize) {
    const dividers = sample.keys.sort(compare).filter((_, index) => (index + 1) % sampleStride === 0 && index < batchSize - 1)
    const buckets = Array.from({ length: dividers.length + 1 }, () => ({ sample: new KeySample(), first: [] as HistoryKey[] }))
    for await (const key of readKeys()) {
      if ((lower && compare(key, lower) <= 0) || (upper && compare(key, upper) > 0)) continue
      const bucket = buckets[bucketFor(key, dividers, compare)]
      bucket.sample.add(key)
      retainFirst(bucket.first, key, batchSize, compare)
    }
    let index = 0
    while (offset >= buckets[index].sample.count) {
      offset -= buckets[index].sample.count
      index += 1
    }
    const selected = buckets[index]
    const following: HistoryKey[] = []
    for (let next = index + 1; next < buckets.length && following.length < limit; next += 1) {
      following.push(...buckets[next].first.sort(compare).slice(0, limit - following.length))
    }
    suffix = [...following, ...suffix].slice(0, limit)
    if (offset + limit <= batchSize) {
      return [...selected.first.sort(compare).slice(offset, offset + limit), ...suffix].slice(0, limit)
    }
    lower = dividers[index - 1] ?? lower
    upper = dividers[index] ?? upper
    sample = selected.sample
  }
  return [...sample.keys.sort(compare).slice(offset, offset + limit), ...suffix].slice(0, limit)
}

function pagination(total: number, query: HistoryQuery) {
  const totalPages = Math.max(1, Math.ceil(total / query.pageSize))
  return { total, page: Math.min(query.page, totalPages), totalPages, pageSize: query.pageSize }
}

export async function selectFormerEmployeePage(em: EntityManager, company: CustomerEntity, query: HistoryQuery, recordAccess: RecordReadGuard) {
  const scope = { tenantId: company.tenantId, organizationId: company.organizationId }
  const filter = {
    ...scope, company: company.id, deletedAt: null, employmentStatus: 'ended' as const, employmentEndedOn: { $ne: null },
    person: { ...scope, deletedAt: null, kind: 'person' as const },
  }
  let candidates: FilterQuery<CustomerPersonCompanyLink> = filter
  let total: number | undefined
  let preceding = 0
  const search = query.search?.trim().toLowerCase()
  if (query.sort === 'recent' && !search && !recordAccess.isActive) {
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

  const replay: HistoryKey[] = []
  let resumeAfter: string | undefined
  let complete = false

  async function* readKeys(): AsyncGenerator<HistoryKey> {
    yield* replay
    if (complete) return
    let after = resumeAfter
    let retain = query.page > 1
    for (;;) {
      const where: FilterQuery<CustomerPersonCompanyLink> = after ? { $and: [candidates, { id: { $gt: after } }] } : candidates
      const rows = await findWithDecryption(em, CustomerPersonCompanyLink, where, {
        fields: ['id', 'employmentEndedOn', 'person.id', 'person.displayName', 'person.tenantId', 'person.organizationId'],
        populate: ['person'], orderBy: { id: 'asc' }, limit: batchSize, disableIdentityMap: true,
      }, scope)
      const people = rows.flatMap((row) => {
        const person = row.person
        if (!person || typeof person === 'string' || person.tenantId !== scope.tenantId
          || person.organizationId !== scope.organizationId || !row.employmentEndedOn) return []
        return [{
          id: person.id, organizationId: person.organizationId,
          displayName: person.displayName || person.id, employmentEndedOn: row.employmentEndedOn,
        }]
      })
      const visible = await recordAccess.readRows(E.customers.customer_entity, people)
      const keys = visible.flatMap((person) => {
        const displayName = person.displayName ?? ''
        if (search && !displayName.toLowerCase().includes(search)) return []
        return [{ personId: person.id, displayName, endedOn: person.employmentEndedOn ?? '' }]
      })
      yield* keys
      after = rows.at(-1)?.id
      retain = retain && replay.length + keys.length <= replayLimit
      if (retain) {
        replay.push(...keys)
        resumeAfter = after
        complete = rows.length < batchSize
      }
      if (rows.length < batchSize) break
    }
  }

  const compare = (left: HistoryKey, right: HistoryKey) => compareKeys(left, right, query.sort)
  const sample = new KeySample()
  const first: HistoryKey[] = []
  for await (const key of readKeys()) {
    sample.add(key)
    if (query.page === 1) retainFirst(first, key, query.pageSize, compare)
  }
  const page = pagination(total ?? sample.count, query)
  const start = Math.max(0, (page.page - 1) * page.pageSize - preceding)
  const selected = query.page === 1
    ? first.sort(compare).slice(0, page.pageSize)
    : await selectRankedPage(readKeys, compare, sample, start, page.pageSize)
  return { ...page, personIds: selected.map((key) => key.personId) }
}
