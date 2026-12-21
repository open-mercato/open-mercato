import { asValue, createContainer } from 'awilix'
import {
  ACL_FEATURE_CATALOG_PROVIDERS_DI_KEY,
  registerAclFeatureCatalogProvider,
  resolveAclFeatureCatalogProviders,
  type AclFeatureCatalogProvider,
} from '../featureCatalog'

function provider(id: string): AclFeatureCatalogProvider {
  return { listFeatures: async () => [{ id, title: id, module: 'access_scopes' }] }
}

describe('ACL feature catalog providers', () => {
  test('resolves nothing when no provider is registered', () => {
    expect(resolveAclFeatureCatalogProviders(createContainer())).toEqual([])
  })

  test('accepts a single provider or an array and drops entries without listFeatures', () => {
    const single = provider('a.reveal')
    const container = createContainer()
    container.register(ACL_FEATURE_CATALOG_PROVIDERS_DI_KEY, asValue(single))
    expect(resolveAclFeatureCatalogProviders(container)).toEqual([single])
    container.register(ACL_FEATURE_CATALOG_PROVIDERS_DI_KEY, asValue([single, {}, null]))
    expect(resolveAclFeatureCatalogProviders(container)).toEqual([single])
  })

  test('registerAclFeatureCatalogProvider appends once per provider', () => {
    const first = provider('a.reveal')
    const second = provider('b.reveal')
    const container = createContainer()
    registerAclFeatureCatalogProvider(container, first)
    registerAclFeatureCatalogProvider(container, second)
    registerAclFeatureCatalogProvider(container, first)
    expect(resolveAclFeatureCatalogProviders(container)).toEqual([first, second])
  })
})
