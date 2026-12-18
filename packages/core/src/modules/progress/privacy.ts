import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'progress:retention-prune',
      name: 'Progress jobs operational retention prune',
      description:
        'Prunes terminal progress jobs past their retention window once no child rows remain on an installation-wide daily schedule.',
      tables: ['progress_jobs'],
      envVars: ['OM_PROGRESS_PROGRESS_JOBS_RETENTION_DAYS'],
    },
  ],
  dataClasses: [{
    id: 'progress.staff_attribution',
    retentionPolicy: { mode: 'operational', scheduleKeys: ['progress:retention-prune'] },
    subjectKinds: ['auth:user'],
    identifierKinds: ['user_id'],
    tables: ['progress_jobs'],
    handler: 'progressActorPrivacyHandler',
    eraseMode: 'anonymize',
    erasePhase: 'dependant',
    eraseOrder: 60,
    supportedEraseModes: ['anonymize', 'hard_delete'],
    capabilities: ['erase', 'retention'],
  }],
}

export default privacy
