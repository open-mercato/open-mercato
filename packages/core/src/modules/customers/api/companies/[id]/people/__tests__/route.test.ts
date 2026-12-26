/** @jest-environment node */

// Pins the wiring #5114 reports as broken: the company People tab must list the same
// link-row + profile-only union the badge counts, so a person whose company comes only
// from `CustomerPersonProfile.company` (no link row) has to appear in `items`. The route
// runs against the real `loadCompanyPeopleUnion` here — only the EM is faked — so a future
// edit that reverts the route to link rows only fails this test instead of silently
// restoring the bug.

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const companyId = '33333333-3333-4333-8333-333333333333'
const linkedPersonId = '44444444-4444-4444-8444-444444444444'
const profileOnlyPersonId = '55555555-5555-4555-8555-555555555555'
const linkId = '66666666-6666-4666-8666-666666666666'
const updatedAt = new Date('2026-03-03T00:00:00Z')
const getGrantedFeatures = jest.fn()

const em = {
  fork: jest.fn(),
  transactional: jest.fn(),
  count: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'rbacService') return { getGrantedFeatures }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'user-1', tenantId, orgId: organizationId })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    tenantId,
    selectedId: organizationId,
    filterIds: [organizationId],
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeGuard', () => ({
  isOrganizationReadAccessAllowed: jest.fn(() => true),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (emInstance: any, entity: unknown, where: unknown, opts?: unknown) =>
    emInstance.find(entity, where, opts),
  findOneWithDecryption: (emInstance: any, entity: unknown, where: unknown, opts?: unknown) =>
    emInstance.findOne(entity, where, opts),
}))

import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import * as routeAccess from '@open-mercato/shared/lib/access/route'
import { GET as listCompanyPeople } from '../route'
import { CustomerPersonCompanyLink, CustomerPersonProfile } from '../../../../../data/entities'

function makePerson(id: string, displayName: string) {
  return {
    id,
    kind: 'person',
    deletedAt: null,
    displayName,
    primaryEmail: null,
    primaryPhone: null,
    status: null,
    lifecycleStage: null,
    temperature: null,
    source: null,
    tenantId,
    organizationId,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  }
}

