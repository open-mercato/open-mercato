import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'record_locks.locks',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Active locks expire through the lock lifecycle. The controller manages retained conflict history.',
      },
      subjectKinds: ['auth:user'],
      tables: ['record_locks', 'record_lock_conflicts'],
      handler: 'recordLocksPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
      identifierKinds: ['user_id'],
    },
  ],
}

export default privacy
