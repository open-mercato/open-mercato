import { createModuleEvents } from '@open-mercato/shared/modules/events'

const events = [
  {
    id: 'content.legal_document.published',
    label: 'Legal Document Published',
    entity: 'legal_document',
    category: 'lifecycle',
    excludeFromTriggers: false,
  },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'content',
  events,
})

export const emitContentEvent = eventsConfig.emit
export type ContentEventId = (typeof events)[number]['id']

export default eventsConfig
