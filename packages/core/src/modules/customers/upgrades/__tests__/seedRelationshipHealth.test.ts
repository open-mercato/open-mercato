import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { prepareRelationshipHealthCacheInvalidation, seedRelationshipHealth } from '../../lib/relationshipHealthSeed'
import { upgradeActions } from '../../upgrades'
import action from '../0.12.0-seed-relationship-health'

jest.mock('../../lib/relationshipHealthSeed', () => ({
  prepareRelationshipHealthCacheInvalidation: jest.fn(),
  seedRelationshipHealth: jest.fn(),
}))

const scope = { tenantId: 'tenant', organizationId: 'organization' }

function upgradeFixture() {
  const em = {} as EntityManager
  const cache = { deleteByTags: jest.fn() }
  const container = createContainer().register('cache', asValue(cache))
  const deferAfterCommit = jest.fn((_callback: () => void | Promise<void>) => undefined)
  return { cache, context: { ...scope, container, em, deferAfterCommit } }
}

describe('relationship health upgrade action', () => {
  const invalidate = jest.fn(async () => undefined)

  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(prepareRelationshipHealthCacheInvalidation).mockReturnValue(invalidate)
  })

  it('registers the organization upgrade with its translated prompts', () => {
    expect(upgradeActions).toContain(action)
    expect(action).toMatchObject({
      id: 'customers.seed-relationship-health',
      version: '0.12.0',
      messageKey: 'customers.config.upgradeActions.relationshipHealth.message',
      ctaKey: 'customers.config.upgradeActions.relationshipHealth.cta',
      successKey: 'customers.config.upgradeActions.relationshipHealth.success',
      loadingKey: 'customers.config.upgradeActions.relationshipHealth.loading',
    })
    expect(action.scope ?? 'organization').toBe('organization')
  })

  it.each(['seeded', 'adopted'] as const)('defers invalidation for a %s vocabulary', async (outcome) => {
    const { cache, context } = upgradeFixture()
    jest.mocked(seedRelationshipHealth).mockResolvedValue({ outcome, organizationIds: [scope.organizationId] })
    await action.run(context)
    expect(seedRelationshipHealth).toHaveBeenCalledWith(context.em, scope)
    expect(prepareRelationshipHealthCacheInvalidation).toHaveBeenCalledWith({ ...scope, cache })
    expect(context.deferAfterCommit).toHaveBeenCalledWith(invalidate)
    expect(invalidate).not.toHaveBeenCalled()
    await context.deferAfterCommit.mock.calls[0][0]()
    expect(invalidate).toHaveBeenCalledTimes(1)
  })

  it.each(['present', 'skipped'] as const)('keeps the cache when the outcome is %s', async (outcome) => {
    const { context } = upgradeFixture()
    jest.mocked(seedRelationshipHealth).mockResolvedValue({ outcome, organizationIds: [scope.organizationId] })
    await action.run(context)
    expect(prepareRelationshipHealthCacheInvalidation).not.toHaveBeenCalled()
    expect(context.deferAfterCommit).not.toHaveBeenCalled()
  })

  it('can seed with no cache or no after-commit hook', async () => {
    const { context } = upgradeFixture()
    jest.mocked(seedRelationshipHealth).mockResolvedValue({ outcome: 'seeded', organizationIds: [scope.organizationId] })
    await action.run({ ...context, container: createContainer() })
    await action.run({ ...context, deferAfterCommit: undefined })
    expect(seedRelationshipHealth).toHaveBeenCalledTimes(2)
    expect(prepareRelationshipHealthCacheInvalidation).not.toHaveBeenCalled()
    expect(context.deferAfterCommit).not.toHaveBeenCalled()
  })

  it('propagates a failed seed and uses the new runner transaction on retry', async () => {
    const { context } = upgradeFixture()
    const retry = upgradeFixture().context
    const error = new Error('[internal] Seed failed')
    jest.mocked(seedRelationshipHealth).mockRejectedValueOnce(error).mockResolvedValueOnce({
      outcome: 'seeded', organizationIds: [scope.organizationId],
    })
    await expect(action.run(context)).rejects.toBe(error)
    expect(context.deferAfterCommit).not.toHaveBeenCalled()
    await action.run(retry)
    expect(jest.mocked(seedRelationshipHealth).mock.calls[1][0]).toBe(retry.em)
    expect(retry.deferAfterCommit).toHaveBeenCalledWith(invalidate)
  })
})
