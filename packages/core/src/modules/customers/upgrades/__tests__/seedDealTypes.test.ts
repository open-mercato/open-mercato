import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { prepareDealTypeCacheInvalidation, seedDealTypes } from '../../lib/dealTypes'
import action from '../0.11.0-seed-deal-types'

jest.mock('../../lib/dealTypes', () => ({
  prepareDealTypeCacheInvalidation: jest.fn(),
  seedDealTypes: jest.fn(),
}))

const scope = { tenantId: 'tenant', organizationId: 'organization' }

function upgradeFixture() {
  const em = {} as EntityManager
  const cache = { deleteByTags: jest.fn() }
  const container = createContainer().register('cache', asValue(cache))
  const deferAfterCommit = jest.fn((_callback: () => void | Promise<void>) => undefined)
  return { cache, context: { ...scope, container, em, deferAfterCommit } }
}

describe('deal types upgrade action', () => {
  const invalidate = jest.fn(async () => undefined)

  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(prepareDealTypeCacheInvalidation).mockReturnValue(invalidate)
  })

  it.each(['seeded', 'adopted'] as const)('defers invalidation for a %s vocabulary', async (outcome) => {
    const { cache, context } = upgradeFixture()
    jest.mocked(seedDealTypes).mockResolvedValue({ outcome, organizationIds: [scope.organizationId] })
    await action.run(context)
    expect(seedDealTypes).toHaveBeenCalledWith(context.em, scope)
    expect(prepareDealTypeCacheInvalidation).toHaveBeenCalledWith({ ...scope, cache })
    expect(context.deferAfterCommit).toHaveBeenCalledWith(invalidate)
    expect(invalidate).not.toHaveBeenCalled()
    await context.deferAfterCommit.mock.calls[0][0]()
    expect(invalidate).toHaveBeenCalledTimes(1)
  })

  it.each(['present', 'skipped'] as const)('keeps the cache when the outcome is %s', async (outcome) => {
    const { context } = upgradeFixture()
    jest.mocked(seedDealTypes).mockResolvedValue({ outcome, organizationIds: [scope.organizationId] })
    await action.run(context)
    expect(prepareDealTypeCacheInvalidation).not.toHaveBeenCalled()
    expect(context.deferAfterCommit).not.toHaveBeenCalled()
  })

  it('can seed with no cache or no after-commit hook', async () => {
    const { context } = upgradeFixture()
    jest.mocked(seedDealTypes).mockResolvedValue({ outcome: 'seeded', organizationIds: [scope.organizationId] })
    await action.run({ ...context, container: createContainer() })
    await action.run({ ...context, deferAfterCommit: undefined })
    expect(seedDealTypes).toHaveBeenCalledTimes(2)
    expect(prepareDealTypeCacheInvalidation).not.toHaveBeenCalled()
    expect(context.deferAfterCommit).not.toHaveBeenCalled()
  })

  it('propagates a failed seed and uses the new runner transaction on retry', async () => {
    const { context } = upgradeFixture()
    const retry = upgradeFixture().context
    const error = new Error('[internal] Seed failed')
    jest.mocked(seedDealTypes).mockRejectedValueOnce(error).mockResolvedValueOnce({
      outcome: 'seeded', organizationIds: [scope.organizationId],
    })
    await expect(action.run(context)).rejects.toBe(error)
    expect(context.deferAfterCommit).not.toHaveBeenCalled()
    await action.run(retry)
    expect(jest.mocked(seedDealTypes).mock.calls[1][0]).toBe(retry.em)
    expect(retry.deferAfterCommit).toHaveBeenCalledWith(invalidate)
  })
})
