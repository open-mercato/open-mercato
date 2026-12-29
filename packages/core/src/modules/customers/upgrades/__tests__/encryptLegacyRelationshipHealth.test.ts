import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { CUSTOMER_COMPANY_CUSTOM_FIELDS } from '../../customFieldDefaults'
import { encryptLegacyRelationshipHealth, prepareLegacyRelationshipHealthRefresh } from '../../lib/relationshipHealthLegacyEncryption'
import { upgradeActions } from '../../upgrades'
import action from '../0.12.0-encrypt-legacy-relationship-health'

jest.mock('../../lib/relationshipHealthLegacyEncryption', () => ({
  encryptLegacyRelationshipHealth: jest.fn(),
  prepareLegacyRelationshipHealthRefresh: jest.fn(),
}))

const result = { tenantId: 'tenant', definitionScopes: [], records: [], reindexScopes: [] }

function fixture({ deferred = true } = {}) {
  const em = {} as EntityManager
  const baseEm = { fork: jest.fn() } as unknown as EntityManager
  const cache = { deleteByTags: jest.fn() }
  const eventBus = { emitEvent: jest.fn() }
  const container = createContainer().register({ cache: asValue(cache), eventBus: asValue(eventBus), em: asValue(baseEm) })
  const deferAfterCommit = jest.fn((_callback: () => void | Promise<void>) => undefined)
  return {
    baseEm,
    cache,
    eventBus,
    context: { tenantId: 'tenant', organizationId: 'organization', container, em, ...(deferred ? { deferAfterCommit } : {}) },
    deferAfterCommit,
  }
}

describe('legacy relationship health encryption upgrade action', () => {
  const refresh = jest.fn(async () => undefined)

  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(encryptLegacyRelationshipHealth).mockResolvedValue(result)
    jest.mocked(prepareLegacyRelationshipHealthRefresh).mockReturnValue(refresh)
  })

  it('declares the legacy company field encrypted for new tenants', () => {
    expect(CUSTOMER_COMPANY_CUSTOM_FIELDS.find(({ key }) => key === 'relationship_health')).toMatchObject({
      kind: 'select', encrypted: true,
    })
  })

  it('registers a tenant-wide action that needs the entities module', () => {
    expect(upgradeActions).toContain(action)
    expect(action).toMatchObject({
      id: 'customers.encrypt-legacy-relationship-health',
      version: '0.12.0',
      scope: 'tenant',
      requiredModules: ['entities'],
      messageKey: 'customers.config.upgradeActions.relationshipHealthEncryption.message',
      ctaKey: 'customers.config.upgradeActions.relationshipHealthEncryption.cta',
      successKey: 'customers.config.upgradeActions.relationshipHealthEncryption.success',
      loadingKey: 'customers.config.upgradeActions.relationshipHealthEncryption.loading',
    })
    expect(action.down).toBeUndefined()
  })

  it('encrypts in the ledger transaction and refreshes caches and indexes only after commit', async () => {
    const { baseEm, cache, eventBus, context, deferAfterCommit } = fixture()
    await action.run(context)
    expect(encryptLegacyRelationshipHealth).toHaveBeenCalledWith(context.em, 'tenant')
    expect(prepareLegacyRelationshipHealthRefresh).toHaveBeenCalledWith(result, { cache, eventBus, em: baseEm })
    expect(deferAfterCommit).toHaveBeenCalledWith(refresh)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('refuses to change anything when the runner offers no post-commit hook', async () => {
    const { context } = fixture({ deferred: false })
    await expect(action.run(context)).rejects.toThrow('[internal]')
    expect(encryptLegacyRelationshipHealth).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
