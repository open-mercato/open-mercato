import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  insertRows,
  seedRecordId,
  type PerfSeedDb,
  type SeedScope,
  type SqlRow,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import type { LedgerNormalBalance } from '@open-mercato/ledger/modules/ledger/data/entities'
import { DEFAULT_CHART_OF_ACCOUNTS_PL } from '@open-mercato/ledger/modules/ledger/lib/defaultChartOfAccounts'
import { monthRanges } from '@open-mercato/ledger/modules/ledger/lib/fiscalPeriodRanges'
import { EXTRA_ACCOUNT_TYPE_NUMBERS } from './profile'
import type {
  AccountGroupRef,
  AccountRef,
  AccountTypeRef,
  CurrencyRef,
  FiscalPeriodRef,
  LedgerLinkedRefs,
  LedgerPerfProfile,
  LedgerSeedRefs,
  OptionalTableAvailability,
} from './types'

export type SetupCounts = {
  fiscalPeriods: number
  accountGroups: number
  accountTypes: number
  accounts: number
  journalEntrySequences: number
  scopeStates: number
}

export type SetupResult = {
  refs: LedgerSeedRefs
  setupCounts: SetupCounts
}

type RawCurrencyRow = {
  id: string
  code: string
  name: string
  decimal_places: number
  is_base: boolean
  is_active: boolean
  deleted_at: Date | string | null
}

type RawAccountGroupRow = {
  id: string
  jurisdiction: string
  code: string
  name: string
}

type RawAccountTypeRow = {
  id: string
  number: string
  name: string
  normal_balance: LedgerNormalBalance
  account_group_id: string | null
}

type RawAccountRow = {
  id: string
  number: string
  account_type_id: string
  currency_id: string | null
  description: string | null
}

type RawFiscalPeriodRow = {
  id: string
  start_date: Date | string
  end_date: Date | string
  is_locked: boolean
}

type RawScopeStateRow = {
  id: string
  idempotency_epoch: string
  posting_base_currency_id: string | null
}

const PL_DEFAULT_GROUPS: ReadonlyArray<{ code: string; name: string }> = [
  { code: '0', name: 'Aktywa trwałe' },
  { code: '1', name: 'Środki pieniężne, rachunki bankowe oraz inne krótkoterminowe aktywa finansowe' },
  { code: '2', name: 'Rozrachunki i roszczenia' },
  { code: '3', name: 'Materiały i towary' },
  { code: '4', name: 'Koszty według rodzajów i ich rozliczenie' },
  { code: '5', name: 'Koszty według typów działalności i ich rozliczenie' },
  { code: '6', name: 'Produkty i rozliczenia międzyokresowe' },
  { code: '7', name: 'Przychody i koszty związane z ich osiągnięciem' },
  { code: '8', name: 'Kapitały (fundusze), fundusze specjalne, rezerwy i wynik finansowy' },
]

function toIsoDate(value: Date | string): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10)
}

export async function validateLedgerPerfSeedScope(
  em: EntityManager,
  scope: SeedScope,
  owners: readonly string[],
): Promise<string | null> {
  const organization = await findOneWithDecryption(
    em,
    Organization,
    { id: scope.organizationId, tenant: scope.tenantId, isActive: true, deletedAt: null },
    { fields: ['id'] },
    scope,
  )
  if (!organization) {
    return 'The organization must be active and belong to the selected tenant.'
  }

  const uniqueOwners = Array.from(new Set(owners))
  if (uniqueOwners.length > 0) {
    const users = await findWithDecryption(
      em,
      User,
      { id: { $in: uniqueOwners }, tenantId: scope.tenantId, deletedAt: null },
      { fields: ['id'] },
      scope,
    )
    if (users.length !== uniqueOwners.length) {
      return 'Every owner must be an existing user of the selected tenant.'
    }
  }
  return null
}

export function buildExtraAccountSpecs(
  extraAccountCount: number,
): Array<{ number: string; typeNumber: string; description: string }> {
  const specs: Array<{ number: string; typeNumber: string; description: string }> = []
  const perTypeCounter = new Map<string, number>()
  for (let index = 0; index < extraAccountCount; index += 1) {
    const typeNumber = EXTRA_ACCOUNT_TYPE_NUMBERS[index % EXTRA_ACCOUNT_TYPE_NUMBERS.length]
    const nextOrdinal = (perTypeCounter.get(typeNumber) ?? 0) + 1
    perTypeCounter.set(typeNumber, nextOrdinal)
    const number = `${typeNumber}-${1000 + nextOrdinal}`
    specs.push({
      number,
      typeNumber,
      description: `Analytical sub-account ${number} (perf-v1)`,
    })
  }
  return specs
}

