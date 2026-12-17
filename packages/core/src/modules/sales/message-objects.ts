import type { MessageObjectTypeDefinition } from '@open-mercato/shared/modules/messages/types'
import clientMessageObjectTypes from './message-objects.client'

type PreviewLoader = NonNullable<MessageObjectTypeDefinition['loadPreview']>

<<<<<<< HEAD
export const messageObjectTypes: MessageObjectTypeDefinition[] = [
  {
    module: 'sales',
    entityType: 'order',
    messageTypes: objectMessageTypes,
    entityId: 'sales:sales_order',
    optionLabelField: 'number',
    optionSubtitleField: 'status',
    labelKey: 'sales.documents.detail.order',
    icon: 'receipt-text',
    PreviewComponent: SalesDocumentMessagePreview,
    DetailComponent: SalesDocumentMessageDetail,
    actions: [
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/sales/orders/{entityId}',
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return {
          title: 'Sales order',
          subtitle: entityId,
        }
      }
      const { loadSalesOrderPreview } = await import('./lib/messageObjectPreviews')
      return loadSalesOrderPreview(entityId, ctx)
    },
  },
  {
    module: 'sales',
    entityType: 'quote',
    messageTypes: objectMessageTypes,
    entityId: 'sales:sales_quote',
    optionLabelField: 'number',
    optionSubtitleField: 'status',
    labelKey: 'sales.documents.detail.quote',
    icon: 'file-text',
    PreviewComponent: SalesDocumentMessagePreview,
    DetailComponent: SalesDocumentMessageDetail,
    actions: [
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/sales/quotes/{entityId}',
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return {
          title: 'Sales quote',
          subtitle: entityId,
        }
      }
      const { loadSalesQuotePreview } = await import('./lib/messageObjectPreviews')
      return loadSalesQuotePreview(entityId, ctx)
    },
  },
  {
    module: 'sales',
    entityType: 'channel',
    messageTypes: objectMessageTypes,
    entityId: 'sales:sales_channel',
    optionLabelField: 'name',
    optionSubtitleField: 'status',
    labelKey: 'sales.messageObjects.channel.title',
    icon: 'store',
    PreviewComponent: MessageObjectPreview,
    DetailComponent: MessageObjectDetail,
    actions: [
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/sales/channels/{entityId}/edit',
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return { title: 'Sales channel', subtitle: entityId }
      }
      const { loadSalesChannelPreview } = await import('./lib/messageObjectPreviews')
      return loadSalesChannelPreview(entityId, ctx)
    },
=======
const previewLoaders: Record<string, PreviewLoader | undefined> = {
  order: async (entityId, ctx) => {
    const { loadSalesOrderPreview } = await import('./lib/messageObjectPreviews')
    return loadSalesOrderPreview(entityId, ctx)
  },
  quote: async (entityId, ctx) => {
    const { loadSalesQuotePreview } = await import('./lib/messageObjectPreviews')
    return loadSalesQuotePreview(entityId, ctx)
  },
  channel: async (entityId, ctx) => {
    const { loadSalesChannelPreview } = await import('./lib/messageObjectPreviews')
    return loadSalesChannelPreview(entityId, ctx)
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
