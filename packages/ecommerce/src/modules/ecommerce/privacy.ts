import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    ecommerce_store_channel_bindings: {
      reason: 'Storefront-to-sales-channel configuration bindings; no personal data.',
    },
    ecommerce_store_domain_bindings: {
      reason: 'Storefront domain and path-prefix routing bindings; no personal data.',
    },
    ecommerce_stores: {
      reason: 'Storefront configuration, locales, default currency, and settings; no personal data.',
    },
  },
}

export default privacy