export function buildPlannedFiscalPeriods(
  namespace: string,
  profile: LedgerPerfProfile,
  anchor: Date,
): FiscalPeriodRef[] {
  const anchorYear = anchor.getUTCFullYear()
  const startYear = anchorYear - (profile.fiscalYearCount - 1)
  const ranges = monthRanges(new Date(Date.UTC(startYear, 0, 1)), profile.fiscalYearCount * 12)
  const lockedMonths = (profile.fiscalYearCount - 1) * 12
  return ranges.map((range, index) => {
    const startDate = toIsoDate(range.startDate)
    const endDate = toIsoDate(range.endDate)
    return {
      id: seedRecordId(namespace, 'fiscal-period', startDate, endDate),
      startDate,
      endDate,
      isLocked: index < lockedMonths,
    }
  })
}

export function buildCostCenterIds(namespace: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => seedRecordId(namespace, 'cost-center', index))
}

export function buildPlaceholderRefs(input: {
  namespace: string
  profile: LedgerPerfProfile
  anchor: Date
  owners: readonly string[]
  extraAccountCount: number
  costCenterCount: number
  linked?: LedgerLinkedRefs
}): LedgerSeedRefs {
  const { namespace, profile, anchor, owners, extraAccountCount, costCenterCount } = input
  const baseCurrency: CurrencyRef = {
    id: seedRecordId(namespace, 'currency', 'PLN'),
    code: 'PLN',
    name: 'Polish Zloty',
    decimalPlaces: 2,
    isBase: true,
  }
  const foreignCurrency: CurrencyRef = {
    id: seedRecordId(namespace, 'currency', 'EUR'),
    code: 'EUR',
    name: 'Euro',
    decimalPlaces: 2,
    isBase: false,
  }

  const periods = buildPlannedFiscalPeriods(namespace, profile, anchor)
  const groups: AccountGroupRef[] = PL_DEFAULT_GROUPS.map((group) => ({
    id: seedRecordId(namespace, 'account-group', 'PL', group.code),
    jurisdiction: 'PL',
    code: group.code,
    name: group.name,
  }))
  const groupIdByCode = new Map(groups.map((group) => [group.code, group.id]))

  const accountTypes: AccountTypeRef[] = DEFAULT_CHART_OF_ACCOUNTS_PL.map((typeSeed) => ({
    id: seedRecordId(namespace, 'account-type', typeSeed.number),
    number: typeSeed.number,
    name: typeSeed.name,
    normalBalance: typeSeed.normalBalance,
    accountGroupId: groupIdByCode.get(typeSeed.accountGroupCode) ?? null,
  }))
  const typeByNumber = new Map(accountTypes.map((type) => [type.number, type]))

  const accounts: AccountRef[] = []
  for (const typeSeed of DEFAULT_CHART_OF_ACCOUNTS_PL) {
    const typeRef = typeByNumber.get(typeSeed.number)!
    for (const acc of typeSeed.accounts) {
      const currencyId =
        acc.number === '130-1'
          ? baseCurrency.id
          : acc.number === '130-2'
            ? foreignCurrency.id
            : null
      accounts.push({
        id: seedRecordId(namespace, 'account', acc.number),
        number: acc.number,
        accountTypeId: typeRef.id,
        typeNumber: typeRef.number,
        normalBalance: typeRef.normalBalance,
        currencyId,
        description: acc.description,
      })
    }
  }

  for (const extra of buildExtraAccountSpecs(extraAccountCount)) {
    const typeRef = typeByNumber.get(extra.typeNumber)
    if (!typeRef) continue
    accounts.push({
      id: seedRecordId(namespace, 'account', extra.number),
      number: extra.number,
      accountTypeId: typeRef.id,
      typeNumber: typeRef.number,
      normalBalance: typeRef.normalBalance,
      currencyId: null,
      description: extra.description,
    })
  }

  return {
    baseCurrency,
    foreignCurrency,
    periods,
    groups,
    accountTypes,
    accounts,
    owners: [...owners],
    costCenterIds: buildCostCenterIds(namespace, costCenterCount),
    startingSequenceNumber: 1,
    idempotencyEpoch: '1',
    optionalTables: {
      lineDimensions: true,
      invoiceGlPostings: true,
      invoiceLineRevenueAccounts: true,
    },
    linked: input.linked ?? {
      mode: 'synthetic',
      invoices: [],
      orders: [],
      pools: [],
    },
  }
}

