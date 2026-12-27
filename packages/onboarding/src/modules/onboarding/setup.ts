import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { registerOnboardingRetentionSchedule } from './lib/retention'

export const setup: ModuleSetupConfig = {
  async seedDefaults({ container }) {
    await registerOnboardingRetentionSchedule(container)
  },
}

export default setup
