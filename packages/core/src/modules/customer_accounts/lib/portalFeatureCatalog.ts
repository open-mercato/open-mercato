import type { Module } from '@open-mercato/shared/modules/registry'
import { parseDeclaredCustomerRoleFeatures } from '@open-mercato/shared/modules/customerRoleFeatureDeclarations'

export type PortalFeatureCatalogItem = {
  id: string
  title: string
  module: string
}

const PORTAL_FEATURE_PREFIX = 'portal.'

function isConcreteFeatureId(id: string): boolean {
  return id.length > 0 && !id.includes('*')
}

/**
 * Lists the customer (portal) features declared by the enabled modules, so the portal role editor
 * can offer features contributed by any module instead of a hard-coded set. Two sources are read:
 * `portal.*` entries of a module's ACL `features` (their title is kept), and the concrete features a
 * module grants through `setup.defaultCustomerRoleFeatures` (titled by their id). Wildcards are
 * skipped; a feature declared in both places keeps its ACL title.
 */
export function collectDeclaredPortalFeatures(modules: Module[]): PortalFeatureCatalogItem[] {
  const byId = new Map<string, PortalFeatureCatalogItem>()
  for (const mod of modules) {
    for (const feature of mod.features ?? []) {
      const id = typeof feature?.id === 'string' ? feature.id.trim() : ''
      if (!id.startsWith(PORTAL_FEATURE_PREFIX) || !isConcreteFeatureId(id) || byId.has(id)) continue
      const title = typeof feature.title === 'string' && feature.title.trim() ? feature.title.trim() : id
      const moduleId = typeof feature.module === 'string' && feature.module.trim() ? feature.module.trim() : mod.id
      byId.set(id, { id, title, module: moduleId })
    }
  }
  for (const mod of modules) {
    const declared = mod.setup?.defaultCustomerRoleFeatures
    if (!declared) continue
    const parsed = parseDeclaredCustomerRoleFeatures(declared)
    if (!parsed) continue
    for (const features of Object.values(parsed)) {
      for (const rawId of features) {
        const id = rawId.trim()
        if (!isConcreteFeatureId(id) || byId.has(id)) continue
        byId.set(id, { id, title: id, module: mod.id })
      }
    }
  }
  return Array.from(byId.values()).sort((left, right) => left.id.localeCompare(right.id))
}
