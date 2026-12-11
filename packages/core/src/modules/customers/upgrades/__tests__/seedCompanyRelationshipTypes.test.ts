import type { EntityManager } from '@mikro-orm/postgresql'
import { createContainer } from 'awilix'
import { prepareCompanyRelationshipTypeCacheInvalidation, seedCompanyRelationshipTypes } from '../../lib/companyRelationshipTypes'
import { upgradeActions } from '../../upgrades'
import action from '../0.11.0-seed-company-relationship-types'

jest.mock('../../lib/companyRelationshipTypes', () => ({
  seedCompanyRelationshipTypes: jest.fn(),
  prepareCompanyRelationshipTypeCacheInvalidation: jest.fn(),
}))

const scope = { tenantId: 'tenant', organizationId: 'org' }

function upgradeContext() {
  const em = {} as EntityManager
  const container = createContainer()
  const deferAfterCommit = jest.fn((_callback: () => void | Promise<void>) => undefined)
  return { ctx: { em, container, ...scope, deferAfterCommit } }
}

describe('company relationship types upgrade action', () => {
  const invalidate = jest.fn(async () => undefined)

  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(prepareCompanyRelationshipTypeCacheInvalidation).mockResolvedValue(invalidate)
  })

  it('is discoverable for each organization on release 0.11.0', () => {
    expect(upgradeActions).toContain(action)
    expect(action.id).toBe('customers.seed-company-relationship-types')
    expect(action.version).toBe('0.11.0')
    expect(action.scope).toBeUndefined()
  })

  it.each(['seeded', 'adopted'] as const)('uses the runner manager and invalidates only after commit when %s', async (outcome) => {
    jest.mocked(seedCompanyRelationshipTypes).mockResolvedValue(outcome)
    const { ctx } = upgradeContext()
    await action.run(ctx)
    expect(seedCompanyRelationshipTypes).toHaveBeenCalledWith(ctx.em, ctx.container, scope)
    expect(prepareCompanyRelationshipTypeCacheInvalidation).toHaveBeenCalledWith(ctx.container, scope)
    expect(invalidate).not.toHaveBeenCalled()
    expect(ctx.deferAfterCommit).toHaveBeenCalledWith(invalidate)
  })

  it('leaves the dictionary cache alone for an initialized scope', async () => {
    jest.mocked(seedCompanyRelationshipTypes).mockResolvedValue('present')
    const { ctx } = upgradeContext()
    await action.run(ctx)
    expect(prepareCompanyRelationshipTypeCacheInvalidation).not.toHaveBeenCalled()
    expect(ctx.deferAfterCommit).not.toHaveBeenCalled()
  })

  it('can seed when the cache is unavailable or the after-commit hook is missing', async () => {
    jest.mocked(seedCompanyRelationshipTypes).mockResolvedValue('seeded')
    const { ctx } = upgradeContext()
    await action.run({ ...ctx, deferAfterCommit: undefined })
    expect(prepareCompanyRelationshipTypeCacheInvalidation).not.toHaveBeenCalled()
    jest.mocked(prepareCompanyRelationshipTypeCacheInvalidation).mockResolvedValue(null)
    await action.run(ctx)
    expect(seedCompanyRelationshipTypes).toHaveBeenCalledTimes(2)
    expect(ctx.deferAfterCommit).not.toHaveBeenCalled()
  })

  it('propagates a failed seed and retries on a new runner transaction', async () => {
    const failed = upgradeContext()
    const retry = upgradeContext()
    const error = new Error('transaction aborted')
    jest.mocked(seedCompanyRelationshipTypes).mockRejectedValueOnce(error).mockResolvedValueOnce('seeded')
    await expect(action.run(failed.ctx)).rejects.toBe(error)
    expect(failed.ctx.deferAfterCommit).not.toHaveBeenCalled()
    await action.run(retry.ctx)
    expect(seedCompanyRelationshipTypes).toHaveBeenLastCalledWith(retry.ctx.em, retry.ctx.container, scope)
    expect(retry.ctx.deferAfterCommit).toHaveBeenCalledTimes(1)
  })
})
