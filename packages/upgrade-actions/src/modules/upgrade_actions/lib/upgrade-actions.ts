import { legacyUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions-compatibility'
import { compareVersions } from '@open-mercato/core/modules/configs/lib/upgrade-actions'
import type { UpgradeActionDefinition } from '@open-mercato/shared/modules/upgrade-actions'
import { createUpgradeActionCatalog } from './upgrade-action-catalog'

export type {
  UpgradeActionContext,
  UpgradeActionDefinition,
  UpgradeActionScope,
} from '@open-mercato/shared/modules/upgrade-actions'

export const upgradeActions = legacyUpgradeActions

const catalog = createUpgradeActionCatalog(upgradeActions)

/** Owning module of a manifest-declared action; `null` for manual legacy registrations. */
export function getUpgradeActionOwner(action: UpgradeActionDefinition): string | null {
  return catalog.ownerOf(action)
}

export function actionsUpToVersion(version: string): UpgradeActionDefinition[] {
  return catalog
    .list()
    .filter((action) => compareVersions(action.version, version) <= 0)
    .sort((a, b) => compareVersions(a.version, b.version) || a.id.localeCompare(b.id))
}

export function findUpgradeAction(actionId: string, maxVersion: string): UpgradeActionDefinition | undefined {
  const matches = actionsUpToVersion(maxVersion).filter((action) => action.id === actionId)
  if (!matches.length) return undefined
  return matches[matches.length - 1]
}

export { compareVersions }
