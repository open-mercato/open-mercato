import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [{
    id: 'scheduler.staff_attribution',
    retentionPolicy: {
      mode: 'controller_managed',
      reason: 'Scheduler maintenance prunes settled occurrences. The controller manages job definitions and execution history for scheduling and accountability.',
    },
    subjectKinds: ['auth:user'],
    identifierKinds: ['user_id'],
    tables: ['scheduled_jobs', 'scheduled_job_occurrences', 'scheduled_job_executions'],
    handler: 'schedulerActorPrivacyHandler',
    eraseMode: 'anonymize',
    erasePhase: 'dependant',
    eraseOrder: 60,
    supportedEraseModes: ['anonymize', 'hard_delete'],
    capabilities: ['erase', 'retention'],
  }],
  exemptTables: {
    scheduler_trigger_heartbeats: {
      reason: 'Deployment health counters, controller identifiers, timestamps, and bounded operational error codes without job payloads or subject identifiers.',
    },
  },
  tenantPurge: {
    scheduler_trigger_heartbeats: { kind: 'global', reason: 'Instance scheduler worker heartbeat table.' },
  },
}

export default privacy
