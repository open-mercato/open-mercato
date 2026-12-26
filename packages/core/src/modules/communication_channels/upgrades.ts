import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import purgeTerminalSystemEmailErrors from './upgrades/0.11.0-purge-terminal-system-email-errors'
import disablePersonalSesChannels from './upgrades/0.12.0-disable-personal-ses-channels'

export const upgradeActions: ModuleUpgradeActions = [
  purgeTerminalSystemEmailErrors,
  disablePersonalSesChannels,
]

export default upgradeActions
