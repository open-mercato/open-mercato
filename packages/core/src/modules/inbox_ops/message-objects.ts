import type { MessageObjectTypeDefinition } from '@open-mercato/shared/modules/messages/types'
import clientMessageObjectTypes from './message-objects.client'

<<<<<<< HEAD
export const messageObjectTypes: MessageObjectTypeDefinition[] = [
  {
    module: 'inbox_ops',
    entityType: 'inbox_email',
    messageTypes: ['inbox_ops.email', 'inbox_ops.reply'],
    labelKey: 'inbox_ops.title',
    icon: 'mail-open',
    PreviewComponent: InboxEmailPreview,
    actions: [
      {
        id: 'view',
        labelKey: 'inbox_ops.view_in_messages',
        variant: 'outline',
        href: '/backend/inbox-ops',
      },
    ],
    loadPreview: async (entityId, ctx) => {
      try {
        if (typeof window !== 'undefined') {
          return { title: 'Inbox Email', subtitle: entityId }
        }
        const { loadInboxEmailPreview } = await import('./lib/messageObjectPreviews')
        return loadInboxEmailPreview(entityId, ctx)
      } catch {
        return { title: 'Inbox Email', subtitle: entityId }
      }
    },
=======
type PreviewLoader = NonNullable<MessageObjectTypeDefinition['loadPreview']>

const previewLoaders: Record<string, PreviewLoader | undefined> = {
  inbox_email: async (entityId, ctx) => {
    try {
      const { loadInboxEmailPreview } = await import('./lib/messageObjectPreviews')
      return loadInboxEmailPreview(entityId, ctx)
    } catch {
      return { title: 'Inbox Email', subtitle: entityId }
    }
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
