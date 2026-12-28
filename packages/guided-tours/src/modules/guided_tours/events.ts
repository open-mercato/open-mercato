import { createModuleEvents } from '@open-mercato/shared/modules/events'

const events = [
  { id: 'guided_tours.tour.started', label: 'Guided Tour Started', entity: 'tour', category: 'lifecycle' },
  { id: 'guided_tours.tour.completed', label: 'Guided Tour Completed', entity: 'tour', category: 'lifecycle' },
  { id: 'guided_tours.tour.dismissed', label: 'Guided Tour Dismissed', entity: 'tour', category: 'lifecycle' },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'guided_tours',
  events,
})

export const emitGuidedToursEvent = eventsConfig.emit

export type GuidedToursEventId = (typeof events)[number]['id']

export type GuidedTourEventPayload = {
  tourId: string
  tourVersion: number
  userId: string
  tenantId: string
  organizationId: string
  stepKey?: string | null
}

export default eventsConfig
