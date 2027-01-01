import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import protectAddressCoordinates from './upgrades/0.12.0-protect-address-coordinates'

export const upgradeActions: ModuleUpgradeActions = [protectAddressCoordinates]
export default upgradeActions
