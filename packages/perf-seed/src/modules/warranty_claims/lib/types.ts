import type { Currency } from '@open-mercato/shared/lib/money'
import type {
  BatchRange,
  LinkedReferencePool,
  LinkedReferenceSummary,
  PerfManifestBase,
  PerfSeedDatabase,
  PerfSeedDb,
  PerfTier,
  SeedIdentityBase,
  SeedScope,
  SeedStateFile,
  SqlRow,
  SqlValue,
  TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import type { WarrantyClaimType } from '@open-mercato/core/modules/warranty_claims/data/validators'

export type {
  BatchRange,
  LinkedReferencePool,
  LinkedReferenceSummary,
  PerfManifestBase,
  PerfSeedDatabase,
  PerfSeedDb,
  PerfTier,
  SeedIdentityBase,
  SeedScope,
  SeedStateFile,
  SqlRow,
  SqlValue,
  TableSchemaInfo,
}

export const WARRANTY_CLAIMS_PERF_SUITE = 'warranty_claims' as const
export const WARRANTY_CLAIMS_PERF_PROFILES = ['perf-v1'] as const
export type WarrantyClaimsPerfProfileId = (typeof WARRANTY_CLAIMS_PERF_PROFILES)[number]

export type ClaimBucket = 'light' | 'medium' | 'heavy'

export const CLAIM_BATCH_TABLES = [
  'warranty_claims',
  'warranty_claim_lines',
  'warranty_claim_events',
  'warranty_claim_sla_signals',
  'warranty_claim_return_label_operations',
] as const

export const REFERENCE_SEED_TABLES = [
  'warranty_claim_vendor_policies',
  'warranty_claim_troubleshooting_guides',
] as const

export const REGISTRATION_BATCH_TABLES = [
  'warranty_claim_registrations',
] as const

export const SETUP_ONLY_TABLES = [
  'warranty_claim_settings',
  'warranty_claim_sequences',
] as const

export const ALL_WARRANTY_CLAIMS_SEED_TABLES = [
  ...CLAIM_BATCH_TABLES,
  ...REFERENCE_SEED_TABLES,
  ...REGISTRATION_BATCH_TABLES,
  ...SETUP_ONLY_TABLES,
] as const

export type WarrantyClaimsSeedTable = (typeof ALL_WARRANTY_CLAIMS_SEED_TABLES)[number]
export type ClaimBatchTable = (typeof CLAIM_BATCH_TABLES)[number]
export type ReferenceSeedTable = (typeof REFERENCE_SEED_TABLES)[number]
export type RegistrationBatchTable = (typeof REGISTRATION_BATCH_TABLES)[number]

export const ENCRYPTION_ENTITY_BY_TABLE: Record<WarrantyClaimsSeedTable, string> = {
  warranty_claims: 'warranty_claims:warranty_claim',
  warranty_claim_lines: 'warranty_claims:warranty_claim_line',
  warranty_claim_events: 'warranty_claims:warranty_claim_event',
  warranty_claim_registrations: 'warranty_claims:warranty_claim_registration',
  warranty_claim_vendor_policies: 'warranty_claims:warranty_vendor_policy',
  warranty_claim_troubleshooting_guides: 'warranty_claims:warranty_troubleshooting_guide',
  warranty_claim_sla_signals: 'warranty_claims:warranty_claim_sla_signal',
  warranty_claim_return_label_operations: 'warranty_claims:warranty_claim_return_label_operation',
  warranty_claim_settings: 'warranty_claims:warranty_claim_settings',
  warranty_claim_sequences: 'warranty_claims:warranty_claim_sequence',
}

export const MANIFEST_COUNT_KEYS = [
  'claims',
  'claimLines',
  'claimEvents',
  'registrations',
  'vendorPolicies',
  'troubleshootingGuides',
  'slaSignals',
  'returnLabelOperations',
  'settings',
  'sequences',
] as const

export type ManifestCountKey = (typeof MANIFEST_COUNT_KEYS)[number]
export type ManifestCounts = Record<ManifestCountKey, number>

export const TABLE_BY_MANIFEST_KEY: Record<ManifestCountKey, WarrantyClaimsSeedTable> = {
  claims: 'warranty_claims',
  claimLines: 'warranty_claim_lines',
  claimEvents: 'warranty_claim_events',
  registrations: 'warranty_claim_registrations',
  vendorPolicies: 'warranty_claim_vendor_policies',
  troubleshootingGuides: 'warranty_claim_troubleshooting_guides',
  slaSignals: 'warranty_claim_sla_signals',
  returnLabelOperations: 'warranty_claim_return_label_operations',
  settings: 'warranty_claim_settings',
  sequences: 'warranty_claim_sequences',
}

export function emptyManifestCounts(): ManifestCounts {
  return {
    claims: 0,
    claimLines: 0,
    claimEvents: 0,
    registrations: 0,
    vendorPolicies: 0,
    troubleshootingGuides: 0,
    slaSignals: 0,
    returnLabelOperations: 0,
    settings: 0,
    sequences: 0,
  }
}

export type WarrantyClaimsSeedProgress = {
  referenceSeeded: number
  nextRegistrationIndex: number
  nextClaimIndex: number
}

export type WarrantyClaimsSeedIdentity = SeedIdentityBase & {
  primaryClaimCount: number
  registrationCount: number
  linkExisting: boolean
}

export type WarrantyClaimsSeedState = SeedStateFile<
  WarrantyClaimsSeedIdentity,
  WarrantyClaimsSeedProgress,
  ManifestCounts
>

export type DictionaryCodeRefs = {
  faultCodes: string[]
  reasonCodes: string[]
  rejectionReasonCodes: string[]
}

export type LinkedCustomerRecord = {
  id: string
  displayName: string
  primaryEmail: string | null
}

export type LinkedOrderLineRecord = {
  id: string
  orderId: string
  productId: string | null
  variantId: string | null
  sku: string | null
  productName: string | null
  unitPriceGross: string | null
  quantity: string | null
}

export type LinkedOrderRecord = {
  id: string
  orderNumber: string
  customerId: string | null
  currencyCode: string | null
  placedAt: string | null
  lines: LinkedOrderLineRecord[]
}

export type LinkedUpstreamData = {
  mode: 'synthetic' | 'linked'
  orders: LinkedOrderRecord[]
  customers: LinkedCustomerRecord[]
  customersById: Map<string, LinkedCustomerRecord>
  pools: LinkedReferencePool<unknown>[]
  fingerprint: string
  summaries: Record<string, LinkedReferenceSummary>
}

export type SeedRefs = {
  owners: string[]
  dictionaries: DictionaryCodeRefs
  settingsId: string
  sequenceIds: Record<WarrantyClaimType, string>
  linkedMode: 'synthetic' | 'linked'
  linkedFingerprint: string
}

export type PerfCurrencySpec = {
  code: string
  decimalPlaces: number
}

export type VendorPolicySeedSpec = {
  key: string
  vendorName: string
  vendorRef: string
  coverageMonths: number
  claimableReasonCodes: string[]
  recoveryRatePct: string
  contactEmail: string
  autoGenerateRecovery: boolean
  isActive: boolean
}

export type TroubleshootingGuideSeedSpec = {
  key: string
  claimType: WarrantyClaimType | null
  reasonCode: string | null
  title: string
  isActive: boolean
  steps: {
    prompt: string
    options: Array<{
      label: string
      resolution?: string
      reasonCode?: string
      next?: {
        prompt: string
        options: Array<{
          label: string
          resolution?: string
          reasonCode?: string
        }>
      }
    }>
  }
}

export type ProductSeedSpec = {
  sku: string
  name: string
  vendorIndex: number
  unitCreditMinor: number
  warrantyMonths: number
  hasCoreCharge: boolean
}

export type WarrantyClaimsPerfProfile = {
  id: WarrantyClaimsPerfProfileId
  tiers: Record<PerfTier, number>
  registrationRatio: number
  minRegistrations: number
  catalogArrayCap: number
  currencies: readonly PerfCurrencySpec[]
  vendorPolicies: readonly VendorPolicySeedSpec[]
  troubleshootingGuides: readonly TroubleshootingGuideSeedSpec[]
  products: readonly ProductSeedSpec[]
}

export type GeneratorContext = {
  profile: WarrantyClaimsPerfProfile
  tier: PerfTier
  seed: number
  anchor: Date
  scale: number
  scope: SeedScope
  primaryClaimCount: number
  registrationCount: number
  refs: SeedRefs
  linked: LinkedUpstreamData
  currencies?: ReadonlyMap<string, Currency>
}
