import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { defineProcessDiRegistrar, registerProcessActivation } from '@open-mercato/shared/lib/di/process-registrar'
import { registerUpgradeActionsCompatibility } from '@open-mercato/shared/modules/upgrade-actions-compatibility'
import { actionsUpToVersion, findUpgradeAction } from './lib/upgrade-actions'
import { executeUpgradeAction, isUpgradeActionsEnabled, listPendingUpgradeActions } from './services/upgradeActionsService'

function registerCompatibility(): void {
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

export function register(_container?: AppContainer): void {
  registerCompatibility()
}

defineProcessDiRegistrar((container: AppContainer) => {
  registerProcessActivation(container, registerCompatibility)
}, { legacy: register })

register()
