import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [{
    id: 'catalog.staff_attribution',
    retentionPolicy: {
      mode: 'controller_managed',
      reason: 'Category suggestions follow catalog review needs and can have actor attribution anonymized.',
    },
    subjectKinds: ['auth:user'],
    identifierKinds: ['user_id'],
    tables: ['catalog_product_category_suggestions'],
    handler: 'catalogActorPrivacyHandler',
    eraseMode: 'anonymize',
    erasePhase: 'dependant',
    eraseOrder: 60,
    supportedEraseModes: ['anonymize', 'hard_delete'],
    capabilities: ['erase', 'retention'],
  }],
  exemptTables: {
    catalog_price_history_entries: {
      reason: 'Product and variant pricing history ledger for catalog offers and channels; no direct subject personal data.',
    },
    catalog_price_kinds: {
      reason: 'Catalog price-kind definitions and display configuration; no personal data.',
    },
    catalog_product_categories: {
      reason: 'Product taxonomy category hierarchy and metadata; no personal data.',
    },
    catalog_product_category_assignments: {
      reason: 'Product-to-category taxonomy assignments; no personal data.',
    },
    catalog_product_offers: {
      reason: 'Sales-channel catalog offer listings and descriptions; no personal data.',
    },
    catalog_product_option_schemas: {
      reason: 'Reusable product option schema definitions; no personal data.',
    },
    catalog_product_tag_assignments: {
      reason: 'Product-to-tag taxonomy assignments; no personal data.',
    },
    catalog_product_tags: {
      reason: 'Catalog product tag definitions; no personal data.',
    },
    catalog_product_unit_conversions: {
      reason: 'Product unit-of-measure conversion factors; no personal data.',
    },
    catalog_product_variant_prices: {
      reason: 'Catalog variant pricing rules and tiers (opaque optional customer/user scope ID references only); no direct subject personal data.',
    },
    catalog_product_variant_relations: {
      reason: 'Product variant composition and relation definitions; no personal data.',
    },
    catalog_product_variants: {
      reason: 'Catalog product variant definitions, SKUs, barcodes, and attributes; no personal data.',
    },
    catalog_products: {
      reason: 'Catalog product master data, compliance attributes, and descriptions; no personal data.',
    },
    catalog_service_media: {
      reason: 'Catalog service media asset links and display metadata; no personal data.',
    },
    catalog_service_work_requirements: {
      reason: 'Catalog service work and resource allocation templates; no personal data.',
    },
    catalog_services: {
      reason: 'Catalog service definitions, pricing defaults, and descriptions; no personal data.',
    },
  },
}

export default privacy