export function buildPlannedAccountTypeIds(namespace: string): string[] {
  return DEFAULT_CHART_OF_ACCOUNTS_PL.map((typeSeed) => seedRecordId(namespace, 'account-type', typeSeed.number))
}

export function buildPlannedAccountIds(namespace: string, extraAccountCount: number): string[] {
  const ids: string[] = []
  for (const typeSeed of DEFAULT_CHART_OF_ACCOUNTS_PL) {
    for (const acc of typeSeed.accounts) {
      ids.push(seedRecordId(namespace, 'account', acc.number))
    }
  }
  for (const extra of buildExtraAccountSpecs(extraAccountCount)) {
    ids.push(seedRecordId(namespace, 'account', extra.number))
  }
  return ids
}

export async function readNextSequenceStart(db: PerfSeedDb, scope: SeedScope): Promise<number> {
  const maxEntryResult = await sql<{ max_seq: string | number | null }>`
    select max(sequence_number) as max_seq
    from journal_entries
    where tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
  `.execute(db)
  const seqResult = await sql<{ next_value: string | number }>`
    select next_value
    from journal_entry_sequences
    where tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
  `.execute(db)
  const maxEntrySeq = Number(maxEntryResult.rows[0]?.max_seq ?? 0)
  const nextSeqVal = Number(seqResult.rows[0]?.next_value ?? 1)
  return Math.max(1, maxEntrySeq + 1, nextSeqVal)
}

async function ensureCurrencies(
  db: PerfSeedDb,
  scope: SeedScope,
  namespace: string,
  now: Date,
): Promise<{ baseCurrency: CurrencyRef; foreignCurrency: CurrencyRef }> {
  const existingResult = await sql<RawCurrencyRow>`
    select id::text as id, code, name, decimal_places, is_base, is_active, deleted_at
    from currencies
    where tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
    order by code asc
  `.execute(db)

  const existing = existingResult.rows
  const nonDeletedBases = existing.filter((row) => row.deleted_at == null && row.is_base)
  if (nonDeletedBases.length > 1) {
    throw new Error(
      `Organization ${scope.organizationId} has ${nonDeletedBases.length} base currencies; ledger requires exactly one base currency.`,
    )
  }

  const byCode = new Map(existing.map((row) => [row.code.toUpperCase(), row]))
  let baseCurrency: CurrencyRef

  if (nonDeletedBases.length === 1) {
    const base = nonDeletedBases[0]
    if (!base.is_active) {
      await sql`
        update currencies
        set is_active = true, updated_at = ${now}
        where id = ${base.id}
          and tenant_id = ${scope.tenantId}
          and organization_id = ${scope.organizationId}
      `.execute(db)
    }
    baseCurrency = {
      id: base.id,
      code: base.code.toUpperCase(),
      name: base.name,
      decimalPlaces: Number(base.decimal_places ?? 2),
      isBase: true,
    }
  } else {
    const existingPln = byCode.get('PLN')
    if (existingPln) {
      await sql`
        update currencies
        set is_base = true, is_active = true, deleted_at = null, updated_at = ${now}
        where id = ${existingPln.id}
          and tenant_id = ${scope.tenantId}
          and organization_id = ${scope.organizationId}
      `.execute(db)
      baseCurrency = {
        id: existingPln.id,
        code: 'PLN',
        name: existingPln.name,
        decimalPlaces: Number(existingPln.decimal_places ?? 2),
        isBase: true,
      }
    } else {
      const id = seedRecordId(namespace, 'currency', 'PLN')
      await insertRows(
        db,
        'currencies',
        [
          {
            id,
            organization_id: scope.organizationId,
            tenant_id: scope.tenantId,
            code: 'PLN',
            name: 'Polish Zloty',
            symbol: 'zł',
            decimal_places: 2,
            is_base: true,
            is_active: true,
            created_at: now,
            updated_at: now,
            deleted_at: null,
          },
        ],
        { onConflict: { columns: ['id'] } },
      )
      baseCurrency = {
        id,
        code: 'PLN',
        name: 'Polish Zloty',
        decimalPlaces: 2,
        isBase: true,
      }
    }
  }

  const foreignCode = baseCurrency.code === 'EUR' ? 'USD' : 'EUR'
  const foreignMeta =
    foreignCode === 'EUR'
      ? { name: 'Euro', symbol: '€' }
      : { name: 'US Dollar', symbol: '$' }
  const existingForeign = byCode.get(foreignCode)
  let foreignCurrency: CurrencyRef
  if (existingForeign) {
    if (!existingForeign.is_active || existingForeign.deleted_at != null || existingForeign.is_base) {
      await sql`
        update currencies
        set is_base = false, is_active = true, deleted_at = null, updated_at = ${now}
        where id = ${existingForeign.id}
          and tenant_id = ${scope.tenantId}
          and organization_id = ${scope.organizationId}
      `.execute(db)
    }
    foreignCurrency = {
      id: existingForeign.id,
      code: foreignCode,
      name: existingForeign.name,
      decimalPlaces: Number(existingForeign.decimal_places ?? 2),
      isBase: false,
    }
  } else {
    const id = seedRecordId(namespace, 'currency', foreignCode)
    await insertRows(
      db,
      'currencies',
      [
        {
          id,
          organization_id: scope.organizationId,
          tenant_id: scope.tenantId,
          code: foreignCode,
          name: foreignMeta.name,
          symbol: foreignMeta.symbol,
          decimal_places: 2,
          is_base: false,
          is_active: true,
          created_at: now,
          updated_at: now,
          deleted_at: null,
        },
      ],
      { onConflict: { columns: ['id'] } },
    )
    foreignCurrency = {
      id,
      code: foreignCode,
      name: foreignMeta.name,
      decimalPlaces: 2,
      isBase: false,
    }
  }

  return { baseCurrency, foreignCurrency }
}

