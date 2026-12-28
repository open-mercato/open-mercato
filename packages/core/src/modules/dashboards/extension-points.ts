import { defineModuleExtensionPoints, injectionExtensionHost } from '@open-mercato/shared/modules/widgets/extension-points'

export const extensionPoints = defineModuleExtensionPoints({
  moduleId: 'dashboards',
  hosts: {
    briefWatch: injectionExtensionHost({
      family: 'dashboard',
      spotId: 'dashboards.brief:watch',
      supported: ['render-widget'],
      contextContract: 'dashboards.brief.watch.v1',
      source: 'widgets/dashboard/brief/widget.client.tsx',
    }),
  },
})
