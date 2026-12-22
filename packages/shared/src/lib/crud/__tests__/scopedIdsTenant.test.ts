/** @jest-environment node */

import { forbidden } from '../errors'
import { resolveTenantFromScopedIds } from '../scopedIdsTenant'

const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'
const allowedOrgId = '33333333-3333-4333-8333-333333333333'
const foreignOrgId = '44444444-4444-4444-8444-444444444444'

type FakeRecord = { id: string; tenantId?: string | null }

describe('resolveTenantFromScopedIds', () => {
  it('returns none without running scope or discovery queries when ids are empty or blank', async () => {
    const resolveAllowedIds = jest.fn()
    const findRecords = jest.fn()
    const enforceTenantSelection = jest.fn()

    const result = await resolveTenantFromScopedIds<FakeRecord>({
      ids: ['', '   '],
      isSuperAdmin: false,
      resolveAllowedIds,
      findRecords,
      extractTenantId: (record) => record.tenantId,
      enforceTenantSelection,
    })

    expect(result).toEqual({ status: 'none' })
    expect(resolveAllowedIds).not.toHaveBeenCalled()
    expect(findRecords).not.toHaveBeenCalled()
    expect(enforceTenantSelection).not.toHaveBeenCalled()
  })

  it('fails closed without running discovery query when non-super-admin scope is null, empty, or throws', async () => {
    for (const resolveAllowedIds of [
      jest.fn(async () => null),
      jest.fn(async () => []),
      jest.fn(async () => {
        throw new Error('scope lookup failed')
      }),
    ]) {
      const findRecords = jest.fn()
      const enforceTenantSelection = jest.fn()

      const result = await resolveTenantFromScopedIds<FakeRecord>({
        ids: [foreignOrgId],
        isSuperAdmin: false,
        resolveAllowedIds,
        findRecords,
        extractTenantId: (record) => record.tenantId,
        enforceTenantSelection,
      })

      expect(result).toEqual({ status: 'none' })
      expect(resolveAllowedIds).toHaveBeenCalledTimes(1)
      expect(findRecords).not.toHaveBeenCalled()
      expect(enforceTenantSelection).not.toHaveBeenCalled()
    }
  })

  it('intersects non-super-admin ids case-insensitively and strips foreign ids before discovery', async () => {
    const findRecords = jest.fn(async () => [{ id: allowedOrgId, tenantId: tenantA }])
    const enforceTenantSelection = jest.fn(async (tenantId: string) => tenantId)

    const result = await resolveTenantFromScopedIds<FakeRecord>({
      ids: [allowedOrgId.toUpperCase(), foreignOrgId, allowedOrgId],
      isSuperAdmin: false,
      resolveAllowedIds: async () => [allowedOrgId],
      findRecords,
      extractTenantId: (record) => record.tenantId,
      enforceTenantSelection,
    })

    expect(findRecords).toHaveBeenCalledTimes(1)
    expect(findRecords).toHaveBeenCalledWith([allowedOrgId])
    expect(enforceTenantSelection).toHaveBeenCalledTimes(1)
    expect(enforceTenantSelection).toHaveBeenCalledWith(tenantA)
    expect(result).toEqual({ status: 'resolved', tenantId: tenantA })
  })

  it('returns denied when enforceTenantSelection throws a CrudHttpError', async () => {
    const findRecords = jest.fn(async () => [{ id: allowedOrgId, tenantId: tenantB }])
    const enforceTenantSelection = jest.fn(async () => {
      throw forbidden('Not authorized to target this tenant.')
    })

    const result = await resolveTenantFromScopedIds<FakeRecord>({
      ids: [allowedOrgId, foreignOrgId],
      isSuperAdmin: false,
      resolveAllowedIds: async () => [allowedOrgId],
      findRecords,
      extractTenantId: (record) => record.tenantId,
      enforceTenantSelection,
    })

    expect(findRecords).toHaveBeenCalledWith([allowedOrgId])
    expect(result).toEqual({
      status: 'denied',
      httpStatus: 403,
      body: { error: 'Not authorized to target this tenant.' },
    })
  })

  it('rethrows unexpected non-CrudHttpError failures from enforceTenantSelection', async () => {
    const boom = new Error('unexpected guard error')

    await expect(
      resolveTenantFromScopedIds<FakeRecord>({
        ids: [allowedOrgId],
        isSuperAdmin: true,
        resolveAllowedIds: async () => null,
        findRecords: async () => [{ id: allowedOrgId, tenantId: tenantA }],
        extractTenantId: (record) => record.tenantId,
        enforceTenantSelection: async () => {
          throw boom
        },
      }),
    ).rejects.toBe(boom)
  })

  it('returns none without querying when non-super-admin ids have zero overlap with allowedIds', async () => {
    const findRecords = jest.fn()

    const result = await resolveTenantFromScopedIds<FakeRecord>({
      ids: [foreignOrgId],
      isSuperAdmin: false,
      resolveAllowedIds: async () => [allowedOrgId],
      findRecords,
      extractTenantId: (record) => record.tenantId,
      enforceTenantSelection: async (tenantId) => tenantId,
    })

    expect(result).toEqual({ status: 'none' })
    expect(findRecords).not.toHaveBeenCalled()
  })

  it('skips scope intersection for super-admins and validates the derived tenant', async () => {
    const resolveAllowedIds = jest.fn()
    const findRecords = jest.fn(async () => [{ id: foreignOrgId, tenantId: tenantB }])
    const enforceTenantSelection = jest.fn(async (tenantId: string) => tenantId)

    const result = await resolveTenantFromScopedIds<FakeRecord>({
      ids: [foreignOrgId.toUpperCase()],
      isSuperAdmin: true,
      resolveAllowedIds,
      findRecords,
      extractTenantId: (record) => record.tenantId,
      enforceTenantSelection,
    })

    expect(resolveAllowedIds).not.toHaveBeenCalled()
    expect(findRecords).toHaveBeenCalledWith([foreignOrgId])
    expect(enforceTenantSelection).toHaveBeenCalledWith(tenantB)
    expect(result).toEqual({ status: 'resolved', tenantId: tenantB })
  })

  it('returns ambiguous when discovered records span multiple tenants', async () => {
    const result = await resolveTenantFromScopedIds<FakeRecord>({
      ids: [allowedOrgId, foreignOrgId],
      isSuperAdmin: true,
      resolveAllowedIds: async () => null,
      findRecords: async () => [
        { id: allowedOrgId, tenantId: tenantA },
        { id: foreignOrgId, tenantId: tenantB },
      ],
      extractTenantId: (record) => record.tenantId,
      enforceTenantSelection: async (tenantId) => tenantId,
    })

    expect(result).toEqual({ status: 'ambiguous' })
  })

  it('deduplicates discovered tenant ids case-insensitively without false ambiguity', async () => {
    const enforceTenantSelection = jest.fn(async (tenantId: string) => tenantId)
    const result = await resolveTenantFromScopedIds<FakeRecord>({
      ids: [allowedOrgId, foreignOrgId],
      isSuperAdmin: true,
      resolveAllowedIds: async () => null,
      findRecords: async () => [
        { id: allowedOrgId, tenantId: tenantA.toUpperCase() },
        { id: foreignOrgId, tenantId: tenantA },
      ],
      extractTenantId: (record) => record.tenantId,
      enforceTenantSelection,
    })

    expect(enforceTenantSelection).toHaveBeenCalledTimes(1)
    expect(enforceTenantSelection).toHaveBeenCalledWith(tenantA.toUpperCase())
    expect(result).toEqual({ status: 'resolved', tenantId: tenantA.toUpperCase() })
  })

  it('returns none when discovered records have no valid tenant id', async () => {
    const result = await resolveTenantFromScopedIds<FakeRecord>({
      ids: [allowedOrgId],
      isSuperAdmin: true,
      resolveAllowedIds: async () => null,
      findRecords: async () => [{ id: allowedOrgId, tenantId: '   ' }],
      extractTenantId: (record) => record.tenantId,
      enforceTenantSelection: async (tenantId) => tenantId,
    })

    expect(result).toEqual({ status: 'none' })
  })
})
