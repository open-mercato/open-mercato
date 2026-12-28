import eventsConfig, { PREFERENCE_UPDATED_EVENT } from '../events'
import { NOTIFICATION_EVENTS, NOTIFICATION_SSE_EVENTS } from '../lib/events'
import {
  getDeclaredEvent,
  isBroadcastEvent,
  isPortalBroadcastEvent,
} from '@open-mercato/shared/modules/events'

describe('notification events — portal broadcast & trigger exclusion contract', () => {
  it('exposes the notifications event registry', () => {
    expect(eventsConfig.moduleId).toBe('notifications')
  })

  describe.each([
    NOTIFICATION_SSE_EVENTS.CREATED,
    NOTIFICATION_SSE_EVENTS.BATCH_CREATED,
  ])('%s', (eventId) => {
    it('is registered for authenticated client and portal delivery and excluded from workflow triggers', () => {
      expect(isBroadcastEvent(eventId)).toBe(true)
      expect(isPortalBroadcastEvent(eventId)).toBe(true)
      expect(getDeclaredEvent(eventId)?.excludeFromTriggers).toBe(true)
    })
  })

  it('declares internal notifications.created as excluded from triggers without SSE broadcast', () => {
    expect(getDeclaredEvent(NOTIFICATION_EVENTS.CREATED)?.excludeFromTriggers).toBe(true)
    expect(isBroadcastEvent(NOTIFICATION_EVENTS.CREATED)).toBe(false)
    expect(isPortalBroadcastEvent(NOTIFICATION_EVENTS.CREATED)).toBe(false)
  })

  it('keeps notifications.preference.updated eligible for workflow triggers', () => {
    expect(getDeclaredEvent(PREFERENCE_UPDATED_EVENT)?.excludeFromTriggers).not.toBe(true)
  })
})
