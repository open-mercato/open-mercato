import type { EntityManager } from '@mikro-orm/core'
import { createContainer } from 'awilix'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { prepareDealListFieldPolicy } from '../dealListFieldPolicy'

const fieldParam = 'filter[root][children][0][field]'
const entityId = 'customers:customer_deal'
const ctx: CrudCtx = {
  container: createContainer(),
  auth: { sub: 'user', tenantId: 'tenant', orgId: 'selected' },
  organizationScope: null,
  organizationIds: null,
  selectedOrganizationId: 'selected',
}

describe('prepareDealListFieldPolicy', () => {
  it('uses the selected organization and keeps the original spelling of registered keys', async () => {
    const find = jest.fn().mockResolvedValue([
      { entityId, key: 'marketSegment', organizationId: 'selected' },
      { entityId, key: 'marketSegment', organizationId: null },
      { entityId, key: 'foreign', organizationId: 'other' },
    ])
    const em = {
      getMetadata: () => ({ find: () => ({ properties: { id: { fieldNames: ['id'] } } }) }),
      find,
    } as unknown as EntityManager
    const policy = await prepareDealListFieldPolicy({ [fieldParam]: 'cf_marketSegment' }, ctx, em)

    expect(policy.registeredCustomFields).toEqual({ [entityId]: ['marketSegment'] })
    expect(policy.allows('cf_marketSegment')).toBe(true)
    expect(policy.allows('cf:marketSegment')).toBe(true)
    expect(policy.allows('cf:foreign')).toBe(false)
    expect(policy.allows('pipeline_id')).toBe(true)
  })

  it('denies custom fields when deal metadata is unavailable', async () => {
    const find = jest.fn()
    const em = { getMetadata: () => ({ find: () => undefined }), find } as unknown as EntityManager
    const policy = await prepareDealListFieldPolicy({ [fieldParam]: 'cf:market' }, ctx, em)

    expect(policy.allows('cf:market')).toBe(false)
    expect(find).not.toHaveBeenCalled()
  })

  it('ignores custom-looking values when the rule filters a native field', async () => {
    const getMetadata = jest.fn()
    const em = { getMetadata } as unknown as EntityManager
    const query = { [fieldParam]: 'title', 'filter[root][children][0][value]': 'cf:market' }
    const policy = await prepareDealListFieldPolicy(query, ctx, em)

    expect(policy.allows('title')).toBe(true)
    expect(policy.registeredCustomFields).toBeUndefined()
    expect(getMetadata).not.toHaveBeenCalled()
  })
})
