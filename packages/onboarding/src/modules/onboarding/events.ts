import { createModuleEvents } from '@open-mercato/shared/modules/events'

/**
 * Onboarding Module Events
 *
 * Declares internal lifecycle events emitted by the onboarding module.
 */
const events = [
  {
    id: 'onboarding.signup.blocked',
    label: 'Onboarding Signup Blocked',
    entity: 'signup',
    category: 'lifecycle',
  },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'onboarding',
  events,
})

/** Type-safe event emitter for onboarding module */
export const emitOnboardingEvent = eventsConfig.emit

/** Event IDs that can be emitted by the onboarding module */
export type OnboardingEventId = typeof events[number]['id']

export default eventsConfig
