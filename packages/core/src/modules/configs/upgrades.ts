import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import registerRetentionSchedules from './upgrades/0.11.0-register-retention-schedules'

export const upgradeActions: ModuleUpgradeActions = [registerRetentionSchedules]

export default upgradeActions
