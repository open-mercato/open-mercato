import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import restoreAuditEncryption from './upgrades/0.12.0-restore-audit-encryption'

export const upgradeActions: ModuleUpgradeActions = [restoreAuditEncryption]

export default upgradeActions
