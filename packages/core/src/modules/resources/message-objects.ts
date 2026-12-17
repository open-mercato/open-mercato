import type { MessageObjectTypeDefinition } from '@open-mercato/shared/modules/messages/types'
import clientMessageObjectTypes from './message-objects.client'

type PreviewLoader = NonNullable<MessageObjectTypeDefinition['loadPreview']>

<<<<<<< HEAD
export const messageObjectTypes: MessageObjectTypeDefinition[] = [
  {
    module: 'resources',
    entityType: 'resource',
    messageTypes: objectMessageTypes,
    entityId: 'resources:resources_resource',
    optionLabelField: 'name',
    optionSubtitleField: 'description',
    labelKey: 'resources.messageObjects.resource.title',
    icon: 'package',
    PreviewComponent: MessageObjectPreview,
    DetailComponent: MessageObjectDetail,
    actions: [
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/resources/resources/{entityId}',
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return { title: 'Resource', subtitle: entityId }
      }
      const { loadResourcePreview } = await import('./lib/messageObjectPreviews')
      return loadResourcePreview(entityId, ctx)
    },
=======
const previewLoaders: Record<string, PreviewLoader | undefined> = {
  resource: async (entityId, ctx) => {
    const { loadResourcePreview } = await import('./lib/messageObjectPreviews')
    return loadResourcePreview(entityId, ctx)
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
