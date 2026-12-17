import type { MessageObjectTypeDefinition } from '@open-mercato/shared/modules/messages/types'
import clientMessageObjectTypes from './message-objects.client'

type PreviewLoader = NonNullable<MessageObjectTypeDefinition['loadPreview']>

<<<<<<< HEAD
export const messageObjectTypes: MessageObjectTypeDefinition[] = [
  {
    module: 'currencies',
    entityType: 'currency',
    messageTypes: objectMessageTypes,
    entityId: 'currencies:currency',
    optionLabelField: 'name',
    optionSubtitleField: 'code',
    labelKey: 'currencies.messageObjects.currency.title',
    icon: 'coins',
    PreviewComponent: MessageObjectPreview,
    DetailComponent: MessageObjectDetail,
    actions: [
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/currencies/{entityId}',
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return {
          title: 'Currency',
          subtitle: entityId,
          metadata: { id: entityId },
        }
      }
      const { loadCurrencyPreview } = await import('./lib/messageObjectPreviews')
      return loadCurrencyPreview(entityId, ctx)
    },
=======
const previewLoaders: Record<string, PreviewLoader | undefined> = {
  currency: async (entityId, ctx) => {
    const { loadCurrencyPreview } = await import('./lib/messageObjectPreviews')
    return loadCurrencyPreview(entityId, ctx)
>>>>>>> cd1839689d (fix(core,ai,comms): group 13 communications, AI assistant, workflows, and platform bug fixes (#12773))
  },
}

export const messageObjectTypes: MessageObjectTypeDefinition[] = clientMessageObjectTypes.map((type) => {
  const loadServerPreview = previewLoaders[type.entityType]
  if (!loadServerPreview) return type
  return {
    ...type,
    loadPreview: (entityId, ctx) => {
      if (typeof window !== 'undefined' && type.loadPreview) return type.loadPreview(entityId, ctx)
      return loadServerPreview(entityId, ctx)
    },
  }
})

export default messageObjectTypes
