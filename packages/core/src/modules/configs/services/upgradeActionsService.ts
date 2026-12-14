import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { appVersion } from '@open-mercato/shared/lib/version'
import type { UpgradeActionDefinition } from '@open-mercato/shared/modules/upgrade-actions'
import { getUpgradeActionsCompatibility } from '@open-mercato/shared/modules/upgrade-actions-compatibility'

export type UpgradeActionStatus = 'completed' | 'already_completed'

type UpgradeActionScope = { tenantId: string; organizationId: string; version?: string }

/** @deprecated Use the upgrade-actions package service. */
export function isUpgradeActionsEnabled(): boolean {
  return getUpgradeActionsCompatibility()?.isEnabled() ?? false
}

/** @deprecated Use the upgrade-actions package service. */
export function getCurrentVersion(): string {
  return appVersion
}

/** @deprecated Use the upgrade-actions package service. */
export async function listPendingUpgradeActions(em: EntityManager, scope: UpgradeActionScope): Promise<UpgradeActionDefinition[]> {
  return getUpgradeActionsCompatibility()?.listPendingUpgradeActions(em, scope) ?? []
}

/** @deprecated Use the upgrade-actions package service. */
export async function executeUpgradeAction(
  container: AppContainer,
  scope: UpgradeActionScope & { actionId: string },
): Promise<{ action: UpgradeActionDefinition; status: UpgradeActionStatus }> {
  const runtime = getUpgradeActionsCompatibility()
  if (!runtime) throw new Error('UPGRADE_ACTIONS_DISABLED')
  return runtime.executeUpgradeAction(container, scope)
}
