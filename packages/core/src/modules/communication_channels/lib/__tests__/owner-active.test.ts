import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findActiveChannelOwnerIds, isChannelOwnerActive } from '../owner-active'

const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'

describe('isChannelOwnerActive', () => {
  it('returns true without querying for shared channels (userId is null or undefined)', async () => {
    const findOne = jest.fn()
    const em = { findOne } as unknown as EntityManager

    expect(await isChannelOwnerActive(em, null, { tenantId: TENANT_ID, organizationId: ORG_ID })).toBe(true)
    expect(await isChannelOwnerActive(em, undefined, { tenantId: TENANT_ID, organizationId: ORG_ID })).toBe(true)
    expect(findOne).not.toHaveBeenCalled()
  })

  it('returns true when the owning user is active (isConfirmed=true, deletedAt=null) in the tenant', async () => {
    const findOne = jest.fn(async () => ({ id: 'user-active' }))
    const em = { findOne } as unknown as EntityManager

    const active = await isChannelOwnerActive(em, 'user-active', { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(active).toBe(true)
    expect(findOne).toHaveBeenCalledWith(
      User,
      { id: 'user-active', tenantId: TENANT_ID, deletedAt: null, isConfirmed: true },
      { fields: ['id'] },
    )
  })

  it('returns false when the owning user is deactivated, deleted, or missing', async () => {
    const findOne = jest.fn(async () => null)
    const em = { findOne } as unknown as EntityManager

    const active = await isChannelOwnerActive(em, 'user-deactivated', { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(active).toBe(false)
  })
})

describe('findActiveChannelOwnerIds', () => {
  it('returns an empty set without querying when only shared channels are passed', async () => {
    const find = jest.fn()
    const em = { find } as unknown as EntityManager

    const result = await findActiveChannelOwnerIds(em, [null, undefined, ''], { tenantId: TENANT_ID })
    expect(result.size).toBe(0)
    expect(find).not.toHaveBeenCalled()
  })

  it('batch-queries unique user IDs with isConfirmed=true and returns only active owner IDs', async () => {
    const find = jest.fn(async () => [{ id: 'user-active' }])
    const em = { find } as unknown as EntityManager

    const result = await findActiveChannelOwnerIds(
      em,
      ['user-active', 'user-deactivated', 'user-active', null],
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(Array.from(result)).toEqual(['user-active'])
    expect(find).toHaveBeenCalledTimes(1)
    expect(find).toHaveBeenCalledWith(
      User,
      {
        id: { $in: ['user-active', 'user-deactivated'] },
        tenantId: TENANT_ID,
        deletedAt: null,
        isConfirmed: true,
      },
      { fields: ['id'] },
    )
  })
})
