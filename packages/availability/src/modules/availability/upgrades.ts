import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import registerReservationSweepSchedules from './upgrades/0.12.0-register-reservation-sweep-schedules'

export const upgradeActions: ModuleUpgradeActions = [registerReservationSweepSchedules]

export default upgradeActions
