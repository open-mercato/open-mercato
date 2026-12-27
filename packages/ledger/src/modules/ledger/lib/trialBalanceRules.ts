// Pure rules of the Phase 1 trial balance (ZSiO) pilot: fiscal-year
// resolution, the go-live restriction and row assembly. Kept free of I/O so
// they are unit-tested directly.
//
// Spec: .ai/specs/2026-09-09-general-ledger-account-balances.md, "Phase 1
// reporting pilot". Working interpretations marked ⚠ are recorded in
// ~/drafts/om-mvp-status/tb-step1.md and need human confirmation.

import type { Currency, Money } from '@open-mercato/shared/lib/money'
import type { LedgerNormalBalance } from '../data/entities'
import {
  EMPTY_TURNOVER,
  computeAccountFigures,
  type AccountFigures,
  type AccountTurnoverUnits,
} from './accountBalances'

export const FISCAL_YEAR_MONTHS = 12

export type PeriodRange = { id: string; startDate: string; endDate: string }

export type FiscalYear = { startDate: string; endDate: string }

function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00.000Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function addMonths(day: string, months: number): string {
  const [year, month] = day.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1 + months, 1))
  return date.toISOString().slice(0, 10)
}

function monthsBetween(fromFirstOfMonth: string, day: string): number {
  const [fromYear, fromMonth] = fromFirstOfMonth.split('-').map(Number)
  const [year, month] = day.split('-').map(Number)
  return (year - fromYear) * 12 + (month - fromMonth)
}

/**
 * ⚠ Working rule (c): the fiscal year of a period is derived from the
 * organization's existing periods. Take the maximal run of contiguous periods
 * (each starting the day after the previous one ends) that contains the
 * target; starting from the run's first day (a first of a month), cut it into
 * consecutive 12-month years. The target must lie wholly inside one of them.
 * Returns null when no unambiguous year exists (unknown target, overlapping
 * periods, a run not starting on the first of a month, a period that crosses
 * a 12-month boundary).
 */
export function resolveFiscalYear(periods: PeriodRange[], targetId: string): FiscalYear | null {
  const sorted = [...periods].sort((left, right) => left.startDate.localeCompare(right.startDate) || left.id.localeCompare(right.id))
  const targetIndex = sorted.findIndex((period) => period.id === targetId)
  if (targetIndex < 0) return null
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index].startDate <= sorted[index - 1].endDate) return null
  }
  let runStart = targetIndex
  while (runStart > 0 && addDays(sorted[runStart - 1].endDate, 1) === sorted[runStart].startDate) runStart -= 1
  const anchor = sorted[runStart].startDate
  if (!anchor.endsWith('-01')) return null
  const target = sorted[targetIndex]
  const yearOffset = Math.floor(monthsBetween(anchor, target.startDate) / FISCAL_YEAR_MONTHS)
  const startDate = addMonths(anchor, yearOffset * FISCAL_YEAR_MONTHS)
  const endDate = addDays(addMonths(startDate, FISCAL_YEAR_MONTHS), -1)
  if (target.startDate < startDate || target.endDate > endDate) return null
  return { startDate, endDate }
}

/**
 * ⚠ Working rule (a): go-live is the scope's first accounting date with a
 * posting. A period is reportable only when it starts strictly after that day,
 * so the period containing the go-live postings (and anything before it) is
 * refused; later periods of the same fiscal year are allowed and their opening
 * and year-to-date figures include the go-live postings. With no postings at
 * all there is no go-live and nothing is reportable.
 */
export function isGoLiveReportable(goLiveDate: string | null, periodStart: string): boolean {
  return goLiveDate !== null && periodStart > goLiveDate
}

export type ChartType = { id: string; number: string; name: string; normalBalance: LedgerNormalBalance }
export type ChartAccount = { id: string; number: string; description: string | null; accountTypeId: string }

export type TrialBalanceRow<Amount = Money> = AccountFigures<Amount> & {
  rowKind: 'type' | 'account'
  accountTypeId: string
  accountTypeNumber: string
  accountId: string | null
  accountNumber: string | null
  description: string | null
  normalBalance: LedgerNormalBalance
  parentAccountId: null
}

