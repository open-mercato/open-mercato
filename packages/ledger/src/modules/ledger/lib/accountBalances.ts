// Account balance arithmetic shared by the account balance read and the
// trial balance (ZSiO). See .ai/specs/2026-09-09-general-ledger-account-balances.md,
// "Phase 1 reporting pilot" and Design decisions ("Balance sign follows
// `normalBalance`", "Opening balance as of a date is not a stored concept").
//
// Every figure is computed from posted journal lines, filtered by the
// accounting date (`journal_entries.operation_date`), never by `posted_at`.
// Sums are exact: PostgreSQL `numeric` aggregates are read back as text and
// handled as bigint units of 1/10 000, never as a JS `number`.

import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createMoney, CurrencyNotResolvedError, InvalidMoneySnapshotError, resolveCurrency, restoreMoney, serializeMoney, type Currency, type Money, type MoneyInput } from '@open-mercato/shared/lib/money'
import { IsolationLevel } from '@mikro-orm/core'
import { AMOUNT_SCALE_DIGITS, parseAmountUnits } from './decimalAmount'
import type { LedgerNormalBalance } from '../data/entities'

const SCALE = BigInt(10) ** BigInt(AMOUNT_SCALE_DIGITS)
const ZERO = BigInt(0)

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** Raw debit/credit sums for one account, in units of 1/10 000. */
export type AccountTurnoverUnits = {
  openingDebit: bigint
  openingCredit: bigint
  periodDebit: bigint
  periodCredit: bigint
  ytdDebit: bigint
  ytdCredit: bigint
}

/** ZSiO figures for one account in its organization’s base currency. */
export type AccountFigures<Amount = Money> = {
  openingBalance: Amount
  periodDebit: Amount
  periodCredit: Amount
  ytdDebit: Amount
  ytdCredit: Amount
  closingBalance: Amount
}

/**
 * Inclusive accounting-date window. `yearStart <= periodStart <= periodEnd`.
 * Opening covers `operation_date < periodStart`, the period covers
 * `periodStart..periodEnd`, year-to-date covers `yearStart..periodEnd` and the
 * closing balance covers everything through `periodEnd`.
 */
export type BalanceWindow = {
  yearStart: string
  periodStart: string
  periodEnd: string
}

export type BalanceScope = {
  tenantId: string
  organizationId: string
}

export const EMPTY_TURNOVER: AccountTurnoverUnits = Object.freeze({
  openingDebit: ZERO,
  openingCredit: ZERO,
  periodDebit: ZERO,
  periodCredit: ZERO,
  ytdDebit: ZERO,
  ytdCredit: ZERO,
})

/**
 * Canonical wire form of an amount: base-10, exactly four fractional digits,
 * no exponent, no leading plus, no leading integer zeroes and `0.0000`
 * rather than a negative zero (spec, API Contracts → "Exact monetary values").
 */
export function formatCanonicalAmount(units: bigint): string {
  const negative = units < ZERO
  const absolute = negative ? -units : units
  const whole = absolute / SCALE
  const fraction = (absolute % SCALE).toString().padStart(AMOUNT_SCALE_DIGITS, '0')
  return `${negative ? '-' : ''}${whole.toString()}.${fraction}`
}

/**
 * Balance on the account's normal side: debit minus credit for a
 * `DEBIT`-normal account, credit minus debit for a `CREDIT`-normal one.
 */
export function signedBalance(debit: bigint, credit: bigint, normalBalance: LedgerNormalBalance): bigint {
  return normalBalance === 'CREDIT' ? credit - debit : debit - credit
}

/**
 * Opening, period turnover, year-to-date turnover and closing balance for one
 * account. The closing balance is the opening balance plus the period's net
 * movement on the account's normal side, which equals the balance of every
 * line through `periodEnd`.
 */
export function computeAccountFigures(
  turnover: AccountTurnoverUnits,
  normalBalance: LedgerNormalBalance,
  currency: Currency,
): AccountFigures {
  const opening = signedBalance(turnover.openingDebit, turnover.openingCredit, normalBalance)
  const closing = opening + signedBalance(turnover.periodDebit, turnover.periodCredit, normalBalance)
  return {
    openingBalance: createMoney(formatCanonicalAmount(opening), currency),
    periodDebit: createMoney(formatCanonicalAmount(turnover.periodDebit), currency),
    periodCredit: createMoney(formatCanonicalAmount(turnover.periodCredit), currency),
    ytdDebit: createMoney(formatCanonicalAmount(turnover.ytdDebit), currency),
    ytdCredit: createMoney(formatCanonicalAmount(turnover.ytdCredit), currency),
    closingBalance: createMoney(formatCanonicalAmount(closing), currency),
  }
}

