import {
  PERF_TIERS,
  type PerfTier,
  type SeedScope,
  type SqlRow,
  type SqlValue,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import type { CatalogPriceDisplayMode, CatalogProductType } from '@open-mercato/core/modules/catalog/data/types'
import type { PerfProfile, ProductBucket } from './profile'

export { PERF_TIERS, type PerfTier, type SeedScope, type SqlRow, type SqlValue, type TableSchemaInfo }

export type CategoryRef = {
  id: string
  name: string
  slug: string
  parentId: string | null
  rootId: string
  depth: number
  treePath: string
  ancestorIds: string[]
  childIds: string[]
  descendantIds: string[]
}

export type TagRef = {
  id: string
  slug: string
  label: string
}

export type PriceKindRef = {
  id: string
  code: string
  title: string
  currencyCode: string
  displayMode: CatalogPriceDisplayMode
  isPromotion: boolean
  kind: 'regular' | 'tier' | 'promotion'
  taxRate: string
  minQuantity: number
  priceMultiplier: number
}

export type OptionSchemaRef = {
  id: string
  code: string
  name: string
  options: Array<{ code: string; choices: string[] }>
}

export type SeedRefs = {
  categories: CategoryRef[]
  rootCategoryIds: string[]
  leafCategoryIds: string[]
  tags: TagRef[]
  priceKinds: PriceKindRef[]
  optionSchemas: OptionSchemaRef[]
  channelIds: string[]
}

export type GeneratorContext = {
  profile: PerfProfile
  tier: PerfTier
  seed: number
  anchor: Date
  scale: number
  scope: SeedScope
  productCount: number
  serviceCount: number
  refs: SeedRefs
}

export type ProductPlan = {
  index: number
  id: string
  bucket: ProductBucket
  productType: CatalogProductType
  isConfigurable: boolean
  brand: string
  adjective: string
  noun: string
  series: string
  title: string
  subtitle: string
  sku: string
  handle: string
  uniqueToken: string | null
  variantCount: number
  offerCount: number
  optionSchemaIndex: number | null
  defaultUnit: string
  unitFamilyIndex: number
  primaryCurrencyCode: string
  createdAt: Date
  updatedAt: Date
  isRecent: boolean
}

export const PRODUCT_BATCH_TABLES = [
  'catalog_products',
  'catalog_product_variants',
  'catalog_product_offers',
  'catalog_product_category_assignments',
  'catalog_product_tag_assignments',
  'catalog_product_unit_conversions',
  'catalog_product_variant_prices',
  'catalog_price_history_entries',
] as const

export type ProductBatchTable = (typeof PRODUCT_BATCH_TABLES)[number]

export type ProductTableRows = Record<ProductBatchTable, SqlRow[]>

export type ProductBundle = {
  plan: ProductPlan
  rows: ProductTableRows
}

export const ALL_CATALOG_SEED_TABLES = [
  'catalog_product_option_schemas',
  'catalog_product_categories',
  'catalog_product_tags',
  'catalog_price_kinds',
  ...PRODUCT_BATCH_TABLES,
  'catalog_services',
] as const

export type CatalogSeedTable = (typeof ALL_CATALOG_SEED_TABLES)[number]

export const MANIFEST_COUNT_KEYS = [
  'products',
  'variants',
  'prices',
  'priceHistory',
  'categories',
  'categoryAssignments',
  'tags',
  'tagAssignments',
  'optionSchemas',
  'offers',
  'services',
  'unitConversions',
] as const

export type ManifestCountKey = (typeof MANIFEST_COUNT_KEYS)[number]
export type ManifestCounts = Record<ManifestCountKey, number>

export const MANIFEST_TABLE_BY_KEY: Record<ManifestCountKey, CatalogSeedTable> = {
  products: 'catalog_products',
  variants: 'catalog_product_variants',
  prices: 'catalog_product_variant_prices',
  priceHistory: 'catalog_price_history_entries',
  categories: 'catalog_product_categories',
  categoryAssignments: 'catalog_product_category_assignments',
  tags: 'catalog_product_tags',
  tagAssignments: 'catalog_product_tag_assignments',
  optionSchemas: 'catalog_product_option_schemas',
  offers: 'catalog_product_offers',
  services: 'catalog_services',
  unitConversions: 'catalog_product_unit_conversions',
}

export function emptyProductTableRows(): ProductTableRows {
  return {
    catalog_products: [],
    catalog_product_variants: [],
    catalog_product_offers: [],
    catalog_product_category_assignments: [],
    catalog_product_tag_assignments: [],
    catalog_product_unit_conversions: [],
    catalog_product_variant_prices: [],
    catalog_price_history_entries: [],
  }
}

export function emptyManifestCounts(): ManifestCounts {
  return {
    products: 0,
    variants: 0,
    prices: 0,
    priceHistory: 0,
    categories: 0,
    categoryAssignments: 0,
    tags: 0,
    tagAssignments: 0,
    optionSchemas: 0,
    offers: 0,
    services: 0,
    unitConversions: 0,
  }
}
