import * as semver from 'semver'
import type { UpgradeActionDefinition } from '@open-mercato/shared/modules/upgrade-actions'
import { getUpgradeActionsCompatibility, legacyUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions-compatibility'

export type { UpgradeActionContext, UpgradeActionDefinition, UpgradeActionScope } from '@open-mercato/shared/modules/upgrade-actions'

/**
 * Compare two semantic version strings.
 * Uses the semver library for robust version comparison.
 * Returns negative if a < b, positive if a > b, 0 if equal.
 * Throws an error if either version string is invalid.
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

/** @deprecated Declare actions in the owning module's upgrades.ts. */
export const upgradeActions = legacyUpgradeActions

/** @deprecated Use the upgrade-actions package catalog. */
export function actionsUpToVersion(version: string): UpgradeActionDefinition[] {
  return getUpgradeActionsCompatibility()?.actionsUpToVersion(version) ?? []
}

/** @deprecated Use the upgrade-actions package catalog. */
export function findUpgradeAction(actionId: string, maxVersion: string): UpgradeActionDefinition | undefined {
  return getUpgradeActionsCompatibility()?.findUpgradeAction(actionId, maxVersion)
}
