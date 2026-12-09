import { registerUpgradeActionsCompatibility } from '@open-mercato/shared/modules/upgrade-actions-compatibility'
import { actionsUpToVersion, findUpgradeAction } from './lib/upgrade-actions'
import { executeUpgradeAction, isUpgradeActionsEnabled, listPendingUpgradeActions } from './services/upgradeActionsService'

export function register(): void {
  registerUpgradeActionsCompatibility({
    get: async (request) => (await import('./api/actions/route')).GET(request),
    post: async (request) => (await import('./api/actions/route')).POST(request),
    isEnabled: isUpgradeActionsEnabled,
    actionsUpToVersion,
    findUpgradeAction,
    listPendingUpgradeActions,
    executeUpgradeAction,
  })
}

register()
