import type { SearchEntityConfig } from '../../../modules/search'
import {
  canReadSearchEntity,
  filterSearchResultsByEntityAccess,
  resolveReadableEntityTypes,
  type SearchEntityConfigLookup,
  type SearchEntityDenyReason,
} from '../entityAccess'

function makeLookup(configs: SearchEntityConfig[]): SearchEntityConfigLookup {
  const byId = new Map(configs.map((cfg) => [cfg.entityId, cfg]))
  return {
    getEntityConfig: (entityId) => byId.get(entityId),
    getAllEntityConfigs: () => configs,
  }
}

describe('entityAccess defense-in-depth for disabled search configs', () => {
  const configs: SearchEntityConfig[] = [
    {
      entityId: 'customers:customer_entity',
      aclFeatures: ['customers.people.view'],
      enabled: true,
    },
    {
      entityId: 'customers:customer_disabled_policy_only',
      aclFeatures: ['customers.people.view'],
      enabled: false,
    },
  ]
  const lookup = makeLookup(configs)

  it('rejects config.enabled === false with unconfigured reason for regular users and superadmins', () => {
    const userReasons: SearchEntityDenyReason[] = []
    expect(
      canReadSearchEntity(
        'customers:customer_disabled_policy_only',
        lookup,
        { grantedFeatures: ['*'] },
        { onDeny: (_entityId, reason) => userReasons.push(reason) },
      ),
    ).toBe(false)
    expect(userReasons).toEqual(['unconfigured'])

    const superAdminReasons: SearchEntityDenyReason[] = []
    expect(
      canReadSearchEntity(
        'customers:customer_disabled_policy_only',
        lookup,
        { grantedFeatures: ['*'], isSuperAdmin: true },
        { onDeny: (_entityId, reason) => superAdminReasons.push(reason) },
      ),
    ).toBe(false)
    expect(superAdminReasons).toEqual(['unconfigured'])
  })

  it('drops disabled entities in resolveReadableEntityTypes and filterSearchResultsByEntityAccess', () => {
    expect(
      resolveReadableEntityTypes(
        lookup,
        { grantedFeatures: ['*'], isSuperAdmin: true },
        ['customers:customer_entity', 'customers:customer_disabled_policy_only'],
      ),
    ).toEqual(['customers:customer_entity'])

    expect(
      filterSearchResultsByEntityAccess(
        [
          { entityId: 'customers:customer_entity', id: '1' },
          { entityId: 'customers:customer_disabled_policy_only', id: '2' },
        ],
        lookup,
        { grantedFeatures: ['*'], isSuperAdmin: true },
      ),
    ).toEqual([{ entityId: 'customers:customer_entity', id: '1' }])
  })
})
