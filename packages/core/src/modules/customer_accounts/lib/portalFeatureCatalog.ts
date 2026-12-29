import type { Module } from '@open-mercato/shared/modules/registry'
import { parseDeclaredCustomerRoleFeatures } from '@open-mercato/shared/modules/customerRoleFeatureDeclarations'

export type PortalFeatureCatalogItem = {
  id: string
  title: string
  module: string
}

const PORTAL_FEATURE_PREFIX = 'portal.'

function isConcreteFeatureId(id: string): boolean {
  return id.length > 0 && id !== PORTAL_FEATURE_PREFIX && !id.includes('*')
}

export function collectDeclaredPortalFeatures(modules: Module[]): PortalFeatureCatalogItem[] {
  const defaultGrants = new Map<string, PortalFeatureCatalogItem>()
  for (const registeredModule of modules) {
    const declared = parseDeclaredCustomerRoleFeatures(registeredModule.setup?.defaultCustomerRoleFeatures)
    if (!declared) continue
    for (const features of Object.values(declared)) {
      for (const id of features) {
        if (!isConcreteFeatureId(id) || defaultGrants.has(id)) continue
        defaultGrants.set(id, { id, title: id, module: registeredModule.id })
      }
    }
  }

  const byId = new Map<string, PortalFeatureCatalogItem>()
  for (const registeredModule of modules) {
    for (const feature of registeredModule.features ?? []) {
      const id = typeof feature?.id === 'string' ? feature.id.trim() : ''
      if (!isConcreteFeatureId(id) || byId.has(id)) continue
      if (!id.startsWith(PORTAL_FEATURE_PREFIX) && !defaultGrants.has(id)) continue
      const title = typeof feature.title === 'string' && feature.title.trim() ? feature.title.trim() : id
      const moduleId = typeof feature.module === 'string' && feature.module.trim() ? feature.module.trim() : registeredModule.id
      byId.set(id, { id, title, module: moduleId })
    }
  }
  for (const [id, feature] of defaultGrants) {
    if (!byId.has(id)) byId.set(id, feature)
  }

  return Array.from(byId.values()).sort((left, right) => left.id.localeCompare(right.id))
}
