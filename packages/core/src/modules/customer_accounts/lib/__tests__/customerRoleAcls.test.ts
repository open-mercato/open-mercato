/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { Module } from '@open-mercato/shared/modules/registry'
import { CustomerRole } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { ensureDefaultCustomerRoleAcls } from '@open-mercato/core/modules/customer_accounts/lib/customerRoleAcls'

const modules: Module[] = [
  {
    id: 'staff',
    setup: {
      defaultCustomerRoleFeatures: {
        buyer: ['portal.time_reports.view'],
        constructor: ['portal.custom.view'],
      },
    },
  },
]

function createEntityManager(registered: boolean) {
  const findOne = jest.fn(async (Entity: { name?: string }) => {
    throw new Error(`Metadata for entity ${Entity?.name} not found`)
  })
  const flush = jest.fn(async () => {})
  const persist = jest.fn()
  const em = {
    getMetadata: () => ({
      find: (Entity: unknown) => (registered && Entity === CustomerRole ? { class: CustomerRole } : undefined),
    }),
    findOne,
    find: jest.fn(async () => []),
    flush,
    persist,
  }
  return { em: em as unknown as EntityManager, findOne, flush, persist }
}

describe('ensureDefaultCustomerRoleAcls', () => {
  it('is a no-op when CustomerRole metadata is not registered', async () => {
    const { em, findOne, flush, persist } = createEntityManager(false)

    const result = await ensureDefaultCustomerRoleAcls(em, 'tenant-1', modules)

    expect(result).toEqual({ updatedRoleSlugs: [], addedFeatures: [] })
    expect(findOne).not.toHaveBeenCalled()
    expect(persist).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })

  it('queries customer roles when CustomerRole metadata is registered', async () => {
    const { em, findOne } = createEntityManager(true)
    findOne.mockResolvedValue(null as never)

    const result = await ensureDefaultCustomerRoleAcls(em, 'tenant-1', modules)

    expect(result).toEqual({ updatedRoleSlugs: [], addedFeatures: [] })
    expect(findOne).toHaveBeenCalledWith(
      CustomerRole,
      expect.objectContaining({ tenantId: 'tenant-1', slug: 'buyer' }),
    )
    expect(findOne).toHaveBeenCalledWith(
      CustomerRole,
      expect.objectContaining({ tenantId: 'tenant-1', slug: 'constructor' }),
    )
  })

  it('uses precomputedFeaturesByRole and skips em.flush() when no customer role ACLs change', async () => {
    const { em, findOne, flush, persist } = createEntityManager(true)
    findOne.mockImplementation(async (Entity: { name?: string }) => {
      if (Entity?.name === 'CustomerRole') return { id: 'cr-1', slug: 'buyer', tenantId: 'tenant-1' } as never
      return { role: { id: 'cr-1' }, tenantId: 'tenant-1', featuresJson: ['portal.precomputed.view'] } as never
    })

    const result = await ensureDefaultCustomerRoleAcls(em, 'tenant-1', [], {
      precomputedFeaturesByRole: { buyer: ['portal.precomputed.view'] },
    })

    expect(result).toEqual({ updatedRoleSlugs: [], addedFeatures: [] })
    expect(persist).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })
})
