import { hasAllFeatures as matchesAllFeatures } from './features'
import {
  filterGrantsByEnabledModules,
  getConcreteFeatureIds,
  getEnabledModuleIds,
  getOwningModuleId,
  hasEnabledModulesRegistry,
} from './enabledModulesRegistry'
import { composeAclFeatureOverrides } from '../modules/overrides'
import { mapRenamedFeatureList } from '../lib/modules/renamed-modules'

export type FeaturePolicySubject = {
  grantedFeatures: readonly string[]
  unrestricted?: boolean
  scopeAllowed?: boolean
}

/** @deprecated Scoped compatibility bridge. Migrate callers to the primary feature set. earliest-removal=0.13.0 */
export async function checkFeatureSetsWithLegacy(
  required: string[],
  legacyFeatureSets: string[][] | undefined,
  checkAll: (features: string[]) => boolean | Promise<boolean>,
): Promise<boolean> {
  if (await checkAll(required)) return true
  for (const alternative of readLegacyFeatureSets(legacyFeatureSets)) {
    if (await checkAll(alternative)) return true
  }
  return false
}

export function getRemovedAclFeatureIds(): string[] {
  return Object.entries(composeAclFeatureOverrides())
    .filter(([, override]) => override === null)
    .map(([featureId]) => featureId)
}

export function isAclFeatureRemoved(featureId: string): boolean {
  return composeAclFeatureOverrides()[featureId] === null
}

function isFeatureEnabled(featureId: string): boolean {
  if (!hasEnabledModulesRegistry()) return true
  const enabledModuleIds = getEnabledModuleIds()
  return enabledModuleIds.includes(getOwningModuleId(featureId))
}

export function authorizeFeatures(
  requiredFeatures: readonly string[],
  subject: FeaturePolicySubject,
): boolean {
  if (requiredFeatures.length === 0) return true
  const required = mapRenamedFeatureList(requiredFeatures)
  if (subject.scopeAllowed === false) return false
  if (required.some((featureId) => (
    isAclFeatureRemoved(featureId) || !isFeatureEnabled(featureId)
  ))) {
    return false
  }
  if (subject.unrestricted === true) return true
  return matchesAllFeatures(
    filterGrantsByEnabledModules(mapRenamedFeatureList(subject.grantedFeatures)),
    required,
  )
}

/** @deprecated Reads all-of alternatives for scoped grant migrations. earliest-removal=0.13.0 */
export function readLegacyFeatureSets(value: unknown): string[][] {
  if (!Array.isArray(value)) return []
  const result: string[][] = []
  for (const entry of value) {
    if (!Array.isArray(entry) || !entry.length) continue
    const features: unknown[] = [...entry]
    if (features.every((feature): feature is string => typeof feature === 'string' && feature.trim().length > 0)) {
      result.push(features)
    }
  }
  return result
}

/** @deprecated Use authorizeFeatures with the declared grants after migration. earliest-removal=0.13.0 */
export function authorizeFeaturesWithLegacy(
  required: readonly string[],
  legacyFeatureSets: readonly (readonly string[])[] | undefined,
  subject: FeaturePolicySubject,
): boolean {
  return authorizeFeatures(required, subject)
    || readLegacyFeatureSets(legacyFeatureSets).some((features) => authorizeFeatures(features, subject))
}

export function resolveEffectiveFeatures(
  grantedFeatures: readonly string[],
): string[] {
  const filteredGrants = filterGrantsByEnabledModules(mapRenamedFeatureList(grantedFeatures))
    .filter((featureId) => !isAclFeatureRemoved(featureId))

  if (!hasEnabledModulesRegistry()) {
    return filteredGrants.filter((featureId, index, features) => (
      featureId !== '*'
      && !featureId.endsWith('.*')
      && features.indexOf(featureId) === index
    ))
  }

  const result: string[] = []
  const seen = new Set<string>()
  const addFeature = (featureId: string) => {
    if (
      seen.has(featureId)
      || isAclFeatureRemoved(featureId)
      || !isFeatureEnabled(featureId)
    ) {
      return
    }
    seen.add(featureId)
    result.push(featureId)
  }

  for (const featureId of getConcreteFeatureIds()) {
    if (matchesAllFeatures(filteredGrants, [featureId])) addFeature(featureId)
  }

  for (const featureId of filteredGrants) {
    if (featureId === '*' || featureId.endsWith('.*')) continue
    addFeature(featureId)
  }

  return result
}
