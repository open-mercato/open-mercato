import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import registerSchedules from './upgrades/0.12.0-register-schedules'

export const upgradeActions: ModuleUpgradeActions = [registerSchedules]

export default upgradeActions
