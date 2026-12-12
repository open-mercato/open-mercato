import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    progress_jobs: {
      reason: 'Operational background-job progress tracking store (staff started_by_user_id/cancelled_by_user_id references only), age-bounded under operational retention; no direct subject personal data.',
    },
  },
}

export default privacy
