import { defineModuleExtensionPoints, injectionExtensionHost } from '@open-mercato/shared/modules/widgets/extension-points'

export const extensionPoints = defineModuleExtensionPoints({
  moduleId: 'calendar_sync',
  hosts: {
    providerConnect: injectionExtensionHost({
      family: 'generic',
      spotId: 'calendar_sync:providers:connect',
      supported: ['render-widget'],
      contextContract: 'calendar_sync.provider-connect.v1',
      source: 'components/CalendarConnectionsSettings.tsx',
    }),
  },
})

export default extensionPoints
