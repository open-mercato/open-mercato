import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'calendar_sync.events',
      retentionPolicy: {
        mode: 'operational',
        reason: 'External calendar events and links are pruned by the per-organization calendar_sync:horizon-roll scheduled worker; connections and channel setups follow user and channel lifecycle.',
      },
      subjectKinds: ['auth:user', 'customers:person'],
      identifierKinds: ['user_id', 'person_id'],
      tables: ['calendar_sync_connections', 'calendar_sync_channel_setups', 'calendar_sync_event_links', 'calendar_sync_external_events', 'calendar_sync_series_identities'],
      handler: 'calendarSyncPrivacyHandler',
      eraseMode: 'anonymize',
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    calendar_sync_settings: { reason: 'Organization policy, domain exclusions and attendee thresholds only.' },
    calendar_sync_interaction_statuses: { reason: 'Synchronization flags and timestamps keyed by interaction ID, without attendee identities or event content.' },
  },
}

export default privacy
