import type { MessageObjectTypeDefinition } from '@open-mercato/shared/modules/messages/types'
import clientMessageObjectTypes from './message-objects.client'

type PreviewLoader = NonNullable<MessageObjectTypeDefinition['loadPreview']>

<<<<<<< HEAD
export const messageObjectTypes: MessageObjectTypeDefinition[] = [
  {
    module: 'customers',
    entityType: 'person',
    messageTypes: objectMessageTypes,
    entityId: 'customers:customer_person_profile',
    optionLabelField: 'name',
    optionSubtitleField: 'email',
    labelKey: 'customers.people.list.title',
    icon: 'user-round',
    PreviewComponent: MessageObjectPreview,
    DetailComponent: MessageObjectDetail,
    actions: [
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/customers/people/{entityId}',
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return { title: 'Person', subtitle: entityId }
      }
      const { loadCustomerPersonPreview } = await import('./lib/messageObjectPreviews')
      return loadCustomerPersonPreview(entityId, ctx)
    },
  },
  {
    module: 'customers',
    entityType: 'company',
    messageTypes: objectMessageTypes,
    entityId: 'customers:customer_company_profile',
    optionLabelField: 'name',
    optionSubtitleField: 'taxId',
    labelKey: 'customers.companies.list.title',
    icon: 'building2',
    PreviewComponent: MessageObjectPreview,
    DetailComponent: MessageObjectDetail,
    actions: [
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/customers/companies/{entityId}',
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return { title: 'Company', subtitle: entityId }
      }
      const { loadCustomerCompanyPreview } = await import('./lib/messageObjectPreviews')
      return loadCustomerCompanyPreview(entityId, ctx)
    },
  },
  {
    module: 'customers',
    entityType: 'deal',
    messageTypes: objectMessageTypes,
    entityId: 'customers:customer_deal',
    optionLabelField: 'title',
    optionSubtitleField: 'status',
    labelKey: 'customers.deals.list.title',
    icon: 'briefcase-business',
    PreviewComponent: MessageObjectPreview,
    DetailComponent: MessageObjectDetail,
    actions: [
      {
        id: 'view',
        labelKey: 'common.view',
        variant: 'outline',
        href: '/backend/customers/deals/{entityId}',
      },
    ],
    loadPreview: async (entityId, ctx) => {
      if (typeof window !== 'undefined') {
        return { title: 'Deal', subtitle: entityId }
      }
      const { loadCustomerDealPreview } = await import('./lib/messageObjectPreviews')
      return loadCustomerDealPreview(entityId, ctx)
    },
=======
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
