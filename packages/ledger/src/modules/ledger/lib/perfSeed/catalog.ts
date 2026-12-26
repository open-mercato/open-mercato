import {
  buildManifestBase,
  createRng,
  summarizeLinkedPools,
  type LinkedReferenceSummary,
  type PerfManifestBase,
  type Rng,
} from '@open-mercato/shared/lib/perfSeed'
import type { JournalEntryType } from '../../data/entities'
import {
  buildJournalEntryForIndex,
  documentNumberForIndex,
  entryTypeForScenario,
  journalEntryIdForIndex,
  scenarioForIndex,
} from './generator'
import {
  COMMON_SEARCH_TERMS,
  NO_MATCH_SEARCH_TERMS,
  PREFIX_SEARCH_TERMS,
} from './profile'
import {
  LEDGER_SUITE,
  type LedgerGeneratorContext,
  type LedgerManifestCounts,
} from './types'

export type UniqueLedgerSearchTerm = {
  term: string
  journalEntryId: string
  expected: number
}

export type LedgerPerfCatalog = {
  version: 1
  suite: typeof LEDGER_SUITE
  profile: string
  tier: string
  seed: number
  anchor: string
  scale: number
  tenantId: string
  organizationId: string
  currencies: {
    base: { id: string; code: string; decimalPlaces: number }
    foreign: { id: string; code: string; decimalPlaces: number }
  }
  fiscalPeriods: {
    all: Array<{ id: string; startDate: string; endDate: string; isLocked: boolean }>
    locked: string[]
    open: string[]
    reportable: string[]
  }
  accountGroups: Array<{ id: string; jurisdiction: string; code: string; name: string }>
  accountTypes: Array<{ id: string; number: string; name: string; normalBalance: string }>
  accounts: {
    all: Array<{ id: string; number: string; accountTypeId: string; typeNumber: string }>
    byTypeNumber: Record<string, string[]>
    bank: string[]
  }
  journalEntries: {
    hot: string[]
    recent: string[]
    byType: Record<JournalEntryType, string[]>
    sequenceRange: { first: number; last: number }
    documentNumbers: string[]
  }
  costCenters: string[]
  invoicePostings: {
    ids: string[]
    salesInvoiceIds: string[]
  }
  owners: string[]
  linkedReferences?: Record<string, LinkedReferenceSummary>
  searchTerms: {
    unique: UniqueLedgerSearchTerm[]
    prefix: string[]
    common: string[]
    noMatch: string[]
  }
}

export type LedgerPerfManifest = PerfManifestBase<LedgerManifestCounts>

const UNIQUE_TERM_LIMIT = 50
const NUMBER_SAMPLE_LIMIT = 500
const SECONDARY_SAMPLE_LIMIT = 2_000
const DAY_MS = 24 * 60 * 60 * 1000

type Reservoir<T> = {
  add: (value: T) => void
  values: T[]
}

function createReservoir<T>(cap: number, rng: Rng): Reservoir<T> {
  const values: T[] = []
  let seen = 0
  return {
    values,
    add(value: T) {
      if (cap <= 0) return
      seen += 1
      if (values.length < cap) {
        values.push(value)
        return
      }
      const slot = rng.int(0, seen - 1)
      if (slot < cap) values[slot] = value
    },
  }
}

export function buildLedgerManifest(
  ctx: LedgerGeneratorContext,
  counts: LedgerManifestCounts,
  timing: { startedAt: string; finishedAt: Date },
): LedgerPerfManifest {
  const linkedReferences =
    ctx.refs.linked.pools.length > 0 ? summarizeLinkedPools(ctx.refs.linked.pools) : undefined

  return buildManifestBase({
    suite: LEDGER_SUITE,
    profile: ctx.profile.id,
    tier: ctx.tier,
    seed: ctx.seed,
    anchor: ctx.anchorIso,
    scale: ctx.scale,
    scope: ctx.scope,
    counts,
    linkedReferences,
    startedAt: timing.startedAt,
    finishedAt: timing.finishedAt,
  })
}

