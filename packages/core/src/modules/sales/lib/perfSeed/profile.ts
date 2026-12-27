export const PERF_TIERS = ['XS', 'S', 'M', 'L'] as const
export type PerfTier = (typeof PERF_TIERS)[number]

export const PERF_PROFILE_IDS = ['perf-v1'] as const
export type PerfProfileId = (typeof PERF_PROFILE_IDS)[number]

export type DocumentBucket = 'light' | 'medium' | 'heavy' | 'extreme'

export type BucketSpec = {
  name: DocumentBucket
  share: number
  minLines: number
  maxLines: number
  minNotes: number
  maxNotes: number
}

export type CurrencySpec = {
  code: 'USD' | 'EUR' | 'PLN'
  weight: number
  decimalPlaces: number
  defaultTaxCode: string
  defaultShippingCode: string
}

export type PerfChannelSeed = {
  code: string
  name: string
  description: string
  status: string
  websiteUrl: string
  contactEmail: string
  contactPhone: string
  addressLine1: string
  city: string
  region: string
  postalCode: string
  country: string
}

export type PerfShippingMethodSeed = {
  code: string
  name: string
  description: string
  carrierCode: string
  providerKey: string
  serviceLevel: string
  estimatedTransitDays: number
  baseRateNet: string
  baseRateGross: string
  currencyCode: 'USD' | 'EUR' | 'PLN'
}

export type PerfDeliveryWindowSeed = {
  code: string
  name: string
  description: string
  leadTimeDays: number
  cutoffTime: string
  timezone: string
}

export type PerfPaymentMethodSeed = {
  code: string
  name: string
  description: string
  providerKey: string
  terms: string
}

export type PerfTaxRateSeed = {
  code: string
  name: string
  rate: string
  countryCode: string
  priority: number
  isDefault: boolean
}

export type PerfProfile = {
  id: PerfProfileId
  tiers: Record<PerfTier, number>
  quoteRatio: number
  orderBuckets: readonly BucketSpec[]
  quoteBuckets: readonly BucketSpec[]
  currencies: readonly CurrencySpec[]
  channels: readonly PerfChannelSeed[]
  shippingMethods: readonly PerfShippingMethodSeed[]
  deliveryWindows: readonly PerfDeliveryWindowSeed[]
  paymentMethods: readonly PerfPaymentMethodSeed[]
  taxRates: readonly PerfTaxRateSeed[]
  tagCount: number
  minTagsPerDocument: number
  maxTagsPerDocument: number
  syntheticCustomerCount: number
  syntheticProductCount: number
  hotOrderCount: number
  hotQuoteCount: number
  recentWindowDays: number
  historyDays: number
  catalogArrayCap: number
  shippingAdjustmentShare: number
  discountAdjustmentShare: number
  surchargeAdjustmentShare: number
  invoiceEligibleShare: number
  returnEligibleShare: number
  creditMemoEligibleShare: number
  convertedQuoteShare: number
}

