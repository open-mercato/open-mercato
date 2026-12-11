import type { ModuleUpgradeActions } from '@open-mercato/shared/modules/upgrade-actions'
import backfillExternalParticipants from './upgrades/0.11.0-backfill-external-participants'
import registerEmailRetrySchedule from './upgrades/0.11.0-register-email-retry-schedule'
import registerScheduledRelease from './upgrades/0.11.0-register-scheduled-release'

export const upgradeActions: ModuleUpgradeActions = [
  backfillExternalParticipants,
  registerEmailRetrySchedule,
  registerScheduledRelease,
]

export default upgradeActions
