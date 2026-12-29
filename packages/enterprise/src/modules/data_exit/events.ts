import { createModuleEvents } from '@open-mercato/shared/modules/events'

export const events = [
  {
    id: 'data_exit.run.queued',
    label: 'Data exit queued',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: ['runId', 'status', 'resumed', 'tenantId', 'organizationId'],
  },
  {
    id: 'data_exit.run.started',
    label: 'Data exit started',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: ['runId', 'status', 'resumed', 'tenantId', 'organizationId'],
  },
  {
    id: 'data_exit.run.completed',
    label: 'Data exit completed',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: ['runId', 'status', 'totals', 'tenantId', 'organizationId'],
  },
  {
    id: 'data_exit.run.failed',
    label: 'Data exit failed',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: ['runId', 'status', 'totals', 'tenantId', 'organizationId'],
  },
  {
    id: 'data_exit.run.cancelled',
    label: 'Data exit cancelled',
    entity: 'run',
    category: 'lifecycle',
    clientBroadcast: true,
    clientPayloadFields: ['runId', 'status', 'totals', 'tenantId', 'organizationId'],
  },
  { id: 'data_exit.part.downloaded', label: 'Data exit part downloaded', entity: 'part', category: 'system', excludeFromTriggers: true },
  {
    id: 'data_exit.subject_erasure.requested',
    label: 'GDPR subject erasure requested',
    entity: 'subject_erasure',
    category: 'lifecycle',
    persistent: true,
    clientBroadcast: true,
    clientPayloadFields: ['runId', 'status', 'subjectCount', 'tenantId', 'organizationId'],
  },
  {
    id: 'data_exit.subject_erasure.completed',
    label: 'GDPR subject erasure completed',
    entity: 'subject_erasure',
    category: 'lifecycle',
    persistent: true,
    clientBroadcast: true,
    clientPayloadFields: ['runId', 'status', 'deleted', 'anonymized', 'retained', 'tenantId', 'organizationId'],
  },
  {
    id: 'data_exit.subject_erasure.incomplete',
    label: 'GDPR subject erasure incomplete',
    entity: 'subject_erasure',
    category: 'lifecycle',
    persistent: true,
    clientBroadcast: true,
    clientPayloadFields: ['runId', 'status', 'deleted', 'anonymized', 'retained', 'incompleteCount', 'tenantId', 'organizationId'],
  },
] as const

export const eventsConfig = createModuleEvents({ moduleId: 'data_exit', events })

export const emitDataExitEvent = eventsConfig.emit

export type DataExitEventId = (typeof events)[number]['id']

export default eventsConfig
