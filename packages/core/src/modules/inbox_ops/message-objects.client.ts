import type { MessageObjectTypeDefinition } from '@open-mercato/shared/modules/messages/types'
import { InboxEmailPreview } from './components/messages/InboxEmailPreview'

export const messageObjectTypes: MessageObjectTypeDefinition[] = [
  {
    module: 'inbox_ops',
    entityType: 'inbox_email',
    previewRequiredFeatures: ['inbox_ops.proposals.view'],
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
<<<<<<< HEAD:packages/core/src/modules/inbox_ops/message-objects.client.ts
    loadPreview: async (entityId) => {
      return { title: 'Inbox Email', subtitle: entityId }
=======
    loadAuthorizedPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') return { title: 'Inbox Email', subtitle: entityId }
      const { loadInboxEmailPreview } = await import('./lib/messageObjectPreviews')
      return loadInboxEmailPreview(entityId, ctx, ctx.container.resolve('em'))
    },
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
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415)):packages/inbox-ops/src/modules/inbox_ops/message-objects.ts
    },
  },
]

export default messageObjectTypes