export async function resolveReportCurrency(
  container: AppContainer,
  em: EntityManager,
  scope: BalanceScope,
  currencyId: string,
): Promise<Currency | null> {
  const [base] = await em.execute<Array<{ code: string; decimal_places: number; is_active: boolean }>>(
    `select code, decimal_places, is_active from currencies c
      where id = ? and tenant_id = ? and organization_id = ? and is_base and deleted_at is null
        and (is_active or (
          exists(select 1 from ledger_scope_states s where s.tenant_id = c.tenant_id and s.organization_id = c.organization_id
                   and s.posting_base_currency_id = c.id)
          and exists(select 1 from journal_entries j where j.tenant_id = c.tenant_id and j.organization_id = c.organization_id)
        ))`,
    [currencyId, scope.tenantId, scope.organizationId],
  )
  if (!base) return null
  if (!base.is_active) {
    try {
      return restoreMoney({ amount: '0', currencyCode: base.code, currencyDecimalPlaces: base.decimal_places }).currency
    } catch (error) {
      if (error instanceof InvalidMoneySnapshotError) return null
      throw error
    }
  }
  const snapshot = container.createScope().register({ em: asValue(em) })
  try {
    return await resolveCurrency(snapshot, { ...scope, code: base.code })
  } catch (error) {
    if (error instanceof CurrencyNotResolvedError) return null
    throw error
  } finally {
    await snapshot.dispose()
  }
}

export function serializeReportMoney(value: Money): MoneyInput {
  const { amount, currencyCode } = serializeMoney(value)
  const [whole, fraction = ''] = amount.split('.')
  return { amount: `${whole}.${fraction.padEnd(AMOUNT_SCALE_DIGITS, '0')}`, currencyCode }
}

export function isIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

/** Throws (internal error) when the window is not ordered `yearStart <= periodStart <= periodEnd`. */
export function assertBalanceWindow(window: BalanceWindow): void {
  const { yearStart, periodStart, periodEnd } = window
  if (!isIsoDate(yearStart) || !isIsoDate(periodStart) || !isIsoDate(periodEnd)) {
    throw new Error('[internal] Balance window dates must be ISO calendar dates (YYYY-MM-DD)')
  }
  if (yearStart > periodStart || periodStart > periodEnd) {
    throw new Error('[internal] Balance window must satisfy yearStart <= periodStart <= periodEnd')
  }
}

/** Window for a plain "balance as of a day" read: only the closing figure is meaningful. */
export function asOfWindow(asOf: string): BalanceWindow {
  return { yearStart: asOf, periodStart: asOf, periodEnd: asOf }
}

type TurnoverRow = {
  account_id: string
  opening_debit: string | null
  opening_credit: string | null
  period_debit: string | null
  period_credit: string | null
  ytd_debit: string | null
  ytd_credit: string | null
}

/**
 * Sums posted journal lines per account inside `scope` for `window`, in one
 * set-based statement. With `accountId` the statement reads only that
 * account's lines; without it every account with at least one line through
 * `periodEnd` is returned (accounts without lines are absent from the map and
 * should be treated as `EMPTY_TURNOVER`).
 *
 * Must run on the transactional `em` handed out by `runInReportSnapshot`, so
 * the account lookup, the base currency and these sums come from one
 * snapshot. Uses `em.execute`, which follows the transaction context.
 */
export async function loadAccountTurnovers(
  em: EntityManager,
  scope: BalanceScope,
  window: BalanceWindow,
  options: { accountId?: string } = {},
): Promise<Map<string, AccountTurnoverUnits>> {
  assertBalanceWindow(window)
  const params: unknown[] = [
    window.periodStart, window.periodStart,
    window.periodStart, window.periodEnd, window.periodStart, window.periodEnd,
    window.yearStart, window.periodEnd, window.yearStart, window.periodEnd,
    scope.tenantId, scope.organizationId, window.periodEnd,
  ]
  let accountPredicate = ''
  if (options.accountId) {
    accountPredicate = 'and l.account_id = ?'
    params.push(options.accountId)
  }
  // The join repeats the scope on both tables: a line and its entry always
  // share one, but the predicate keeps a mismatched row out rather than
  // trusting that invariant.
  const rows = await em.execute<TurnoverRow[]>(
    `select l.account_id,
        sum(l.debit) filter (where e.operation_date < ?::date)::text as opening_debit,
        sum(l.credit) filter (where e.operation_date < ?::date)::text as opening_credit,
        sum(l.debit) filter (where e.operation_date between ?::date and ?::date)::text as period_debit,
        sum(l.credit) filter (where e.operation_date between ?::date and ?::date)::text as period_credit,
        sum(l.debit) filter (where e.operation_date between ?::date and ?::date)::text as ytd_debit,
        sum(l.credit) filter (where e.operation_date between ?::date and ?::date)::text as ytd_credit
      from journal_entry_lines l
      join journal_entries e
        on e.id = l.journal_entry_id
       and e.tenant_id = l.tenant_id
       and e.organization_id = l.organization_id
      where l.tenant_id = ?
        and l.organization_id = ?
        and e.operation_date <= ?::date
        ${accountPredicate}
      group by l.account_id`,
    params,
  )
  const result = new Map<string, AccountTurnoverUnits>()
  for (const row of rows) {
    result.set(String(row.account_id), {
      openingDebit: parseAmountUnits(row.opening_debit),
      openingCredit: parseAmountUnits(row.opening_credit),
      periodDebit: parseAmountUnits(row.period_debit),
      periodCredit: parseAmountUnits(row.period_credit),
      ytdDebit: parseAmountUnits(row.ytd_debit),
      ytdCredit: parseAmountUnits(row.ytd_credit),
    })
  }
  return result
}

