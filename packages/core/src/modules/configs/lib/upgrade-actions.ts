import * as semver from 'semver'

/** @deprecated Import upgrade action types from @open-mercato/shared/modules/upgrade-actions instead. earliest-removal=0.13.0 */
export type { UpgradeActionContext, UpgradeActionDefinition, UpgradeActionScope } from '@open-mercato/shared/modules/upgrade-actions'

/**
 * Compare two semantic version strings.
 * Uses the semver library for robust version comparison.
 * Returns negative if a < b, positive if a > b, 0 if equal.
 * Throws an error if either version string is invalid.
 *
 * @deprecated Import compareVersions from @open-mercato/upgrade-actions/modules/upgrade_actions/lib/upgrade-actions instead. earliest-removal=0.13.0
 */
export function compareVersions(a: string, b: string): number {
  const cleanA = semver.valid(semver.coerce(a))
  const cleanB = semver.valid(semver.coerce(b))
  if (!cleanA) {
    throw new Error(`Invalid version string: "${a}". Expected a valid semver format (e.g., "1.2.3").`)
  }
  if (!cleanB) {
    throw new Error(`Invalid version string: "${b}". Expected a valid semver format (e.g., "1.2.3").`)
  }
  return semver.compare(cleanA, cleanB)
}