export function buildLedgerCatalog(ctx: LedgerGeneratorContext): LedgerPerfCatalog {
  const cap = ctx.profile.tiers[ctx.tier].catalogArrayCap
  const rng = createRng(`${ctx.namespace}|catalog`)

  const hotCount = Math.max(1, Math.min(cap, Math.round(ctx.journalEntryCount * ctx.profile.hotEntryFraction)))
  const hot: string[] = []
  const recent = createReservoir<string>(cap, rng)
  const byType: Record<JournalEntryType, Reservoir<string>> = {
    NORMAL: createReservoir<string>(SECONDARY_SAMPLE_LIMIT, rng),
    OPENING: createReservoir<string>(SECONDARY_SAMPLE_LIMIT, rng),
    CLOSING: createReservoir<string>(SECONDARY_SAMPLE_LIMIT, rng),
    REVERSAL: createReservoir<string>(SECONDARY_SAMPLE_LIMIT, rng),
  }
  const documentNumbers = createReservoir<string>(NUMBER_SAMPLE_LIMIT, rng)
  const uniqueTerms: UniqueLedgerSearchTerm[] = []
  const postingIds = createReservoir<string>(NUMBER_SAMPLE_LIMIT, rng)
  const salesInvoiceIds = createReservoir<string>(NUMBER_SAMPLE_LIMIT, rng)

  const recentCutoffIso = new Date(ctx.anchor.getTime() - ctx.profile.recentWindowDays * DAY_MS)
    .toISOString()
    .slice(0, 10)

  for (let entryIndex = 0; entryIndex < ctx.journalEntryCount; entryIndex += 1) {
    const entryId = journalEntryIdForIndex(ctx.namespace, entryIndex)
    const scenario = scenarioForIndex(entryIndex)
    const entryType = entryTypeForScenario(scenario)
    byType[entryType].add(entryId)
    if (hot.length < hotCount) {
      hot.push(entryId)
    }

    const needsDetail =
      uniqueTerms.length < UNIQUE_TERM_LIMIT
      || entryIndex < Math.min(ctx.journalEntryCount, 300)
      || entryIndex % 5 === 0
    if (needsDetail) {
      const built = buildJournalEntryForIndex(ctx, entryIndex)
      const docNum = String(built.entry.document_number ?? '')
      const opDate = String(built.entry.operation_date ?? '')
      if (opDate >= recentCutoffIso) {
        recent.add(entryId)
      }
      if (docNum) {
        documentNumbers.add(docNum)
        if (uniqueTerms.length < UNIQUE_TERM_LIMIT) {
          uniqueTerms.push({ term: docNum, journalEntryId: entryId, expected: 1 })
        }
      }
      for (const posting of built.invoicePostings) {
        postingIds.add(String(posting.id))
        salesInvoiceIds.add(String(posting.sales_invoice_id))
      }
    } else {
      const seq = ctx.refs.startingSequenceNumber + entryIndex
      const docType =
        scenario === 'opening_balance'
          ? 'BO'
          : scenario === 'period_closing'
            ? 'BZ'
            : scenario === 'reversal_of_supplier'
              ? 'ST'
              : scenario === 'supplier_expense_vat'
                ? 'FZ'
                : scenario === 'fx_bank_settlement'
                  ? 'WB'
                  : scenario === 'payroll_accrual'
                    ? 'LP'
                    : scenario === 'cost_reclassification'
                      ? 'PK'
                      : 'FV'
      documentNumbers.add(documentNumberForIndex(ctx.scopeTag, docType, seq))
    }
  }

  const firstPeriodStart = ctx.refs.periods[0]?.startDate ?? ctx.anchorIso
  const byTypeNumber: Record<string, string[]> = {}
  const bankAccounts: string[] = []
  for (const account of ctx.refs.accounts) {
    const list = byTypeNumber[account.typeNumber] ?? []
    list.push(account.id)
    byTypeNumber[account.typeNumber] = list
    if (account.typeNumber === '130') {
      bankAccounts.push(account.id)
    }
  }

  const linkedReferences =
    ctx.refs.linked.pools.length > 0 ? summarizeLinkedPools(ctx.refs.linked.pools) : undefined

  return {
    version: 1,
    suite: LEDGER_SUITE,
    profile: ctx.profile.id,
    tier: ctx.tier,
    seed: ctx.seed,
    anchor: ctx.anchorIso,
    scale: ctx.scale,
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
    currencies: {
      base: {
        id: ctx.refs.baseCurrency.id,
        code: ctx.refs.baseCurrency.code,
        decimalPlaces: ctx.refs.baseCurrency.decimalPlaces,
      },
      foreign: {
        id: ctx.refs.foreignCurrency.id,
        code: ctx.refs.foreignCurrency.code,
        decimalPlaces: ctx.refs.foreignCurrency.decimalPlaces,
      },
    },
    fiscalPeriods: {
      all: ctx.refs.periods.map((period) => ({ ...period })),
      locked: ctx.refs.periods.filter((period) => period.isLocked).map((period) => period.id),
      open: ctx.refs.periods.filter((period) => !period.isLocked).map((period) => period.id),
      reportable: ctx.refs.periods
        .filter((period) => period.startDate > firstPeriodStart && period.endDate <= ctx.anchorIso)
        .map((period) => period.id),
    },
    accountGroups: ctx.refs.groups.map((group) => ({ ...group })),
    accountTypes: ctx.refs.accountTypes.map((type) => ({
      id: type.id,
      number: type.number,
      name: type.name,
      normalBalance: type.normalBalance,
    })),
    accounts: {
      all: ctx.refs.accounts.map((account) => ({
        id: account.id,
        number: account.number,
        accountTypeId: account.accountTypeId,
        typeNumber: account.typeNumber,
      })),
      byTypeNumber,
      bank: bankAccounts,
    },
    journalEntries: {
      hot,
      recent: recent.values,
      byType: {
        NORMAL: byType.NORMAL.values,
        OPENING: byType.OPENING.values,
        CLOSING: byType.CLOSING.values,
        REVERSAL: byType.REVERSAL.values,
      },
      sequenceRange: {
        first: ctx.refs.startingSequenceNumber,
        last: ctx.refs.startingSequenceNumber + Math.max(0, ctx.journalEntryCount - 1),
      },
      documentNumbers: documentNumbers.values,
    },
    costCenters: [...ctx.refs.costCenterIds],
    invoicePostings: {
      ids: postingIds.values,
      salesInvoiceIds: salesInvoiceIds.values,
    },
    owners: [...ctx.refs.owners],
    ...(linkedReferences ? { linkedReferences } : {}),
    searchTerms: {
      unique: uniqueTerms,
      prefix: [...PREFIX_SEARCH_TERMS],
      common: [...COMMON_SEARCH_TERMS],
      noMatch: [...NO_MATCH_SEARCH_TERMS],
    },
  }
}