async function ensureFiscalPeriods(
  db: PerfSeedDb,
  scope: SeedScope,
  namespace: string,
  profile: LedgerPerfProfile,
  anchor: Date,
  now: Date,
): Promise<FiscalPeriodRef[]> {
  const planned = buildPlannedFiscalPeriods(namespace, profile, anchor)
  const existingResult = await sql<RawFiscalPeriodRow>`
    select id::text as id, start_date, end_date, is_locked
    from fiscal_periods
    where tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
      and deleted_at is null
    order by start_date asc
  `.execute(db)

  const existing = existingResult.rows.map((row) => ({
    id: row.id,
    startDate: toIsoDate(row.start_date),
    endDate: toIsoDate(row.end_date),
    isLocked: Boolean(row.is_locked),
  }))
  const byRange = new Map(existing.map((row) => [`${row.startDate}|${row.endDate}`, row]))
  const toInsert: SqlRow[] = []
  const resolved: FiscalPeriodRef[] = []

  for (const period of planned) {
    const match = byRange.get(`${period.startDate}|${period.endDate}`)
    if (match) {
      resolved.push(match)
      continue
    }
    const overlapping = existing.find(
      (row) => row.startDate <= period.endDate && row.endDate >= period.startDate,
    )
    if (overlapping) {
      throw new Error(
        `Existing fiscal period ${overlapping.startDate}..${overlapping.endDate} overlaps planned perf period ${period.startDate}..${period.endDate}. Target a fresh organization.`,
      )
    }
    toInsert.push({
      id: period.id,
      organization_id: scope.organizationId,
      tenant_id: scope.tenantId,
      start_date: period.startDate,
      end_date: period.endDate,
      is_locked: period.isLocked,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    })
    resolved.push(period)
  }

  if (toInsert.length > 0) {
    await insertRows(db, 'fiscal_periods', toInsert, { onConflict: { columns: ['id'] } })
  }
  return resolved
}

