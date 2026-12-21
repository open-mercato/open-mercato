import { getSearchModuleConfigs } from '../../modules/search'

export function isLiteralSearchField(entity: string, field: string): boolean {
  return getSearchModuleConfigs().some((config) => config.entities.some((entry) => {
    const policy = entry.fieldPolicy
    if (entry.entityId !== entity || !policy?.searchable?.includes(field)) return false
    if (policy.hashOnly?.includes(field) || policy.excluded?.includes(field)) return false
    return 'literalSearchFields' in policy && Array.isArray(policy.literalSearchFields)
      && policy.literalSearchFields.includes(field)
  }))
}
