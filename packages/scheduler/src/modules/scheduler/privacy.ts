import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    scheduled_job_occurrences: {
      reason: 'Operational schedule delivery and execution state containing schedule and tenant scope references, controller leases, and timestamps, without job payloads or subject identifiers.',
    },
    scheduler_trigger_heartbeats: {
      reason: 'Deployment health counters, controller identifiers, timestamps, and bounded operational error codes without job payloads or subject identifiers.',
    },
  },
}

export default privacy
