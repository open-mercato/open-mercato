import { createModuleEvents } from '@open-mercato/shared/modules/events'

const events = [
  {
    id: 'calendar_sync.connection.synced',
    label: 'Calendar Connection Synced',
    entity: 'connection',
    category: 'lifecycle' as const,
    clientBroadcast: true,
  },
  {
    id: 'calendar_sync.connection.failed',
    label: 'Calendar Connection Failed',
    entity: 'connection',
    category: 'lifecycle' as const,
    clientBroadcast: true,
  },
  {
    id: 'calendar_sync.external_event.promoted',
    label: 'External Calendar Event Promoted',
    entity: 'external_event',
    category: 'lifecycle' as const,
    clientBroadcast: true,
  },
  {
    id: 'calendar_sync.event_link.privacy_changed_kept',
    label: 'Private Calendar Event Kept in CRM',
    entity: 'event_link',
    category: 'lifecycle' as const,
  },
  {
    id: 'calendar_sync.event_link.conflict_resolved',
    label: 'Calendar Event Conflict Resolved',
    entity: 'event_link',
    category: 'lifecycle' as const,
  },
  {
    id: 'calendar_sync.interaction.demoted',
    label: 'CRM Interaction Demoted to External Calendar Event',
    entity: 'interaction',
    category: 'lifecycle' as const,
    clientBroadcast: true,
  },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'calendar_sync',
  events,
})

export const emitCalendarSyncEvent = eventsConfig.emit

export type CalendarSyncEventId = (typeof events)[number]['id']

export default eventsConfig
