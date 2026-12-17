import { createModuleEvents } from '@open-mercato/shared/modules/events'

const events = [
  { id: 'privacy.request.received', label: 'Privacy Request Received', entity: 'request', category: 'lifecycle', clientBroadcast: true },
  { id: 'privacy.request.verified', label: 'Privacy Request Verified', entity: 'request', category: 'lifecycle', clientBroadcast: true },
  { id: 'privacy.request.action_confirmed', label: 'Privacy Request Action Confirmed', entity: 'request', category: 'lifecycle', clientBroadcast: true },
  { id: 'privacy.request.dispatched', label: 'Privacy Request Action Dispatched', entity: 'request', category: 'lifecycle', clientBroadcast: true },
  { id: 'privacy.request.closed', label: 'Privacy Request Closed', entity: 'request', category: 'lifecycle', clientBroadcast: true },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'privacy',
  events,
})

export const emitPrivacyEvent = eventsConfig.emit
export type PrivacyEventId = (typeof events)[number]['id']

export default eventsConfig