export type TrialBalanceTotals<Amount = Money> = Pick<AccountFigures<Amount>, 'periodDebit' | 'periodCredit' | 'ytdDebit' | 'ytdCredit'>

function addTurnover(left: AccountTurnoverUnits, right: AccountTurnoverUnits): AccountTurnoverUnits {
  return {
    openingDebit: left.openingDebit + right.openingDebit,
    openingCredit: left.openingCredit + right.openingCredit,
    periodDebit: left.periodDebit + right.periodDebit,
    periodCredit: left.periodCredit + right.periodCredit,
    ytdDebit: left.ytdDebit + right.ytdDebit,
    ytdCredit: left.ytdCredit + right.ytdCredit,
  }
}

const byNumberThenId = (left: { number: string; id: string }, right: { number: string; id: string }) =>
  left.number.localeCompare(right.number, 'en', { numeric: true }) || left.id.localeCompare(right.id)

/**
 * Orders the report as: each account type (by number) followed by its
 * accounts (by number). A type row's figures are computed from the sum of its
 * accounts' raw turnover, so each posting is counted once on its account and
 * the type row is a summary, never an extra contribution.
 */
export function assembleTrialBalanceRows(
  types: ChartType[],
  accounts: ChartAccount[],
  turnovers: Map<string, AccountTurnoverUnits>,
  currency: Currency,
): TrialBalanceRow[] {
  const accountsByType = new Map<string, ChartAccount[]>()
  for (const account of accounts) {
    const list = accountsByType.get(account.accountTypeId) ?? []
    list.push(account)
    accountsByType.set(account.accountTypeId, list)
  }
  const rows: TrialBalanceRow[] = []
  for (const type of [...types].sort(byNumberThenId)) {
    const members = (accountsByType.get(type.id) ?? []).sort(byNumberThenId)
    const typeTurnover = members.reduce((sum, account) => addTurnover(sum, turnovers.get(account.id) ?? EMPTY_TURNOVER), EMPTY_TURNOVER)
    rows.push({
      rowKind: 'type',
      accountTypeId: type.id,
      accountTypeNumber: type.number,
      accountId: null,
      accountNumber: null,
      description: type.name,
      normalBalance: type.normalBalance,
      parentAccountId: null,
      ...computeAccountFigures(typeTurnover, type.normalBalance, currency),
    })
    for (const account of members) {
      rows.push({
        rowKind: 'account',
        accountTypeId: type.id,
        accountTypeNumber: type.number,
        accountId: account.id,
        accountNumber: account.number,
        description: account.description,
        normalBalance: type.normalBalance,
        parentAccountId: null,
        ...computeAccountFigures(turnovers.get(account.id) ?? EMPTY_TURNOVER, type.normalBalance, currency),
      })
    }
  }
  return rows
}

/**
 * Checks that every account with postings is a live account of a live type,
 * and that the per-account turnover adds up to the independent journal
 * totals. Any mismatch means the report would drop or invent figures.
 */
export function isChartConsistent(
  types: ChartType[],
  accounts: ChartAccount[],
  turnovers: Map<string, AccountTurnoverUnits>,
  journalTotals: AccountTurnoverUnits,
): boolean {
  const typeIds = new Set(types.map((type) => type.id))
  if (accounts.some((account) => !typeIds.has(account.accountTypeId))) return false
  const accountIds = new Set(accounts.map((account) => account.id))
  let summed = EMPTY_TURNOVER
  for (const [accountId, turnover] of turnovers) {
    if (!accountIds.has(accountId)) return false
    summed = addTurnover(summed, turnover)
  }
  return (Object.keys(summed) as Array<keyof AccountTurnoverUnits>).every((key) => summed[key] === journalTotals[key])
}

export function isZeroSum(totals: AccountTurnoverUnits): boolean {
  return (
    totals.periodDebit === totals.periodCredit
    && totals.ytdDebit === totals.ytdCredit
    && totals.openingDebit === totals.openingCredit
  )
}
