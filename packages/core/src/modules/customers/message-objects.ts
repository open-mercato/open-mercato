import type { MessageObjectTypeDefinition } from '@open-mercato/shared/modules/messages/types'
import clientMessageObjectTypes from './message-objects.client'

type PreviewLoader = NonNullable<MessageObjectTypeDefinition['loadPreview']>
type AuthorizedPreviewLoader = NonNullable<MessageObjectTypeDefinition['loadAuthorizedPreview']>

const previewLoaders: Record<string, PreviewLoader | undefined> = {
  person: async (entityId, ctx) => {
    const { loadCustomerPersonPreview } = await import('./lib/messageObjectPreviews')
    return loadCustomerPersonPreview(entityId, ctx)
  },
  company: async (entityId, ctx) => {
    const { loadCustomerCompanyPreview } = await import('./lib/messageObjectPreviews')
    return loadCustomerCompanyPreview(entityId, ctx)
  },
  deal: async (entityId, ctx) => {
    const { loadCustomerDealPreview } = await import('./lib/messageObjectPreviews')
    return loadCustomerDealPreview(entityId, ctx)
  },
}

const authorizedPreviewLoaders: Record<string, AuthorizedPreviewLoader | undefined> = {
  deal: async (entityId, ctx) => {
    const { loadAuthorizedCustomerDealPreview } = await import('./lib/messageObjectPreviews')
    return loadAuthorizedCustomerDealPreview(entityId, ctx)
  },
}

export const messageObjectTypes: MessageObjectTypeDefinition[] = clientMessageObjectTypes.map((type) => {
  const loadServerPreview = previewLoaders[type.entityType]
  const loadAuthorizedPreview = authorizedPreviewLoaders[type.entityType]
  if (!loadServerPreview && !loadAuthorizedPreview) return type
  return {
    ...type,
    ...(loadServerPreview
      ? {
        loadPreview: (entityId, ctx) => {
          if (typeof window !== 'undefined' && type.loadPreview) return type.loadPreview(entityId, ctx)
          return loadServerPreview(entityId, ctx)
        },
      }
      : {}),
    ...(loadAuthorizedPreview ? { loadAuthorizedPreview } : {}),
  }
})

export default messageObjectTypes
