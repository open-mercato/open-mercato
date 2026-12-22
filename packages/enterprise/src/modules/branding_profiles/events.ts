import { createModuleEvents } from '@open-mercato/shared/modules/events'

const events = [
  {
    id: 'branding_profiles.profile.saved',
    label: 'Branding Profile Saved',
    entity: 'profile',
    category: 'crud',
    clientBroadcast: true,
  },
  {
    id: 'branding_profiles.profile.reset',
    label: 'Branding Profile Reset',
    entity: 'profile',
    category: 'crud',
    clientBroadcast: true,
  },
] as const

export const eventsConfig = createModuleEvents({
  moduleId: 'branding_profiles',
  events,
})

export const emitBrandingProfilesEvent = eventsConfig.emit

export type BrandingProfilesEventId = typeof events[number]['id']

export default eventsConfig