export async function ensureLedgerPerfSetup(input: {
  em: EntityManager
  db: PerfSeedDb
  scope: SeedScope
  namespace: string
  profile: LedgerPerfProfile
  anchor: Date
  owners: readonly string[]
  extraAccountCount: number
  costCenterCount: number
  journalEntryCount: number
  startingSequenceNumber: number
  linked: LedgerLinkedRefs
  schema: TableSchemaInfo
  now: Date
}): Promise<SetupResult> {
  const {
    db,
    scope,
    namespace,
    profile,
    anchor,
    owners,
    extraAccountCount,
    costCenterCount,
    journalEntryCount,
    startingSequenceNumber,
    linked,
    schema,
    now,
  } = input

  const { baseCurrency, foreignCurrency } = await ensureCurrencies(db, scope, namespace, now)

  await insertRows(
    db,
    'ledger_account_groups',
    PL_DEFAULT_GROUPS.map((group) => ({
      id: seedRecordId(namespace, 'account-group', 'PL', group.code),
      organization_id: scope.organizationId,
      tenant_id: scope.tenantId,
      jurisdiction: 'PL',
      code: group.code,
      name: group.name,
      created_at: now,
    })),
    { onConflict: { columns: ['organization_id', 'tenant_id', 'jurisdiction', 'code'] } },
  )
  const groupResult = await sql<RawAccountGroupRow>`
    select id::text as id, jurisdiction, code, name
    from ledger_account_groups
    where tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
      and jurisdiction = 'PL'
    order by code asc
  `.execute(db)
  const groups: AccountGroupRef[] = groupResult.rows.map((row) => ({
    id: row.id,
    jurisdiction: row.jurisdiction,
    code: row.code,
    name: row.name,
  }))
  const groupIdByCode = new Map(groups.map((group) => [group.code, group.id]))

  const existingTypesResult = await sql<RawAccountTypeRow>`
    select id::text as id, number, name, normal_balance, account_group_id::text as account_group_id
    from ledger_account_types
    where tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
      and deleted_at is null
    order by number asc
  `.execute(db)
  const existingTypeByNumber = new Map(existingTypesResult.rows.map((row) => [row.number, row]))
  const typesToInsert: SqlRow[] = []
  const accountTypes: AccountTypeRef[] = []

  for (const typeSeed of DEFAULT_CHART_OF_ACCOUNTS_PL) {
    const existing = existingTypeByNumber.get(typeSeed.number)
    if (existing) {
      accountTypes.push({
        id: existing.id,
        number: existing.number,
        name: existing.name,
        normalBalance: existing.normal_balance,
        accountGroupId: existing.account_group_id,
      })
      continue
    }
    const id = seedRecordId(namespace, 'account-type', typeSeed.number)
    const accountGroupId = groupIdByCode.get(typeSeed.accountGroupCode) ?? null
    typesToInsert.push({
      id,
      organization_id: scope.organizationId,
      tenant_id: scope.tenantId,
      number: typeSeed.number,
      name: typeSeed.name,
      normal_balance: typeSeed.normalBalance,
      account_group_id: accountGroupId,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    })
    accountTypes.push({
      id,
      number: typeSeed.number,
      name: typeSeed.name,
      normalBalance: typeSeed.normalBalance,
      accountGroupId,
    })
  }
  if (typesToInsert.length > 0) {
    await insertRows(db, 'ledger_account_types', typesToInsert, { onConflict: { columns: ['id'] } })
  }
  const typeByNumber = new Map(accountTypes.map((type) => [type.number, type]))

  const existingAccountsResult = await sql<RawAccountRow>`
    select id::text as id, number, account_type_id::text as account_type_id,
           currency_id::text as currency_id, description
    from ledger_accounts
    where tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
      and deleted_at is null
    order by number asc
  `.execute(db)
  const existingAccountByNumber = new Map(existingAccountsResult.rows.map((row) => [row.number, row]))
  const accountsToInsert: SqlRow[] = []
  const accounts: AccountRef[] = []

  const addAccountSeed = (spec: {
    number: string
    typeNumber: string
    description: string
    currencyId: string | null
  }) => {
    const typeRef = typeByNumber.get(spec.typeNumber)
    if (!typeRef) return
    const existing = existingAccountByNumber.get(spec.number)
    if (existing) {
      if (spec.currencyId && existing.currency_id && existing.currency_id !== spec.currencyId) {
        throw new Error(
          `Existing ledger account ${spec.number} is pinned to currency ${existing.currency_id}, which conflicts with required currency ${spec.currencyId}. Target a fresh organization or align the account currency.`,
        )
      }
      accounts.push({
        id: existing.id,
        number: existing.number,
        accountTypeId: existing.account_type_id,
        typeNumber: typeRef.number,
        normalBalance: typeRef.normalBalance,
        currencyId: existing.currency_id,
        description: existing.description,
      })
      return
    }
    const id = seedRecordId(namespace, 'account', spec.number)
    accountsToInsert.push({
      id,
      organization_id: scope.organizationId,
      tenant_id: scope.tenantId,
      number: spec.number,
      account_type_id: typeRef.id,
      currency_id: spec.currencyId,
      description: spec.description,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    })
    accounts.push({
      id,
      number: spec.number,
      accountTypeId: typeRef.id,
      typeNumber: typeRef.number,
      normalBalance: typeRef.normalBalance,
      currencyId: spec.currencyId,
      description: spec.description,
    })
  }

  for (const typeSeed of DEFAULT_CHART_OF_ACCOUNTS_PL) {
    for (const acc of typeSeed.accounts) {
      const currencyId =
        acc.number === '130-1'
          ? baseCurrency.id
          : acc.number === '130-2'
            ? foreignCurrency.id
            : null
      addAccountSeed({
        number: acc.number,
        typeNumber: typeSeed.number,
        description: acc.description,
        currencyId,
      })
    }
  }
  for (const extra of buildExtraAccountSpecs(extraAccountCount)) {
    addAccountSeed({
      number: extra.number,
      typeNumber: extra.typeNumber,
      description: extra.description,
      currencyId: null,
    })
  }
  if (accountsToInsert.length > 0) {
    await insertRows(db, 'ledger_accounts', accountsToInsert, { onConflict: { columns: ['id'] } })
  }

  const periods = await ensureFiscalPeriods(db, scope, namespace, profile, anchor, now)

  const existingScopeStateResult = await sql<RawScopeStateRow>`
    select id::text as id, idempotency_epoch::text as idempotency_epoch,
           posting_base_currency_id::text as posting_base_currency_id
    from ledger_scope_states
    where tenant_id = ${scope.tenantId}
      and organization_id = ${scope.organizationId}
  `.execute(db)
  const existingScopeState = existingScopeStateResult.rows[0]
  if (
    existingScopeState?.posting_base_currency_id
    && existingScopeState.posting_base_currency_id !== baseCurrency.id
  ) {
    throw new Error(
      `Ledger scope is already fenced to base currency ${existingScopeState.posting_base_currency_id}, which differs from active base currency ${baseCurrency.id}.`,
    )
  }
  const scopeStateId = existingScopeState?.id ?? seedRecordId(namespace, 'scope-state')
  const idempotencyEpoch = existingScopeState?.idempotency_epoch ?? '1'
  await sql`
    insert into ledger_scope_states
      (id, tenant_id, organization_id, idempotency_epoch, report_revision,
       idempotency_key_required, key_required_since, posting_base_currency_id,
       base_currency_attested_at, created_at, updated_at)
    values
      (${scopeStateId}, ${scope.tenantId}, ${scope.organizationId}, ${idempotencyEpoch}::bigint, 1::bigint,
       true, ${anchor}, ${baseCurrency.id}, ${anchor}, ${now}, ${now})
    on conflict (tenant_id, organization_id) do update set
      idempotency_key_required = true,
      key_required_since = coalesce(ledger_scope_states.key_required_since, excluded.key_required_since),
      posting_base_currency_id = coalesce(ledger_scope_states.posting_base_currency_id, excluded.posting_base_currency_id),
      base_currency_attested_at = coalesce(ledger_scope_states.base_currency_attested_at, excluded.base_currency_attested_at),
      updated_at = excluded.updated_at
  `.execute(db)

  const sequenceRowId = seedRecordId(namespace, 'journal-entry-sequence')
  const nextSequenceAfterSeed = startingSequenceNumber + journalEntryCount
  await sql`
    insert into journal_entry_sequences (id, organization_id, tenant_id, next_value, created_at)
    values (${sequenceRowId}, ${scope.organizationId}, ${scope.tenantId}, ${nextSequenceAfterSeed}::bigint, ${now})
    on conflict (organization_id, tenant_id) do update set
      next_value = greatest(journal_entry_sequences.next_value, excluded.next_value)
  `.execute(db)

  const optionalTables: OptionalTableAvailability = {
    lineDimensions: schema.columns.has('journal_entry_line_dimensions'),
    invoiceGlPostings: schema.columns.has('sales_invoice_gl_postings'),
    invoiceLineRevenueAccounts: schema.columns.has('sales_invoice_line_revenue_accounts'),
  }

  return {
    refs: {
      baseCurrency,
      foreignCurrency,
      periods,
      groups,
      accountTypes,
      accounts,
      owners: [...owners],
      costCenterIds: buildCostCenterIds(namespace, costCenterCount),
      startingSequenceNumber,
      idempotencyEpoch,
      optionalTables,
      linked,
    },
    setupCounts: {
      fiscalPeriods: periods.length,
      accountGroups: groups.length,
      accountTypes: accountTypes.length,
      accounts: accounts.length,
      journalEntrySequences: 1,
      scopeStates: 1,
    },
  }
}
