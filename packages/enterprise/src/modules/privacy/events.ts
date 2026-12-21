import { createModuleEvents } from '@open-mercato/shared/modules/events'

const events = [
  { id: 'privacy.request.received', label: 'Privacy Request Received', entity: 'request', category: 'lifecycle', clientBroadcast: true },
  { id: 'privacy.request.verified', label: 'Privacy Request Verified', entity: 'request', category: 'lifecycle', clientBroadcast: true },
  { id: 'privacy.request.action_confirmed', label: 'Privacy Request Action Confirmed', entity: 'request', category: 'lifecycle', clientBroadcast: true },
  { id: 'privacy.request.dispatched', label: 'Privacy Request Action Dispatched', entity: 'request', category: 'lifecycle', clientBroadcast: true },
  { id: 'privacy.request.closed', label: 'Privacy Request Closed', entity: 'request', category: 'lifecycle', clientBroadcast: true },
  { id: 'privacy.retention_settings.updated', label: 'Privacy Retention Settings Updated', entity: 'retention_settings', category: 'lifecycle', clientBroadcast: true },
  { id: 'privacy.retention.schedule_registered', label: 'Privacy Retention Schedule Registered', entity: 'retention_schedule', category: 'lifecycle', clientBroadcast: false },
  { id: 'privacy.retention.queued', label: 'Privacy Retention Operation Queued', entity: 'retention_operation', category: 'lifecycle', clientBroadcast: false },
  { id: 'privacy.retention.completed', label: 'Privacy Retention Operation Completed', entity: 'retention_operation', category: 'lifecycle', clientBroadcast: false },
  { id: 'privacy.retention.incomplete', label: 'Privacy Retention Operation Incomplete', entity: 'retention_operation', category: 'lifecycle', clientBroadcast: false },
  { id: 'privacy.tenant_purge.queued', label: 'Privacy Tenant Purge Queued', entity: 'tenant_purge_operation', category: 'lifecycle', clientBroadcast: false },
  { id: 'privacy.tenant_purge.completed', label: 'Privacy Tenant Purge Completed', entity: 'tenant_purge_operation', category: 'lifecycle', clientBroadcast: false },
  { id: 'privacy.tenant_purge.incomplete', label: 'Privacy Tenant Purge Incomplete', entity: 'tenant_purge_operation', category: 'lifecycle', clientBroadcast: false },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'privacy',
  events,
})

export const emitPrivacyEvent = eventsConfig.emit
export type PrivacyEventId = (typeof events)[number]['id']

export default eventsConfig