describe('GET /api/customers/companies/{id}/people', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    em.fork.mockReturnValue(em)
    em.transactional.mockImplementation((read) => read(em))
    em.findOne.mockResolvedValue({ id: companyId, kind: 'company', tenantId, organizationId, deletedAt: null })
    getGrantedFeatures.mockResolvedValue(['customers.people.view'])
  })

  it('lists people linked through a link row and through a profile-only assignment alike (#5114)', async () => {
    const linkedPerson = makePerson(linkedPersonId, 'Linked Person')
    const profileOnlyPerson = makePerson(profileOnlyPersonId, 'Profile Only Person')
    em.find.mockImplementation(async (EntityClass: unknown) => {
      if (EntityClass === CustomerPersonCompanyLink) {
        return [
          {
            id: linkId,
            person: { ...linkedPerson, personProfile: { jobTitle: 'CTO', department: 'Engineering' } },
            createdAt: new Date('2026-02-01T00:00:00Z'),
            updatedAt,
            deletedAt: null,
          },
        ]
      }
      if (EntityClass === CustomerPersonProfile) {
        return [{ entity: profileOnlyPerson, jobTitle: 'Buyer', department: null, createdAt: new Date('2026-03-01T00:00:00Z'), updatedAt }]
      }
      return []
    })

    const response = await listCompanyPeople(
      new Request(`http://localhost/api/customers/companies/${companyId}/people`),
      { params: { id: companyId } },
    )

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.total).toBe(2)
    expect(body.items.map((item: { id: string }) => item.id).sort()).toEqual(
      [linkedPersonId, profileOnlyPersonId].sort(),
    )
    const profileOnlyItem = body.items.find((item: { id: string }) => item.id === profileOnlyPersonId)
    expect(profileOnlyItem.jobTitle).toBe('Buyer')
    expect(profileOnlyItem.linkedAt).toBe('2026-03-01T00:00:00.000Z')
    expect(profileOnlyItem).toMatchObject({ linkId: null, updatedAt: updatedAt.toISOString() })
    expect(body.items.find((item: { id: string }) => item.id === linkedPersonId)).toMatchObject({ linkId, updatedAt: updatedAt.toISOString() })
  })

  it('lists a person present in both sources once', async () => {
    const person = makePerson(linkedPersonId, 'Linked Person')
    em.find.mockImplementation(async (EntityClass: unknown) => {
      if (EntityClass === CustomerPersonCompanyLink) {
        return [{ person, createdAt: new Date('2026-02-01T00:00:00Z'), deletedAt: null }]
      }
      if (EntityClass === CustomerPersonProfile) {
        return [{ entity: person, createdAt: new Date('2026-03-01T00:00:00Z') }]
      }
      return []
    })

    const response = await listCompanyPeople(
      new Request(`http://localhost/api/customers/companies/${companyId}/people`),
      { params: { id: companyId } },
    )

    const body = await response.json()
    expect(body.total).toBe(1)
    expect(body.items[0].linkedAt).toBe('2026-02-01T00:00:00.000Z')
  })

  it.each(['page=1.5', 'pageSize=2.5'])('returns 400 for fractional pagination (%s)', async (query) => {
    const response = await listCompanyPeople(new Request(
      `http://localhost/api/customers/companies/${companyId}/people?employmentStatus=ended&${query}`,
    ), { params: { id: companyId } })
    expect(response.status).toBe(400)
    expect(em.count).not.toHaveBeenCalled()
    expect(em.find).not.toHaveBeenCalled()
  })

  it('orders a tied departure date by display name across pages and hydrates only the page', async () => {
    const rows = [
      { id: 'link-a', person: makePerson(profileOnlyPersonId, 'Zoe') },
      { id: 'link-z', person: makePerson(linkedPersonId, 'Ada') },
    ].map((row) => ({ ...row, employmentEndedOn: '2024-11-04', employmentStatus: 'ended', createdAt: updatedAt }))
    em.count.mockResolvedValueOnce(2).mockResolvedValueOnce(2).mockResolvedValueOnce(0)
    for (const [index, personId] of [linkedPersonId, profileOnlyPersonId].entries()) {
      em.find.mockResolvedValueOnce([{ employmentEndedOn: '2024-11-04' }]).mockResolvedValueOnce(rows)
        .mockResolvedValueOnce(rows.filter((row) => row.person.id === personId))
      const response = await listCompanyPeople(new Request(
        `http://localhost/api/customers/companies/${companyId}/people?employmentStatus=ended&sort=recent&pageSize=1&page=${index + 1}`,
      ), { params: { id: companyId } })
      expect(await response.json()).toMatchObject({ total: 2, page: index + 1, items: [{ id: personId, primaryEmail: null }] })
      expect(em.find.mock.lastCall).toEqual([CustomerPersonCompanyLink, expect.objectContaining({
        tenantId, organizationId, person: { tenantId, organizationId, kind: 'person', deletedAt: null, id: { $in: [personId] } },
      }), { populate: ['person'], limit: 1, disableIdentityMap: true }])
    }
  })

  it.each([
    { sort: 'name-asc', search: '', expected: linkedPersonId },
    { sort: 'name-desc', search: '', expected: profileOnlyPersonId },
    { sort: 'name-asc', search: '4444-8444', expected: linkedPersonId },
  ])('searches and orders the displayed fallback name ($sort, $search)', async ({ sort, search, expected }) => {
    const rows = [
      { id: 'link-z', person: makePerson(linkedPersonId, '') },
      { id: 'link-a', person: makePerson(profileOnlyPersonId, 'Blair') },
    ].map((row) => ({ ...row, employmentEndedOn: '2024-11-04', employmentStatus: 'ended', createdAt: updatedAt }))
    em.find.mockResolvedValueOnce(rows).mockResolvedValueOnce(rows.filter((row) => row.person.id === expected))
    const response = await listCompanyPeople(new Request(
      `http://localhost/api/customers/companies/${companyId}/people?employmentStatus=ended&sort=${sort}&search=${search}&pageSize=1`,
    ), { params: { id: companyId } })
    expect(await response.json()).toMatchObject({ total: search ? 1 : 2, items: [{ id: expected, displayName: expected === linkedPersonId ? expected : 'Blair' }] })
  })

  it('excludes denied records and masked names before counting, searching and paginating history', async () => {
    const guard = routeAccess.resolveRouteRecordReadGuard(await createRequestContainer(), { auth: null })
    const access = jest.spyOn(routeAccess, 'resolveRouteRecordReadGuard').mockReturnValue({
      ...guard,
      isActive: true,
      async readRows(_entity, rows) {
        return rows.filter((row) => row.id !== linkedPersonId).map((row) => ({ ...row, displayName: '••••' }))
      },
    })
    const rows = [
      makePerson(linkedPersonId, 'Denied'),
      makePerson(profileOnlyPersonId, 'Classified'),
    ].map((person) => ({ person, employmentEndedOn: '2024-06-02', employmentStatus: 'ended', createdAt: updatedAt }))
    em.find.mockResolvedValue(rows)
    const read = async (search: string) => {
      const response = await listCompanyPeople(new Request(
        `http://localhost/api/customers/companies/${companyId}/people?employmentStatus=ended&sort=recent&page=2&pageSize=1&search=${search}`,
      ), { params: { id: companyId } })
      expect(response.status).toBe(200)
      return response.json()
    }
    try {
      expect(await read('')).toMatchObject({ total: 1, page: 1, items: [{ id: profileOnlyPersonId, displayName: '••••' }] })
      expect(await read('Denied')).toMatchObject({ total: 0, items: [] })
      expect(await read('Classified')).toMatchObject({ total: 0, items: [] })
      expect(em.count).not.toHaveBeenCalled()
    } finally {
      access.mockRestore()
    }
  })

  it('keeps sort buffers bounded on a deep alphabetical page', async () => {
    const size = 8003
    const rows = Array.from({ length: size }, (_, index) => {
      const id = String(index).padStart(6, '0')
      const displayName = String((index * 97) % size).padStart(6, '0')
      return { id, person: makePerson(id, displayName), employmentStatus: 'ended', employmentEndedOn: '2024-06-02', createdAt: updatedAt }
    })
    const reads = Array<number>(size).fill(0)
    em.find.mockImplementation(async (_entity, where, options) => {
      if (!options.fields) return rows.filter((row) => where.person.id.$in.includes(row.id))
      const cursor = where.$and?.[1].id.$gt
      const start = cursor === undefined ? 0 : Number(cursor) + 1
      const batch = rows.slice(start, start + options.limit)
      for (const row of batch) reads[Number(row.id)] += 1
      return batch
    })
    const originalSort = Array.prototype.sort
    let largestSort = 0
    const sorts = jest.spyOn(Array.prototype, 'sort').mockImplementation(function (this: unknown[], compare) {
      if (typeof this[0] === 'object' && this[0] !== null && 'personId' in this[0]) largestSort = Math.max(largestSort, this.length)
      return originalSort.call(this, compare)
    })
    try {
      const response = await listCompanyPeople(new Request(
        `http://localhost/api/customers/companies/${companyId}/people?employmentStatus=ended&sort=name-asc&page=201&pageSize=20`,
      ), { params: { id: companyId } })
      const body = await response.json()
      expect(body.total).toBe(size)
      expect(body.items.map((row: { displayName: string }) => row.displayName))
        .toEqual(Array.from({ length: 20 }, (_, index) => String(4000 + index).padStart(6, '0')))
      expect(reads.slice(0, 2500).every((count) => count === 1)).toBe(true)
      expect(reads.slice(2500).every((count) => count >= 1)).toBe(true)
      expect(largestSort).toBeGreaterThan(0)
      expect(largestSort).toBeLessThanOrEqual(200)
    } finally {
      sorts.mockRestore()
    }
  })

  it('requires People view permission before reading former employees', async () => {
    getGrantedFeatures.mockResolvedValue(['customers.companies.view'])
    const response = await listCompanyPeople(
      new Request(`http://localhost/api/customers/companies/${companyId}/people?employmentStatus=ended`),
      { params: { id: companyId } },
    )

    expect(response.status).toBe(403)
    expect(em.find).not.toHaveBeenCalled()
  })
})
