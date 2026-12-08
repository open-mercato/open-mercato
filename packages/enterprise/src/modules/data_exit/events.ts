import { createModuleEvents } from '@open-mercato/shared/modules/events'

export const events = [
  { id: 'data_exit.run.queued', label: 'Data exit queued', entity: 'run', category: 'lifecycle', clientBroadcast: true },
  { id: 'data_exit.run.started', label: 'Data exit started', entity: 'run', category: 'lifecycle', clientBroadcast: true },
  { id: 'data_exit.run.completed', label: 'Data exit completed', entity: 'run', category: 'lifecycle', clientBroadcast: true },
  { id: 'data_exit.run.failed', label: 'Data exit failed', entity: 'run', category: 'lifecycle', clientBroadcast: true },
  { id: 'data_exit.run.cancelled', label: 'Data exit cancelled', entity: 'run', category: 'lifecycle', clientBroadcast: true },
  { id: 'data_exit.part.downloaded', label: 'Data exit part downloaded', entity: 'part', category: 'system', excludeFromTriggers: true },
] as const

export const eventsConfig = createModuleEvents({ moduleId: 'data_exit', events })

export const emitDataExitEvent = eventsConfig.emit

export type DataExitEventId = (typeof events)[number]['id']

export default eventsConfig