/**
 * Runs `work` in a `REPEATABLE READ`, read-only transaction so every read it
 * makes (scope lookups, the trusted day and the sums) sees one database
 * snapshot. The transaction never writes, so nothing is emitted and nothing
 * needs an after-commit hook.
 */
export async function runInReportSnapshot<T>(em: EntityManager, work: (tem: EntityManager) => Promise<T>): Promise<T> {
  return em.fork().transactional(
    async (tem) => work(tem as EntityManager),
    { isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true },
  )
}

/**
 * The database's current UTC calendar day, read inside the report snapshot.
 * `now()` is the transaction start time, so the day cannot move forward
 * while the snapshot is open.
 */
export async function readSnapshotUtcDay(em: EntityManager): Promise<string> {
  const rows = await em.execute<Array<{ today: string }>>(`select to_char((now() at time zone 'utc')::date, 'YYYY-MM-DD') as today`)
  const today = rows[0]?.today
  if (!today || !isIsoDate(today)) throw new Error('[internal] Could not read the database UTC day')
  return today
}

/**
 * Debit and credit sums over every posted line of the scope for `window`,
 * straight from the journal: no join to the chart of accounts and no grouping.
 * Used as the independent side of the trial-balance reconciliation and for
 * the zero-sum check. Same snapshot and transaction rules as
 * `loadAccountTurnovers`.
 */
export async function loadJournalTotals(
  em: EntityManager,
  scope: BalanceScope,
  window: BalanceWindow,
): Promise<AccountTurnoverUnits> {
  assertBalanceWindow(window)
  const rows = await em.execute<Array<Omit<TurnoverRow, 'account_id'>>>(
    `select
        sum(l.debit) filter (where e.operation_date < ?::date)::text as opening_debit,
        sum(l.credit) filter (where e.operation_date < ?::date)::text as opening_credit,
        sum(l.debit) filter (where e.operation_date between ?::date and ?::date)::text as period_debit,
        sum(l.credit) filter (where e.operation_date between ?::date and ?::date)::text as period_credit,
        sum(l.debit) filter (where e.operation_date between ?::date and ?::date)::text as ytd_debit,
        sum(l.credit) filter (where e.operation_date between ?::date and ?::date)::text as ytd_credit
      from journal_entry_lines l
      join journal_entries e
        on e.id = l.journal_entry_id
       and e.tenant_id = l.tenant_id
       and e.organization_id = l.organization_id
      where l.tenant_id = ?
        and l.organization_id = ?
        and e.operation_date <= ?::date`,
    [
      window.periodStart, window.periodStart,
      window.periodStart, window.periodEnd, window.periodStart, window.periodEnd,
      window.yearStart, window.periodEnd, window.yearStart, window.periodEnd,
      scope.tenantId, scope.organizationId, window.periodEnd,
    ],
  )
  const row = rows[0]
  return {
    openingDebit: parseAmountUnits(row?.opening_debit),
    openingCredit: parseAmountUnits(row?.opening_credit),
    periodDebit: parseAmountUnits(row?.period_debit),
    periodCredit: parseAmountUnits(row?.period_credit),
    ytdDebit: parseAmountUnits(row?.ytd_debit),
    ytdCredit: parseAmountUnits(row?.ytd_credit),
  }
}

/** First accounting date with a posting in the scope, or null when nothing is posted. */
export async function readFirstPostingDate(em: EntityManager, scope: BalanceScope): Promise<string | null> {
  const rows = await em.execute<Array<{ first_day: string | null }>>(
    `select to_char(min(operation_date), 'YYYY-MM-DD') as first_day
       from journal_entries
      where tenant_id = ? and organization_id = ?`,
    [scope.tenantId, scope.organizationId],
  )
  return rows[0]?.first_day ?? null
}
