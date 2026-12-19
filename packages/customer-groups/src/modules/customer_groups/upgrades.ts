import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import registerApprovalExpirySchedule from './upgrades/0.12.0-register-approval-expiry-schedule'

export const upgradeActions: ModuleUpgradeActions = [registerApprovalExpirySchedule]

export default upgradeActions
