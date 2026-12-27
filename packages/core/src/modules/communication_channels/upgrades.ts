import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import purgeTerminalSystemEmailErrors from './upgrades/0.11.0-purge-terminal-system-email-errors'

export const upgradeActions: ModuleUpgradeActions = [purgeTerminalSystemEmailErrors]

export default upgradeActions
