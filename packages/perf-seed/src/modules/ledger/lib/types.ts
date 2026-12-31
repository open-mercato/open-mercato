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
import type { LedgerNormalBalance } from '@open-mercato/ledger/modules/ledger/data/entities'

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

export const LEDGER_SUITE = 'ledger' as const

export const LEDGER_PROFILE_IDS = ['perf-v1'] as const
export type LedgerProfileId = (typeof LEDGER_PROFILE_IDS)[number]

export const CORE_LEDGER_SEED_TABLES = [
  'fiscal_periods',
  'ledger_account_groups',
  'ledger_account_types',
  'ledger_accounts',
  'journal_entries',
  'journal_entry_lines',
  'journal_entry_sequences',
  'ledger_scope_states',
  'ledger_idempotency_receipts',
] as const

export const OPTIONAL_SIBLING_LEDGER_TABLES = [
  'journal_entry_line_dimensions',
  'sales_invoice_gl_postings',
  'sales_invoice_line_revenue_accounts',
] as const

export const ALL_LEDGER_SEED_TABLES = [
  ...CORE_LEDGER_SEED_TABLES,
  ...OPTIONAL_SIBLING_LEDGER_TABLES,
] as const

export type LedgerSeedTable = (typeof ALL_LEDGER_SEED_TABLES)[number]

export const JOURNAL_ENTRY_BATCH_TABLES = [
  'journal_entries',
  'journal_entry_lines',
  'journal_entry_line_dimensions',
  'sales_invoice_gl_postings',
  'sales_invoice_line_revenue_accounts',
] as const

export type JournalEntryBatchTable = (typeof JOURNAL_ENTRY_BATCH_TABLES)[number]

export const LEDGER_JSON_COLUMNS: Record<string, ReadonlySet<string>> = {
  journal_entry_lines: new Set(['contractor_snapshot']),
  ledger_idempotency_receipts: new Set(['response_body']),
}

export const ENCRYPTION_ENTITY_BY_TABLE: Partial<Record<LedgerSeedTable, string>> = {
  journal_entry_lines: 'ledger:journal_entry_line',
}

export const MANIFEST_COUNT_KEYS = [
  'fiscalPeriods',
  'accountGroups',
  'accountTypes',
  'accounts',
  'journalEntries',
  'journalEntryLines',
  'journalEntrySequences',
  'scopeStates',
  'idempotencyReceipts',
  'lineDimensions',
  'invoiceGlPostings',
  'invoiceLineRevenueAccounts',
] as const

export type ManifestCountKey = (typeof MANIFEST_COUNT_KEYS)[number]

export type LedgerManifestCounts = Record<ManifestCountKey, number>

export const TABLE_BY_MANIFEST_KEY: Record<ManifestCountKey, LedgerSeedTable> = {
  fiscalPeriods: 'fiscal_periods',
  accountGroups: 'ledger_account_groups',
  accountTypes: 'ledger_account_types',
  accounts: 'ledger_accounts',
  journalEntries: 'journal_entries',
  journalEntryLines: 'journal_entry_lines',
  journalEntrySequences: 'journal_entry_sequences',
  scopeStates: 'ledger_scope_states',
  idempotencyReceipts: 'ledger_idempotency_receipts',
  lineDimensions: 'journal_entry_line_dimensions',
  invoiceGlPostings: 'sales_invoice_gl_postings',
  invoiceLineRevenueAccounts: 'sales_invoice_line_revenue_accounts',
}

export function emptyManifestCounts(): LedgerManifestCounts {
  return {
    fiscalPeriods: 0,
    accountGroups: 0,
    accountTypes: 0,
    accounts: 0,
    journalEntries: 0,
    journalEntryLines: 0,
    journalEntrySequences: 0,
    scopeStates: 0,
    idempotencyReceipts: 0,
    lineDimensions: 0,
    invoiceGlPostings: 0,
    invoiceLineRevenueAccounts: 0,
  }
}

export type LedgerSeedIdentity = SeedIdentityBase & {
  journalEntryCount: number
  idempotencyReceiptCount: number
  startingSequenceNumber: number
  linkExisting: boolean
  salesCatalogPath: string | null
}

export type LedgerSeedProgress = {
  nextEntryIndex: number
  nextReceiptIndex: number
}

export type LedgerSeedState = SeedStateFile<
  LedgerSeedIdentity,
  LedgerSeedProgress,
  LedgerManifestCounts
>

export type CurrencyRef = {
  id: string
  code: string
  name: string
  decimalPlaces: number
  isBase: boolean
}

export type FiscalPeriodRef = {
  id: string
  startDate: string
  endDate: string
  isLocked: boolean
}

export type AccountGroupRef = {
  id: string
  jurisdiction: string
  code: string
  name: string
}

export type AccountTypeRef = {
  id: string
  number: string
  name: string
  normalBalance: LedgerNormalBalance
  accountGroupId: string | null
}

export type AccountRef = {
  id: string
  number: string
  accountTypeId: string
  typeNumber: string
  normalBalance: LedgerNormalBalance
  currencyId: string | null
  description: string | null
}

export type LinkedSalesInvoiceRef = {
  id: string
  invoiceNumber: string
  orderId: string | null
  currencyCode: string
  subtotalNetAmount: string
  taxTotalAmount: string
  grandTotalGrossAmount: string
  issueDate: string | null
  contractorId: string | null
  lineIds: string[]
}

export type LinkedSalesOrderRef = {
  id: string
  orderNumber: string
  customerEntityId: string | null
}

export type OptionalTableAvailability = {
  lineDimensions: boolean
  invoiceGlPostings: boolean
  invoiceLineRevenueAccounts: boolean
}

export type LedgerLinkedRefs = {
  mode: 'synthetic' | 'linked'
  invoices: LinkedSalesInvoiceRef[]
  orders: LinkedSalesOrderRef[]
  pools: LinkedReferencePool<unknown>[]
}

export type LedgerSeedRefs = {
  baseCurrency: CurrencyRef
  foreignCurrency: CurrencyRef
  periods: FiscalPeriodRef[]
  groups: AccountGroupRef[]
  accountTypes: AccountTypeRef[]
  accounts: AccountRef[]
  owners: string[]
  costCenterIds: string[]
  startingSequenceNumber: number
  idempotencyEpoch: string
  optionalTables: OptionalTableAvailability
  linked: LedgerLinkedRefs
}

export type LedgerTierSpec = {
  journalEntries: number
  extraAccounts: number
  idempotencyReceipts: number
  costCenters: number
  catalogArrayCap: number
}

export type LedgerPerfProfile = {
  id: LedgerProfileId
  tiers: Record<PerfTier, LedgerTierSpec>
  fiscalYearCount: number
  hotEntryFraction: number
  recentWindowDays: number
}

export type LedgerGeneratorContext = {
  profile: LedgerPerfProfile
  tier: PerfTier
  seed: number
  anchor: Date
  anchorIso: string
  scale: number
  scope: SeedScope
  namespace: string
  scopeTag: string
  journalEntryCount: number
  idempotencyReceiptCount: number
  refs: LedgerSeedRefs
}

export type GeneratedJournalBatch = {
  rows: Record<JournalEntryBatchTable, SqlRow[]>
}

export type GeneratedReceiptBatch = {
  rows: SqlRow[]
}
