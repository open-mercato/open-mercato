import type { LedgerPerfProfile, LedgerProfileId, PerfTier } from './types'

export const PERF_V1_PROFILE: LedgerPerfProfile = {
  id: 'perf-v1',
  tiers: {
    XS: {
      journalEntries: 200,
      extraAccounts: 20,
      idempotencyReceipts: 40,
      costCenters: 8,
      catalogArrayCap: 500,
    },
    S: {
      journalEntries: 2_500,
      extraAccounts: 80,
      idempotencyReceipts: 200,
      costCenters: 24,
      catalogArrayCap: 1_000,
    },
    M: {
      journalEntries: 25_000,
      extraAccounts: 250,
      idempotencyReceipts: 1_000,
      costCenters: 60,
      catalogArrayCap: 2_000,
    },
    L: {
      journalEntries: 150_000,
      extraAccounts: 600,
      idempotencyReceipts: 4_000,
      costCenters: 120,
      catalogArrayCap: 5_000,
    },
  },
  fiscalYearCount: 2,
  hotEntryFraction: 0.05,
  recentWindowDays: 30,
}

export const LEDGER_PERF_PROFILES: Record<LedgerProfileId, LedgerPerfProfile> = {
  'perf-v1': PERF_V1_PROFILE,
}

/**
 * Interleaved 10-slot pattern guarantees that even small-scale runs
 * (`--tier XS --scale 0.1` -> 20 entries, or 10 entries at `--scale 0.05`)
 * cover every JournalEntryType (`OPENING`, `NORMAL`, `CLOSING`, `REVERSAL`),
 * standard VAT + 0% VAT invoice postings, multi-currency FX settlements,
 * encrypted `contractor_snapshot` payloads, and `CostCenter` line dimensions
 * for both `posting_rules` and `fixed_assets` writers.
 */
export const JOURNAL_ENTRY_CYCLE_LENGTH = 10

export type JournalEntryScenario =
  | 'opening_balance'
  | 'sales_invoice_vat'
  | 'supplier_expense_vat'
  | 'fx_bank_settlement'
  | 'sales_invoice_zero_vat'
  | 'reversal_of_supplier'
  | 'cost_reclassification'
  | 'sales_invoice_multiline'
  | 'period_closing'
  | 'payroll_accrual'

export const JOURNAL_ENTRY_SCENARIO_BY_SLOT: readonly JournalEntryScenario[] = [
  'opening_balance',
  'sales_invoice_vat',
  'supplier_expense_vat',
  'fx_bank_settlement',
  'sales_invoice_zero_vat',
  'reversal_of_supplier',
  'cost_reclassification',
  'sales_invoice_multiline',
  'period_closing',
  'payroll_accrual',
] as const

export const EXTRA_ACCOUNT_TYPE_NUMBERS = ['200', '210', '401', '402', '700', '730'] as const

export const LEDGER_DIMENSION_TYPES = ['CostCenter'] as const

export const LEDGER_DIMENSION_WRITERS = ['posting_rules', 'fixed_assets'] as const

export type LedgerDimensionWriter = (typeof LEDGER_DIMENSION_WRITERS)[number]

export const FX_RATE_TABLE: readonly string[] = [
  '4.32500000',
  '4.28900000',
  '4.35100000',
  '4.26400000',
  '4.31250000',
  '4.37800000',
] as const

export const CONTRACTOR_PREFIXES = [
  'Nordic',
  'Baltic',
  'Vistula',
  'Carpathian',
  'Silesian',
  'Pomeranian',
  'Mazovian',
  'Krakow',
  'Warsaw',
  'Gdansk',
  'Wroclaw',
  'Poznan',
] as const

export const CONTRACTOR_SUFFIXES = [
  'Logistics Sp. z o.o.',
  'Manufacturing S.A.',
  'Industrial Systems Sp. z o.o.',
  'Wholesale Trade Sp. k.',
  'Cloud Services Sp. z o.o.',
  'Supply Chain S.A.',
  'Distribution Group Sp. z o.o.',
  'Engineering Works Sp. z o.o.',
] as const

export const EXPENSE_DESCRIPTIONS = [
  'Monthly warehouse lease and utilities settlement',
  'Raw material replenishment invoice',
  'Cloud infrastructure and ERP hosting subscription',
  'Regional freight and parcel delivery charges',
  'Production equipment preventive maintenance',
  'Advisory and statutory audit retainer',
] as const

export const REVENUE_DESCRIPTIONS = [
  'Commercial B2B sales invoice posting',
  'Recurring enterprise subscription billing',
  'Wholesale goods dispatch invoice',
  'Export merchandise settlement (0% VAT)',
  'Multi-line fulfillment invoice posting',
] as const

export const COMMON_SEARCH_TERMS = [
  'invoice',
  'settlement',
  'reclassification',
  'payroll',
  'opening',
  'closing',
  'reversal',
] as const

export const PREFIX_SEARCH_TERMS = [
  'BZ-',
  'LP-',
  'FV-',
  'FZ-',
  'WB-',
  'PK-',
  'BO-',
  'ST-',
] as const

export const NO_MATCH_SEARCH_TERMS = [
  'ZZZ-NONEXISTENT-LEDGER-999999',
  'NO-MATCH-ACCOUNT-XYZ-000',
  'UNPOSTED-PHANTOM-JOURNAL-888',
] as const

export function resolveJournalEntryCount(profile: LedgerPerfProfile, tier: PerfTier, scale: number): number {
  return Math.max(1, Math.round(profile.tiers[tier].journalEntries * scale))
}

export function resolveIdempotencyReceiptCount(profile: LedgerPerfProfile, tier: PerfTier, scale: number): number {
  return Math.max(1, Math.round(profile.tiers[tier].idempotencyReceipts * scale))
}

export function resolveExtraAccountCount(profile: LedgerPerfProfile, tier: PerfTier, scale: number): number {
  return Math.max(1, Math.round(profile.tiers[tier].extraAccounts * scale))
}

export function resolveCostCenterCount(profile: LedgerPerfProfile, tier: PerfTier, scale: number): number {
  return Math.max(2, Math.round(profile.tiers[tier].costCenters * Math.min(1, Math.max(0.25, scale))))
}