export const PERF_CHANNELS: readonly PerfChannelSeed[] = [
  {
    code: 'perf-web-us',
    name: 'North America Storefront',
    description: 'Primary direct-to-consumer storefront serving US orders.',
    status: 'active',
    websiteUrl: 'https://us.store.perf.local',
    contactEmail: 'orders-us@perf.local',
    contactPhone: '+1-206-555-0140',
    addressLine1: '1200 Westlake Ave N',
    city: 'Seattle',
    region: 'WA',
    postalCode: '98109',
    country: 'US',
  },
  {
    code: 'perf-web-eu',
    name: 'Europe Storefront',
    description: 'Multi-currency European direct storefront.',
    status: 'active',
    websiteUrl: 'https://eu.store.perf.local',
    contactEmail: 'orders-eu@perf.local',
    contactPhone: '+49-30-555-0190',
    addressLine1: 'Friedrichstrasse 114',
    city: 'Berlin',
    region: 'BE',
    postalCode: '10117',
    country: 'DE',
  },
  {
    code: 'perf-b2b-portal',
    name: 'B2B Wholesale Portal',
    description: 'Contract and recurring wholesale orders.',
    status: 'active',
    websiteUrl: 'https://b2b.perf.local',
    contactEmail: 'wholesale@perf.local',
    contactPhone: '+48-22-555-0180',
    addressLine1: 'ul. Mokotowska 49',
    city: 'Warsaw',
    region: 'MZ',
    postalCode: '00-542',
    country: 'PL',
  },
  {
    code: 'perf-pos-flagship',
    name: 'Flagship Retail POS',
    description: 'In-store point-of-sale checkout terminal channel.',
    status: 'active',
    websiteUrl: 'https://retail.perf.local',
    contactEmail: 'flagship@perf.local',
    contactPhone: '+1-212-555-0175',
    addressLine1: '450 Broadway',
    city: 'New York',
    region: 'NY',
    postalCode: '10013',
    country: 'US',
  },
  {
    code: 'perf-marketplace',
    name: 'Partner Marketplace',
    description: 'Syndicated third-party marketplace orders.',
    status: 'active',
    websiteUrl: 'https://marketplace.perf.local',
    contactEmail: 'marketplace@perf.local',
    contactPhone: '+31-20-555-0132',
    addressLine1: 'Herengracht 420',
    city: 'Amsterdam',
    region: 'NH',
    postalCode: '1017 BZ',
    country: 'NL',
  },
  {
    code: 'perf-field-sales',
    name: 'Enterprise Field Sales',
    description: 'Negotiated quotes and account-managed orders.',
    status: 'active',
    websiteUrl: 'https://enterprise.perf.local',
    contactEmail: 'enterprise@perf.local',
    contactPhone: '+1-415-555-0164',
    addressLine1: '535 Mission St',
    city: 'San Francisco',
    region: 'CA',
    postalCode: '94105',
    country: 'US',
  },
] as const

export const PERF_SHIPPING_METHODS: readonly PerfShippingMethodSeed[] = [
  {
    code: 'perf-ground-usd',
    name: 'Perf Ground USD',
    description: 'Standard domestic ground courier in USD.',
    carrierCode: 'ups',
    providerKey: 'flat-rate',
    serviceLevel: 'ground',
    estimatedTransitDays: 4,
    baseRateNet: '12.00',
    baseRateGross: '12.00',
    currencyCode: 'USD',
  },
  {
    code: 'perf-express-usd',
    name: 'Perf Express USD',
    description: 'Next-day priority air delivery in USD.',
    carrierCode: 'fedex',
    providerKey: 'flat-rate',
    serviceLevel: 'express',
    estimatedTransitDays: 1,
    baseRateNet: '29.00',
    baseRateGross: '29.00',
    currencyCode: 'USD',
  },
  {
    code: 'perf-courier-eur',
    name: 'Perf Euro Courier',
    description: 'Cross-border EU courier in EUR.',
    carrierCode: 'dhl',
    providerKey: 'flat-rate',
    serviceLevel: 'standard',
    estimatedTransitDays: 3,
    baseRateNet: '15.00',
    baseRateGross: '18.45',
    currencyCode: 'EUR',
  },
  {
    code: 'perf-parcel-pln',
    name: 'Perf Parcel Locker PLN',
    description: 'Automated parcel locker delivery in PLN.',
    carrierCode: 'inpost',
    providerKey: 'flat-rate',
    serviceLevel: 'locker',
    estimatedTransitDays: 2,
    baseRateNet: '14.00',
    baseRateGross: '17.22',
    currencyCode: 'PLN',
  },
] as const

