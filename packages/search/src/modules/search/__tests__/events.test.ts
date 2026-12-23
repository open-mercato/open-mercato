import eventsConfig from '../events'
import {
  getDeclaredEvents,
  isBroadcastEvent,
  isPortalBroadcastEvent,
} from '@open-mercato/shared/modules/events'

describe('search events — shared event catalog contract', () => {
  it('exposes the search event registry', () => {
    expect(eventsConfig.moduleId).toBe('search')
  })

  describe.each(['search.index_record', 'search.delete_record'] as const)('%s', (eventId) => {
    it('is registered in the shared event catalog without browser SSE broadcast', () => {
      const declared = getDeclaredEvents().find((event) => event.id === eventId)
      expect(declared).toBeDefined()
      expect(declared?.module).toBe('search')
      expect(declared?.category).toBe('lifecycle')
      expect(declared?.excludeFromTriggers).toBeUndefined()
      expect(isBroadcastEvent(eventId)).toBe(false)
      expect(isPortalBroadcastEvent(eventId)).toBe(false)
    })
  })
})
