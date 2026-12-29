import type { Money } from '@open-mercato/shared/lib/money'
import type {
  LinkedReferencePool,
  LinkedReferenceSummary,
  PerfManifestBase,
  PerfSeedDatabase,
  PerfSeedDb,
  SeedScope,
  SqlRow,
  SqlValue,
  TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import type { PerfProfile, PerfTier } from './profile'

export type {
  LinkedReferencePool,
  LinkedReferenceSummary,
  PerfManifestBase,
  PerfSeedDatabase,
  PerfSeedDb,
  SeedScope,
  SqlRow,
  SqlValue,
  TableSchemaInfo,
}

export type SalesReferenceMode = 'standalone' | 'linked'

export type SalesCatalogInputFlags = {
  customers: boolean
  catalog: boolean
}

export type LinkedCustomerAddress = {
  name: string
  companyName: string | null
  addressLine1: string
  addressLine2: string | null
  city: string
  region: string
  postalCode: string
  country: string
  latitude: number | null
  longitude: number | null
}

export type LinkedCustomerRef = {
  id: string
  contactId: string | null
  kind: 'company' | 'person'
  displayName: string
  companyName: string | null
  firstName: string
  lastName: string
  primaryEmail: string
  primaryPhone: string
  billingAddress: LinkedCustomerAddress
  shippingAddress: LinkedCustomerAddress
}

export type LinkedProductRef = {
  productId: string
  variantId: string
  sku: string
  name: string
  description: string
  unitPriceMinor: number
  pricesByCurrency?: Readonly<Record<string, Money>>
  quantityUnit: string
}

export type SalesLinkedPools = {
  customers: LinkedReferencePool<LinkedCustomerRef>
  products: LinkedReferencePool<LinkedProductRef>
}

export type ChannelRef = {
  id: string
  code: string
  name: string
}

export type ShippingMethodRef = {
  id: string
  code: string
  name: string
  carrierCode: string | null
  serviceLevel: string | null
  baseRateNet: string
  baseRateGross: string
  currencyCode: string
}

export type DeliveryWindowRef = {
  id: string
  code: string
  name: string
  leadTimeDays: number | null
  cutoffTime: string | null
  timezone: string | null
}

export type PaymentMethodRef = {
  id: string
  code: string
  name: string
  providerKey: string | null
  terms: string | null
}

export type TaxRateRef = {
  id: string
  code: string
  name: string
  rate: string
  countryCode: string | null
}

export type TagRef = {
  id: string
  slug: string
  label: string
}

export type StatusEntryRef = {
  id: string
  value: string
  label: string
}

export type StatusDictionaries = {
  order: readonly StatusEntryRef[]
  orderLine: readonly StatusEntryRef[]
  shipment: readonly StatusEntryRef[]
  payment: readonly StatusEntryRef[]
}

export type SeedRefs = {
  owners: readonly string[]
  channels: readonly ChannelRef[]
  shippingMethods: readonly ShippingMethodRef[]
  deliveryWindows: readonly DeliveryWindowRef[]
  paymentMethods: readonly PaymentMethodRef[]
  taxRates: readonly TaxRateRef[]
  tags: readonly TagRef[]
  statuses: StatusDictionaries
}

export type GeneratorContext = {
  profile: PerfProfile
  tier: PerfTier
  seed: number
  anchor: Date
  scale: number
  scope: SeedScope
  orderCount: number
  quoteCount: number
  refs: SeedRefs
  referenceMode?: SalesReferenceMode
  linkedCustomers?: readonly LinkedCustomerRef[]
  linkedProducts?: readonly LinkedProductRef[]
  linkedReferences?: Record<string, LinkedReferenceSummary>
}

export const ORDER_BATCH_TABLES = [
  'sales_orders',
  'sales_order_lines',
  'sales_order_adjustments',
  'sales_shipments',
  'sales_shipment_items',
  'sales_invoices',
  'sales_invoice_lines',
  'sales_returns',
  'sales_return_lines',
  'sales_credit_memos',
  'sales_credit_memo_lines',
  'sales_payments',
  'sales_payment_allocations',
  'sales_notes',
  'sales_document_addresses',
  'sales_document_tag_assignments',
] as const

export type OrderBatchTable = (typeof ORDER_BATCH_TABLES)[number]

export const QUOTE_BATCH_TABLES = [
  'sales_quotes',
  'sales_quote_lines',
  'sales_quote_adjustments',
  'sales_notes',
  'sales_document_addresses',
  'sales_document_tag_assignments',
] as const

export type QuoteBatchTable = (typeof QUOTE_BATCH_TABLES)[number]

export const ALL_SALES_SEED_TABLES = [
  'sales_channels',
  'sales_shipping_methods',
  'sales_delivery_windows',
  'sales_payment_methods',
  'sales_tax_rates',
  'sales_document_tags',
  'sales_orders',
  'sales_order_lines',
  'sales_order_adjustments',
  'sales_quotes',
  'sales_quote_lines',
  'sales_quote_adjustments',
  'sales_shipments',
  'sales_shipment_items',
  'sales_invoices',
  'sales_invoice_lines',
  'sales_returns',
  'sales_return_lines',
  'sales_credit_memos',
  'sales_credit_memo_lines',
  'sales_payments',
  'sales_payment_allocations',
  'sales_notes',
  'sales_document_addresses',
  'sales_document_tag_assignments',
] as const

export type SalesSeedTable = (typeof ALL_SALES_SEED_TABLES)[number]

export const MANIFEST_COUNT_KEYS = [
  'channels',
  'shippingMethods',
  'deliveryWindows',
  'paymentMethods',
  'taxRates',
  'tags',
  'orders',
  'orderLines',
  'orderAdjustments',
  'quotes',
  'quoteLines',
  'quoteAdjustments',
  'shipments',
  'shipmentItems',
  'invoices',
  'invoiceLines',
  'returns',
  'returnLines',
  'creditMemos',
  'creditMemoLines',
  'payments',
  'paymentAllocations',
  'notes',
  'documentAddresses',
  'tagAssignments',
] as const

export type ManifestCountKey = (typeof MANIFEST_COUNT_KEYS)[number]
export type ManifestCounts = Record<ManifestCountKey, number>

export const TABLE_BY_MANIFEST_KEY: Record<ManifestCountKey, SalesSeedTable> = {
  channels: 'sales_channels',
  shippingMethods: 'sales_shipping_methods',
  deliveryWindows: 'sales_delivery_windows',
  paymentMethods: 'sales_payment_methods',
  taxRates: 'sales_tax_rates',
  tags: 'sales_document_tags',
  orders: 'sales_orders',
  orderLines: 'sales_order_lines',
  orderAdjustments: 'sales_order_adjustments',
  quotes: 'sales_quotes',
  quoteLines: 'sales_quote_lines',
  quoteAdjustments: 'sales_quote_adjustments',
  shipments: 'sales_shipments',
  shipmentItems: 'sales_shipment_items',
  invoices: 'sales_invoices',
  invoiceLines: 'sales_invoice_lines',
  returns: 'sales_returns',
  returnLines: 'sales_return_lines',
  creditMemos: 'sales_credit_memos',
  creditMemoLines: 'sales_credit_memo_lines',
  payments: 'sales_payments',
  paymentAllocations: 'sales_payment_allocations',
  notes: 'sales_notes',
  documentAddresses: 'sales_document_addresses',
  tagAssignments: 'sales_document_tag_assignments',
}

export function emptyManifestCounts(): ManifestCounts {
  return {
    channels: 0,
    shippingMethods: 0,
    deliveryWindows: 0,
    paymentMethods: 0,
    taxRates: 0,
    tags: 0,
    orders: 0,
    orderLines: 0,
    orderAdjustments: 0,
    quotes: 0,
    quoteLines: 0,
    quoteAdjustments: 0,
    shipments: 0,
    shipmentItems: 0,
    invoices: 0,
    invoiceLines: 0,
    returns: 0,
    returnLines: 0,
    creditMemos: 0,
    creditMemoLines: 0,
    payments: 0,
    paymentAllocations: 0,
    notes: 0,
    documentAddresses: 0,
    tagAssignments: 0,
  }
}
