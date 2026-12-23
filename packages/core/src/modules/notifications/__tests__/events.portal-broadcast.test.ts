import eventsConfig from '../events'
import { NOTIFICATION_EVENTS, NOTIFICATION_SSE_EVENTS } from '../lib/events'
import {
  getDeclaredEvents,
  isBroadcastEvent,
  isPortalBroadcastEvent,
} from '@open-mercato/shared/modules/events'

describe('notification events — portal broadcast and lifecycle registry contract', () => {
  it('exposes the notifications event registry', () => {
    expect(eventsConfig.moduleId).toBe('notifications')
  })

  describe.each([
    NOTIFICATION_SSE_EVENTS.CREATED,
    NOTIFICATION_SSE_EVENTS.BATCH_CREATED,
  ])('%s', (eventId) => {
    it('is registered for authenticated portal delivery', () => {
      expect(isPortalBroadcastEvent(eventId)).toBe(true)
    })
  })

  describe.each(Object.values(NOTIFICATION_EVENTS))('%s', (eventId) => {
    it('is registered in the shared event catalog for triggers without browser SSE broadcast', () => {
      const declared = getDeclaredEvents().find((event) => event.id === eventId)
      expect(declared).toBeDefined()
      expect(declared?.module).toBe('notifications')
      expect(declared?.entity).toBe('notification')
      expect(declared?.category).toBe('lifecycle')
      expect(declared?.excludeFromTriggers).toBeUndefined()
      expect(isBroadcastEvent(eventId)).toBe(false)
      expect(isPortalBroadcastEvent(eventId)).toBe(false)
    })
  })
})
