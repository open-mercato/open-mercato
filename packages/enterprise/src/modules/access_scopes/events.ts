import { createModuleEvents } from '@open-mercato/shared/modules/events'

const events = [
  { id: 'access_scopes.grant.created', label: 'Access Scope Grant Created', entity: 'grant', category: 'crud' },
  { id: 'access_scopes.grant.updated', label: 'Access Scope Grant Updated', entity: 'grant', category: 'crud' },
  { id: 'access_scopes.grant.deleted', label: 'Access Scope Grant Deleted', entity: 'grant', category: 'crud' },
  { id: 'access_scopes.visibility_policy.updated', label: 'Visibility Policy Updated', entity: 'visibility_policy', category: 'crud' },
  { id: 'access_scopes.field_policy.updated', label: 'Field Policy Updated', entity: 'field_policy', category: 'crud' },
  { id: 'access_scopes.record_assignment.created', label: 'Record Assignment Created', entity: 'record_assignment', category: 'crud' },
  { id: 'access_scopes.record_assignment.deleted', label: 'Record Assignment Deleted', entity: 'record_assignment', category: 'crud' },
  { id: 'access_scopes.record_share.created', label: 'Record Share Created', entity: 'record_share', category: 'crud' },
  { id: 'access_scopes.record_share.updated', label: 'Record Share Updated', entity: 'record_share', category: 'crud' },
  { id: 'access_scopes.record_share.deleted', label: 'Record Share Deleted', entity: 'record_share', category: 'crud' },
  { id: 'access_scopes.reporting_line.updated', label: 'Reporting Line Updated', entity: 'reporting_line', category: 'crud' },
  { id: 'access_scopes.field.revealed', label: 'Protected Field Revealed', entity: 'field', category: 'lifecycle' },
  { id: 'access_scopes.access.denied', label: 'Access Denied', entity: 'access', category: 'lifecycle' },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'access_scopes',
  events,
})

export const emitAccessScopesEvent = eventsConfig.emit

export type AccessScopesEventId = typeof events[number]['id']

export default eventsConfig
