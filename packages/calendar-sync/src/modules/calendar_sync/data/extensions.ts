import type { EntityExtension } from '@open-mercato/shared/modules/entities'

const entityExtensions: EntityExtension[] = [
  {
    base: 'calendar_sync:calendar_connection',
    extension: 'communication_channels:communication_channel',
    join: { baseKey: 'channel_id', extensionKey: 'id' },
    cardinality: 'many-to-one',
    description: 'Links a CalendarConnection to its backing CommunicationChannel',
  },
  {
    base: 'calendar_sync:calendar_channel_setup',
    extension: 'communication_channels:communication_channel',
    join: { baseKey: 'channel_id', extensionKey: 'id' },
    cardinality: 'one-to-one',
    description: 'Links a pending CalendarChannelSetup to its backing CommunicationChannel',
  },
  {
    base: 'calendar_sync:calendar_event_link',
    extension: 'customers:customer_interaction',
    join: { baseKey: 'interaction_id', extensionKey: 'id' },
    cardinality: 'many-to-one',
    description: 'Links a synced CalendarEventLink to a CustomerInteraction (FK id only, soft-optional)',
  },
  {
    base: 'calendar_sync:calendar_interaction_status',
    extension: 'customers:customer_interaction',
    join: { baseKey: 'interaction_id', extensionKey: 'id' },
    cardinality: 'one-to-one',
    description: 'Links interaction-level calendar cancel/restore status to a CustomerInteraction (FK id only)',
  },
]

export const extensions = entityExtensions
export default entityExtensions
