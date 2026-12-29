import type { EntityManager } from '@mikro-orm/postgresql'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'
import {
  STAFF_TENANT_ELIGIBILITY_BATCH_SIZE,
  findActiveStaffTenantIds,
  isStaffTenantActive,
} from '../tenantEligibility'

const mockFindOne = jest.fn()
const mockFind = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
  findWithDecryption: (...args: unknown[]) => mockFind(...args),
}))

describe('staff tenant authentication eligibility', () => {
  const em = {} as EntityManager
  const tenantId = '22222222-2222-4222-8222-222222222222'

  beforeEach(() => {
    mockFindOne.mockReset()
    mockFind.mockReset()
  })

  it.each([
    { state: 'active', isActive: true, deletedAt: null, expected: true },
    { state: 'inactive', isActive: false, deletedAt: null, expected: false },
    { state: 'soft-deleted', isActive: true, deletedAt: new Date(), expected: false },
    { state: 'missing', isActive: undefined, deletedAt: null, expected: false },
  ])('checks a live $state tenant row', async ({ isActive, deletedAt, expected }) => {
    mockFindOne.mockImplementation(async (_em: unknown, _entity: unknown, filter: Record<string, unknown>) => (
      filter.id === tenantId && filter.isActive === isActive && filter.deletedAt === deletedAt
        ? { id: tenantId }
        : null
    ))
    await expect(isStaffTenantActive(em, tenantId)).resolves.toBe(expected)
    expect(mockFindOne).toHaveBeenCalledWith(em, Tenant,
      { id: tenantId, isActive: true, deletedAt: null }, { fields: ['id'], refresh: true })
  })

  it.each([null, undefined])('preserves tenantless staff eligibility (%s)', async (tenant) => {
    await expect(isStaffTenantActive(em, tenant)).resolves.toBe(true)
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  it.each(['', '   '])('treats empty or whitespace tenant id (%j) as inactive without querying', async (tenant) => {
    await expect(isStaffTenantActive(em, tenant)).resolves.toBe(false)
    expect(mockFindOne).not.toHaveBeenCalled()
  })

  it('propagates database failures', async () => {
    mockFindOne.mockRejectedValue(new Error('database unavailable'))
    await expect(isStaffTenantActive(em, tenantId)).rejects.toThrow('database unavailable')
  })

  describe('findActiveStaffTenantIds', () => {
    it('returns an empty set without querying when no non-empty tenant ids are provided', async () => {
      await expect(findActiveStaffTenantIds(em, [null, undefined, '', '   '])).resolves.toEqual(new Set())
      expect(mockFind).not.toHaveBeenCalled()
    })

    it('deduplicates tenant ids and resolves active ids in a single bulk query', async () => {
      const inactiveId = '33333333-3333-4333-8333-333333333333'
      mockFind.mockResolvedValueOnce([{ id: tenantId }])

      const active = await findActiveStaffTenantIds(em, [tenantId, inactiveId, tenantId, null, undefined])

      expect(active).toEqual(new Set([tenantId]))
      expect(mockFind).toHaveBeenCalledTimes(1)
      expect(mockFind).toHaveBeenCalledWith(
        em,
        Tenant,
        { id: { $in: [tenantId, inactiveId] }, isActive: true, deletedAt: null },
        { fields: ['id'], refresh: true },
      )
    })

    it('chunks large tenant id lists by STAFF_TENANT_ELIGIBILITY_BATCH_SIZE', async () => {
      const ids = Array.from({ length: STAFF_TENANT_ELIGIBILITY_BATCH_SIZE + 5 }, (_, idx) => `tenant-${idx}`)
      mockFind
        .mockResolvedValueOnce([{ id: 'tenant-0' }])
        .mockResolvedValueOnce([{ id: `tenant-${STAFF_TENANT_ELIGIBILITY_BATCH_SIZE + 4}` }])

      const active = await findActiveStaffTenantIds(em, ids)

      expect(mockFind).toHaveBeenCalledTimes(2)
      expect(active).toEqual(new Set(['tenant-0', `tenant-${STAFF_TENANT_ELIGIBILITY_BATCH_SIZE + 4}`]))
    })

    it('propagates database failures', async () => {
      mockFind.mockRejectedValueOnce(new Error('database unavailable'))
      await expect(findActiveStaffTenantIds(em, [tenantId])).rejects.toThrow('database unavailable')
    })
  })
})