export const PERF_DELIVERY_WINDOWS: readonly PerfDeliveryWindowSeed[] = [
  {
    code: 'perf-standard-3d',
    name: 'Standard 3-5 Days',
    description: 'Regular dispatch within 24 hours.',
    leadTimeDays: 3,
    cutoffTime: '16:00',
    timezone: 'UTC',
  },
  {
    code: 'perf-next-day',
    name: 'Next Business Day',
    description: 'Priority warehouse dispatch before 14:00 cutoff.',
    leadTimeDays: 1,
    cutoffTime: '14:00',
    timezone: 'UTC',
  },
  {
    code: 'perf-same-day',
    name: 'Same-Day Metro',
    description: 'Metropolitan courier dispatch before 11:00.',
    leadTimeDays: 0,
    cutoffTime: '11:00',
    timezone: 'America/New_York',
  },
  {
    code: 'perf-scheduled-b2b',
    name: 'Scheduled Freight Dock',
    description: 'Palletized B2B freight appointment window.',
    leadTimeDays: 7,
    cutoffTime: '12:00',
    timezone: 'Europe/Warsaw',
  },
] as const

export const PERF_PAYMENT_METHODS: readonly PerfPaymentMethodSeed[] = [
  {
    code: 'perf-card',
    name: 'Perf Credit Card',
    description: 'Card payments settled automatically.',
    providerKey: 'stripe',
    terms: 'Captured immediately upon confirmation.',
  },
  {
    code: 'perf-bank-transfer',
    name: 'Perf Wire Transfer',
    description: 'SEPA and SWIFT bank transfers.',
    providerKey: 'wire-transfer',
    terms: 'Due within 14 days of issue date.',
  },
  {
    code: 'perf-invoice-net30',
    name: 'Perf Invoice Net 30',
    description: 'Approved B2B trade credit terms.',
    providerKey: 'manual-invoice',
    terms: 'Net 30 days from invoice date.',
  },
  {
    code: 'perf-wallet',
    name: 'Perf Instant Wallet',
    description: 'Digital wallet instant checkout.',
    providerKey: 'wallet',
    terms: 'Settled immediately at checkout.',
  },
] as const

export const PERF_TAX_RATES: readonly PerfTaxRateSeed[] = [
  { code: 'perf-vat-23', name: 'Perf 23% VAT (PL)', rate: '23.0000', countryCode: 'PL', priority: 10, isDefault: false },
  { code: 'perf-vat-8', name: 'Perf 8% Reduced VAT', rate: '8.0000', countryCode: 'PL', priority: 20, isDefault: false },
  { code: 'perf-vat-19', name: 'Perf 19% VAT (DE)', rate: '19.0000', countryCode: 'DE', priority: 15, isDefault: false },
  { code: 'perf-sales-tax-7', name: 'Perf 7% Sales Tax (US)', rate: '7.0000', countryCode: 'US', priority: 25, isDefault: false },
  { code: 'perf-tax-exempt-0', name: 'Perf 0% Export / Exempt', rate: '0.0000', countryCode: 'US', priority: 30, isDefault: false },
] as const

export const ORDER_STATUS_WEIGHTS: readonly { status: string; weight: number }[] = [
  { status: 'fulfilled', weight: 40 },
  { status: 'in_fulfillment', weight: 22 },
  { status: 'confirmed', weight: 18 },
  { status: 'draft', weight: 8 },
  { status: 'pending_approval', weight: 4 },
  { status: 'on_hold', weight: 3 },
  { status: 'canceled', weight: 5 },
] as const

export const QUOTE_STATUS_WEIGHTS: readonly { status: string; weight: number }[] = [
  { status: 'draft', weight: 30 },
  { status: 'sent', weight: 25 },
  { status: 'approved', weight: 20 },
  { status: 'confirmed', weight: 15 },
  { status: 'rejected', weight: 10 },
] as const

export const TAG_ADJECTIVES = [
  'Priority',
  'Wholesale',
  'Enterprise',
  'Seasonal',
  'Express',
  'Recurring',
  'VIP',
  'Backorder',
  'Export',
  'Promo',
] as const

export const TAG_NOUNS = [
  'Account',
  'Batch',
  'Fulfillment',
  'Contract',
  'Renewal',
  'DropShip',
  'Retail',
  'Regional',
  'Audit',
  'Campaign',
] as const

