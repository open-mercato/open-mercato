import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import registerApprovalExpirySchedule from './upgrades/0.12.0-register-approval-expiry-schedule'
import registerCreditExposureAuditSchedule from './upgrades/0.12.0-register-credit-exposure-audit-schedule'

export const upgradeActions: ModuleUpgradeActions = [registerApprovalExpirySchedule, registerCreditExposureAuditSchedule]

export default upgradeActions
