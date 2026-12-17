import { asValue, type AwilixContainer } from 'awilix'
import { tryResolve, type SoftResolver } from '../di/tryResolve'

export const ACL_FEATURE_CATALOG_PROVIDERS_DI_KEY = 'aclFeatureCatalogProviders'

export type AclFeatureCatalogItem = {
  id: string
  title: string
  module: string
  dependsOn?: string[]
}

export type AclFeatureCatalogContext = {
  tenantId: string | null
  container: AwilixContainer
}

/**
 * Contributes tenant-scoped ACL features (for example per-field reveal grants) to the ACL
 * editors' feature catalog served by `GET /api/auth/features`. Declared module features win
 * on id collisions; a provider that throws is reported and skipped.
 */
export interface AclFeatureCatalogProvider {
  listFeatures(context: AclFeatureCatalogContext): Promise<AclFeatureCatalogItem[]>
}

function isAclFeatureCatalogProvider(value: unknown): value is AclFeatureCatalogProvider {
  return Boolean(value) && typeof (value as Partial<AclFeatureCatalogProvider>).listFeatures === 'function'
}

/**
 * Providers registered under `ACL_FEATURE_CATALOG_PROVIDERS_DI_KEY`, as an array or a single
 * provider. Entries that do not implement the contract are ignored.
 */
export function resolveAclFeatureCatalogProviders(container: SoftResolver): AclFeatureCatalogProvider[] {
  const registered = tryResolve<unknown>(container, ACL_FEATURE_CATALOG_PROVIDERS_DI_KEY)
  const candidates = Array.isArray(registered) ? registered : registered ? [registered] : []
  return candidates.filter(isAclFeatureCatalogProvider)
}

/** Appends `provider` to the registered providers, so several modules can contribute. */
export function registerAclFeatureCatalogProvider(container: AwilixContainer, provider: AclFeatureCatalogProvider): void {
  const existing = resolveAclFeatureCatalogProviders(container)
  if (existing.includes(provider)) return
  container.register(ACL_FEATURE_CATALOG_PROVIDERS_DI_KEY, asValue([...existing, provider]))
}
