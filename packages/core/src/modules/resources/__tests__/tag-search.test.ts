import { getSearchModuleConfigs, registerSearchModuleConfigs } from '@open-mercato/shared/modules/search'
import { isPlaintextBypassField, resolveEntitySearchFieldPolicy } from '@open-mercato/shared/lib/search/fieldPolicy'
import { searchConfig } from '../search'

it('keeps new tag labels and slugs searchable without a global search index', () => {
  const previous = getSearchModuleConfigs()
  try {
    registerSearchModuleConfigs([searchConfig])
    const tag = 'resources:resources_resource_tag'
    const policy = resolveEntitySearchFieldPolicy(tag)
    expect(isPlaintextBypassField(policy, 'label')).toBe(true)
    expect(isPlaintextBypassField(policy, 'slug')).toBe(true)
    expect(searchConfig.entities.find((entity) => entity.entityId === tag)?.enabled).toBe(false)
  } finally {
    registerSearchModuleConfigs(previous)
  }
})
