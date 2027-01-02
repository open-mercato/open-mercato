import { formatAmountUnits, parseAmountUnits } from '../../lib/decimalAmount'
import { readReportAmount, type ReportMoney } from './reportAmount'

export type TrialBalanceApiRow = {
  rowKind: 'type' | 'account'
  accountTypeId: string
  accountTypeNumber: string
  accountId: string | null
  accountNumber: string | null
  description: string | null
  normalBalance: 'DEBIT' | 'CREDIT'
  openingBalance: string
  periodDebit: string
  periodCredit: string
  ytdDebit: string
  ytdCredit: string
  closingBalance: string
}

export type TrialBalanceTotals = { periodDebit: string; periodCredit: string; ytdDebit: string; ytdCredit: string }

const ROW_AMOUNT_FIELDS = ['openingBalance', 'periodDebit', 'periodCredit', 'ytdDebit', 'ytdCredit', 'closingBalance'] as const
const TOTAL_AMOUNT_FIELDS = ['periodDebit', 'periodCredit', 'ytdDebit', 'ytdCredit'] as const

type RowAmountField = (typeof ROW_AMOUNT_FIELDS)[number]
type TotalAmountField = (typeof TOTAL_AMOUNT_FIELDS)[number]

export type TrialBalanceResponseRow = Omit<TrialBalanceApiRow, RowAmountField> & Record<RowAmountField, ReportMoney>

export type TrialBalanceResponsePage = Omit<TrialBalancePage, 'rows' | 'totals'> & {
  rows: TrialBalanceResponseRow[]
  totals: Record<TotalAmountField, ReportMoney>
}

function readAmounts<Field extends string>(source: Record<Field, unknown>, fields: readonly Field[]): Record<Field, string> | null {
  const amounts = {} as Record<Field, string>
  for (const field of fields) {
    const amount = readReportAmount(source[field])
    if (amount === null) return null
    amounts[field] = amount
  }
  return amounts
}

export function normalizeTrialBalancePage(page: TrialBalanceResponsePage): TrialBalancePage | null {
  if (!page.totals || !Array.isArray(page.rows)) return null
  const totals = readAmounts(page.totals, TOTAL_AMOUNT_FIELDS)
  if (!totals) return null
  const rows: TrialBalanceApiRow[] = []
  for (const row of page.rows) {
    const amounts = readAmounts(row, ROW_AMOUNT_FIELDS)
    if (!amounts) return null
    rows.push({ ...row, ...amounts })
  }
  return { ...page, rows, totals }
}

export type TrialBalancePage = {
  periodId: string
  periodStart: string
  periodEnd: string
  fiscalYearStart: string
  fiscalYearEnd: string
  currencyId: string
  reportVersion: string
  zeroSumCheck: boolean
  totals: TrialBalanceTotals
  rows: TrialBalanceApiRow[]
  page: number
  totalPages: number
}

type Figures = Pick<TrialBalanceApiRow, 'openingBalance' | 'periodDebit' | 'periodCredit' | 'ytdDebit' | 'ytdCredit' | 'closingBalance'>

export type TrialBalanceAccountRow = Figures & {
  kind: 'account'
  id: string
  label: string
  normalBalance: 'DEBIT' | 'CREDIT'
}

export type TrialBalanceTypeRow = Figures & {
  kind: 'type'
  id: string
  label: string
  normalBalance: 'DEBIT' | 'CREDIT'
  accountCount: number
  subRows: TrialBalanceAccountRow[]
}

export type TrialBalanceRow = TrialBalanceTypeRow | TrialBalanceAccountRow

const ZERO_FIGURES: Figures = {
  openingBalance: '0.0000',
  periodDebit: '0.0000',
  periodCredit: '0.0000',
  ytdDebit: '0.0000',
  ytdCredit: '0.0000',
  closingBalance: '0.0000',
}

const figuresOf = (row: TrialBalanceApiRow): Figures => ({
  openingBalance: row.openingBalance,
  periodDebit: row.periodDebit,
  periodCredit: row.periodCredit,
  ytdDebit: row.ytdDebit,
  ytdCredit: row.ytdCredit,
  closingBalance: row.closingBalance,
})

export function buildTrialBalanceRows(rows: TrialBalanceApiRow[]): TrialBalanceTypeRow[] {
  const groups = new Map<string, TrialBalanceTypeRow>()
  const groupFor = (row: TrialBalanceApiRow): TrialBalanceTypeRow => {
    const existing = groups.get(row.accountTypeId)
    if (existing) return existing
    const created: TrialBalanceTypeRow = {
      kind: 'type',
      id: `type:${row.accountTypeId}`,
      label: row.accountTypeNumber,
      normalBalance: row.normalBalance,
      accountCount: 0,
      subRows: [],
      ...ZERO_FIGURES,
    }
    groups.set(row.accountTypeId, created)
    return created
  }
  for (const row of rows) {
    const group = groupFor(row)
    if (row.rowKind === 'type') {
      Object.assign(group, figuresOf(row), {
        label: row.description ? `${row.accountTypeNumber} ${row.description}` : row.accountTypeNumber,
        normalBalance: row.normalBalance,
      })
      continue
    }
    const number = row.accountNumber ?? row.accountId ?? ''
    group.subRows.push({
      kind: 'account',
      id: row.accountId ?? `${row.accountTypeId}:${number}`,
      label: row.description ? `${number} ${row.description}` : number,
      normalBalance: row.normalBalance,
      ...figuresOf(row),
    })
    group.accountCount = group.subRows.length
  }
  return [...groups.values()]
}

export function countTrialBalanceAccounts(rows: TrialBalanceTypeRow[]): number {
  return rows.reduce((sum, row) => sum + row.accountCount, 0)
}

export function formatReportAmount(value: string, locale?: string): string {
  return formatAmountUnits(parseAmountUnits(value), locale)
}

export type TrialBalanceProblem =
  | 'report_changed'
  | 'reporting_not_activated'
  | 'report_hierarchy_invalid'
  | 'report_future_date_unsupported'
  | 'go_live_reporting_unsupported'
  | 'accounting_policy_unavailable'
  | 'fiscal_year_unavailable'
  | 'period_not_found'
  | 'organization_required'
  | 'forbidden'
  | 'failed'

const KNOWN_CODES = new Set<TrialBalanceProblem>([
  'report_changed',
  'reporting_not_activated',
  'report_hierarchy_invalid',
  'report_future_date_unsupported',
  'go_live_reporting_unsupported',
  'accounting_policy_unavailable',
  'fiscal_year_unavailable',
  'period_not_found',
  'organization_required',
])

export function classifyTrialBalanceFailure(status: number, body: unknown): TrialBalanceProblem {
  if (status === 403) return 'forbidden'
  const code = body && typeof body === 'object' ? (body as { error?: unknown }).error : null
  if (typeof code === 'string' && KNOWN_CODES.has(code as TrialBalanceProblem)) return code as TrialBalanceProblem
  if (status === 409) return 'report_changed'
  if (status === 503) return 'reporting_not_activated'
  return 'failed'
}

export type PeriodOption = { id: string; organizationId: string; startDate: string; endDate: string; isLocked: boolean }

export function periodsOfOrganization(periods: PeriodOption[], organizationId: string): PeriodOption[] {
  return periods.filter((period) => period.organizationId === organizationId)
}

export function defaultReportPeriod(periods: PeriodOption[], today: string): PeriodOption | null {
  const ordered = [...periods].sort((left, right) => right.endDate.localeCompare(left.endDate))
  return ordered.find((period) => period.endDate <= today) ?? ordered[0] ?? null
}