export const TAG_COLORS = [
  '#2563eb',
  '#16a34a',
  '#f59e0b',
  '#ef4444',
  '#8b5cf6',
  '#0ea5e9',
  '#14b8a6',
  '#ec4899',
] as const

export const COMPANY_PREFIXES = [
  'Northwind',
  'Brightside',
  'Harborview',
  'Copperleaf',
  'Ironwood',
  'Silverline',
  'Crestview',
  'Summit',
  'Meridian',
  'Vanguard',
  'Bluewater',
  'Redstone',
  'Clearpath',
  'Granite',
  'Alder',
  'Keystone',
] as const

export const COMPANY_SUFFIXES = [
  'Logistics',
  'Industries',
  'Systems',
  'Supply Co.',
  'Distribution',
  'Manufacturing',
  'Ventures',
  'Retail Group',
  'Components',
  'Technologies',
] as const

export const FIRST_NAMES = [
  'Nora',
  'Liam',
  'Hannah',
  'Tomasz',
  'Elena',
  'Marcus',
  'Sofia',
  'Jakub',
  'Claire',
  'David',
  'Maja',
  'Lucas',
  'Amira',
  'Henrik',
  'Klara',
  'Owen',
] as const

export const LAST_NAMES = [
  'Winters',
  'Kowalski',
  'Vance',
  'Novak',
  'Lindholm',
  'Mercer',
  'Nowak',
  'Fischer',
  'Sterling',
  'Bauer',
  'Zielinski',
  'Bennett',
  'Moreau',
  'Richter',
  'Sato',
  'Hayes',
] as const

export const CITIES: readonly { city: string; region: string; postalCode: string; country: string; lat: number; lng: number }[] = [
  { city: 'Seattle', region: 'WA', postalCode: '98101', country: 'US', lat: 47.6062, lng: -122.3321 },
  { city: 'Austin', region: 'TX', postalCode: '78701', country: 'US', lat: 30.2672, lng: -97.7431 },
  { city: 'Chicago', region: 'IL', postalCode: '60601', country: 'US', lat: 41.8781, lng: -87.6298 },
  { city: 'New York', region: 'NY', postalCode: '10013', country: 'US', lat: 40.7128, lng: -74.006 },
  { city: 'Warsaw', region: 'MZ', postalCode: '00-542', country: 'PL', lat: 52.2297, lng: 21.0122 },
  { city: 'Krakow', region: 'MA', postalCode: '31-019', country: 'PL', lat: 50.0647, lng: 19.945 },
  { city: 'Berlin', region: 'BE', postalCode: '10117', country: 'DE', lat: 52.52, lng: 13.405 },
  { city: 'Munich', region: 'BY', postalCode: '80331', country: 'DE', lat: 48.1351, lng: 11.582 },
  { city: 'Amsterdam', region: 'NH', postalCode: '1017 BZ', country: 'NL', lat: 52.3676, lng: 4.9041 },
  { city: 'Lyon', region: 'ARA', postalCode: '69002', country: 'FR', lat: 45.764, lng: 4.8357 },
] as const

export const STREET_NAMES = [
  'Pine St',
  'Commerce Blvd',
  'Harbor Way',
  'Industrial Pkwy',
  'Market Ave',
  'Mokotowska',
  'Friedrichstrasse',
  'Herengracht',
  'Station Rd',
  'Logistics Ct',
] as const

export const PRODUCT_ADJECTIVES = [
  'Industrial',
  'Modular',
  'Precision',
  'Compact',
  'Heavy-Duty',
  'Smart',
  'Wireless',
  'Reinforced',
  'Thermal',
  'Enterprise',
] as const

export const PRODUCT_NOUNS = [
  'Controller',
  'Sensor Array',
  'Power Supply',
  'Workstation',
  'Scanner',
  'Gateway',
  'Docking Kit',
  'Battery Pack',
  'Display Panel',
  'Enclosure',
  'Actuator',
  'Switch Module',
] as const

