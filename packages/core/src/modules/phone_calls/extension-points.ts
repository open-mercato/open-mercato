import {
  defineModuleExtensionPoints,
  injectionExtensionHost,
} from '@open-mercato/shared/modules/widgets/extension-points'

export const extensionPoints = defineModuleExtensionPoints({
  moduleId: 'phone_calls',
  hosts: {
    callSections: injectionExtensionHost({
      family: 'detail',
      spotId: 'detail:phone_calls.call:sections',
      supported: ['render-widget'],
      contextContract: 'phone_calls.call.detail.v1',
      dataContract: 'phone_calls.call.detail.v1',
      source: 'components/PhoneCallDetailPageClient.tsx',
    }),
  },
})

export default extensionPoints
