import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { registerFormsRetentionSchedule } from './lib/retention'

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    admin: [
      'forms.view',
      'forms.design',
      'forms.submissions.manage',
      'forms.submissions.export',
      'forms.submissions.anonymize',
      'forms.distribute',
    ],
  },

  async seedDefaults({ container }) {
    await registerFormsRetentionSchedule(container)
  },
}

export default setup