export const NOTE_TEMPLATES = [
  'Confirmed delivery dock hours with receiving contact.',
  'Customer requested consolidated packing slip with PO reference.',
  'Verified payment terms and credit limit before warehouse release.',
  'Priority palletization scheduled for afternoon carrier pickup.',
  'Updated shipment ETA after carrier scan at regional hub.',
  'Account manager approved volume pricing tier for this order.',
  'Partial backorder cleared; remaining units staged for dispatch.',
  'Customer confirmed billing entity details match tax registration.',
] as const

export const RETURN_REASONS = [
  'damaged_in_transit',
  'wrong_specification',
  'excess_quantity',
  'quality_inspection_failed',
  'customer_reordered_variant',
] as const

export const CARRIER_NAMES = ['UPS Freight', 'FedEx Priority', 'DHL Express', 'InPost Logistics', 'DB Schenker'] as const

export const NO_MATCH_TERMS = [
  'zzznomatchsales9911',
  'qwertynoorder8822',
  'nonexistentsalesdoc7733',
  'unmatchedinvoice6644',
  'missingquoteperf5555',
] as const

export const PERF_PROFILES: Record<PerfProfileId, PerfProfile> = {
  'perf-v1': {
    id: 'perf-v1',
    tiers: {
      XS: 500,
      S: 5_000,
      M: 25_000,
      L: 100_000,
    },
    quoteRatio: 0.4,
    orderBuckets: [
      { name: 'light', share: 0.55, minLines: 1, maxLines: 2, minNotes: 0, maxNotes: 1 },
      { name: 'medium', share: 0.3, minLines: 3, maxLines: 6, minNotes: 1, maxNotes: 2 },
      { name: 'heavy', share: 0.13, minLines: 7, maxLines: 15, minNotes: 2, maxNotes: 5 },
      { name: 'extreme', share: 0.02, minLines: 25, maxLines: 50, minNotes: 5, maxNotes: 10 },
    ],
    quoteBuckets: [
      { name: 'light', share: 0.6, minLines: 1, maxLines: 2, minNotes: 0, maxNotes: 1 },
      { name: 'medium', share: 0.28, minLines: 3, maxLines: 5, minNotes: 0, maxNotes: 2 },
      { name: 'heavy', share: 0.1, minLines: 6, maxLines: 12, minNotes: 1, maxNotes: 3 },
      { name: 'extreme', share: 0.02, minLines: 20, maxLines: 40, minNotes: 3, maxNotes: 6 },
    ],
    currencies: [
      { code: 'USD', weight: 45, decimalPlaces: 2, defaultTaxCode: 'perf-sales-tax-7', defaultShippingCode: 'perf-ground-usd' },
      { code: 'EUR', weight: 35, decimalPlaces: 2, defaultTaxCode: 'perf-vat-19', defaultShippingCode: 'perf-courier-eur' },
      { code: 'PLN', weight: 20, decimalPlaces: 2, defaultTaxCode: 'perf-vat-23', defaultShippingCode: 'perf-parcel-pln' },
    ],
    channels: PERF_CHANNELS,
    shippingMethods: PERF_SHIPPING_METHODS,
    deliveryWindows: PERF_DELIVERY_WINDOWS,
    paymentMethods: PERF_PAYMENT_METHODS,
    taxRates: PERF_TAX_RATES,
    tagCount: 40,
    minTagsPerDocument: 0,
    maxTagsPerDocument: 3,
    syntheticCustomerCount: 500,
    syntheticProductCount: 300,
    hotOrderCount: 50,
    hotQuoteCount: 20,
    recentWindowDays: 14,
    historyDays: 365,
    catalogArrayCap: 20_000,
    shippingAdjustmentShare: 0.8,
    discountAdjustmentShare: 0.35,
    surchargeAdjustmentShare: 0.1,
    invoiceEligibleShare: 0.65,
    returnEligibleShare: 0.08,
    creditMemoEligibleShare: 0.05,
    convertedQuoteShare: 0.15,
  },
}
