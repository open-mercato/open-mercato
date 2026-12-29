import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import registerExtractionRecovery from './upgrades/0.11.0-register-extraction-recovery'

export const upgradeActions: ModuleUpgradeActions = [registerExtractionRecovery]

export default upgradeActions
