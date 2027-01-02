import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { formatCsvCell } from '@open-mercato/shared/lib/crud/exporters'
import { AMOUNT_SCALE_DIGITS, parseAmountUnits } from '../../lib/decimalAmount'
import type { TrialBalanceApiRow, TrialBalanceTotals } from './trialBalanceView'

export type CsvAmountScale = 2 | 4

export type TrialBalanceCsvInput = {
  rows: TrialBalanceApiRow[]
  totals: TrialBalanceTotals
  zeroSumCheck: boolean
  organizationName: string | null
  periodLabel: string
  periodStart: string
  periodEnd: string
  fiscalYearStart: string
  fiscalYearEnd: string
  currencyCode: string | null
  generatedAt: Date
}

const BOM = '﻿'
const SEPARATOR = ';'
const LINE_END = '\r\n'
const UNIT_SCALE = BigInt(10) ** BigInt(AMOUNT_SCALE_DIGITS)
const TWO_DECIMAL_STEP = BigInt(10) ** BigInt(AMOUNT_SCALE_DIGITS - 2)
const ZERO = BigInt(0)

const ROW_AMOUNT_FIELDS = ['openingBalance', 'periodDebit', 'periodCredit', 'ytdDebit', 'ytdCredit', 'closingBalance'] as const
const TOTAL_AMOUNT_FIELDS = ['periodDebit', 'periodCredit', 'ytdDebit', 'ytdCredit'] as const

export function csvAmountScale(rows: TrialBalanceApiRow[], totals: TrialBalanceTotals): CsvAmountScale {
  const amounts = [
    ...rows.flatMap((row) => ROW_AMOUNT_FIELDS.map((field) => row[field])),
    ...TOTAL_AMOUNT_FIELDS.map((field) => totals[field]),
  ]
  return amounts.some((amount) => parseAmountUnits(amount) % TWO_DECIMAL_STEP !== ZERO) ? 4 : 2
}

export function formatCsvAmount(value: string, scale: CsvAmountScale): string {
  const units = parseAmountUnits(value)
  const absolute = units < ZERO ? -units : units
  const whole = absolute / UNIT_SCALE
  const fraction = (absolute % UNIT_SCALE).toString().padStart(AMOUNT_SCALE_DIGITS, '0').slice(0, scale)
  return `${units < ZERO ? '-' : ''}${whole.toString()},${fraction}`
}

export function csvTextCell(value: string | null | undefined): string {
  return formatCsvCell(value ?? '')
}

export function orderTrialBalanceRows(rows: TrialBalanceApiRow[]): TrialBalanceApiRow[] {
  const groups = new Map<string, { type: TrialBalanceApiRow | null; accounts: TrialBalanceApiRow[] }>()
  for (const row of rows) {
    const group = groups.get(row.accountTypeId) ?? { type: null, accounts: [] }
    groups.set(row.accountTypeId, group)
    if (row.rowKind === 'type') group.type = row
    else group.accounts.push(row)
  }
  return [...groups.values()].flatMap((group) => (group.type ? [group.type, ...group.accounts] : group.accounts))
}

function formatGeneratedAt(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

export function buildTrialBalanceCsv(input: TrialBalanceCsvInput, t: TranslateFn): string {
  const scale = csvAmountScale(input.rows, input.totals)
  const line = (cells: string[]) => cells.join(SEPARATOR)
  const meta = (label: string, value: string) => line([csvTextCell(label), csvTextCell(value)])
  const lines: string[] = [
    line([csvTextCell(t('ledger.reports.trialBalance.page.title', 'Trial balance'))]),
    meta(t('ledger.reports.trialBalance.export.organization', 'Organization'), input.organizationName ?? ''),
    meta(t('ledger.reports.trialBalance.export.period', 'Period'), `${input.periodLabel} (${input.periodStart} – ${input.periodEnd})`),
    meta(t('ledger.reports.trialBalance.export.fiscalYear', 'Fiscal year'), `${input.fiscalYearStart} – ${input.fiscalYearEnd}`),
    meta(t('ledger.reports.trialBalance.export.currency', 'Currency'), input.currencyCode ?? ''),
    meta(t('ledger.reports.trialBalance.export.generatedAt', 'Generated'), formatGeneratedAt(input.generatedAt)),
    meta(
      t('ledger.reports.trialBalance.export.zeroSumCheck', 'Debits equal credits'),
      input.zeroSumCheck ? t('ledger.reports.trialBalance.export.yes', 'Yes') : t('ledger.reports.trialBalance.export.no', 'No'),
    ),
    '',
    line([
      t('ledger.reports.trialBalance.export.columns.kind', 'Row'),
      t('ledger.reports.trialBalance.export.columns.number', 'Number'),
      t('ledger.reports.trialBalance.export.columns.description', 'Description'),
      t('ledger.reports.trialBalance.page.columns.opening', 'Opening balance'),
      t('ledger.reports.trialBalance.page.columns.periodDebit', 'Period debit'),
      t('ledger.reports.trialBalance.page.columns.periodCredit', 'Period credit'),
      t('ledger.reports.trialBalance.page.columns.ytdDebit', 'Year-to-date debit'),
      t('ledger.reports.trialBalance.page.columns.ytdCredit', 'Year-to-date credit'),
      t('ledger.reports.trialBalance.page.columns.closing', 'Closing balance'),
    ].map(csvTextCell)),
  ]
  for (const row of orderTrialBalanceRows(input.rows)) {
    const isType = row.rowKind === 'type'
    lines.push(line([
      csvTextCell(isType
        ? t('ledger.reports.trialBalance.export.kind.type', 'Account type')
        : t('ledger.reports.trialBalance.export.kind.account', 'Account')),
      csvTextCell(isType ? row.accountTypeNumber : row.accountNumber ?? ''),
      csvTextCell(row.description),
      ...ROW_AMOUNT_FIELDS.map((field) => formatCsvAmount(row[field], scale)),
    ]))
  }
  lines.push(line([
    csvTextCell(t('ledger.reports.trialBalance.export.total', 'Total')),
    '',
    '',
    '',
    ...TOTAL_AMOUNT_FIELDS.map((field) => formatCsvAmount(input.totals[field], scale)),
    '',
  ]))
  return `${BOM}${lines.join(LINE_END)}${LINE_END}`
}

function slug(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[łŁ]/g, 'l')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
}

function periodPart(periodStart: string, periodEnd: string): string {
  const [year, month, day] = periodStart.split('-').map(Number)
  const lastDay = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)
  return day === 1 && periodEnd === lastDay ? periodStart.slice(0, 7) : `${periodStart}_${periodEnd}`
}

export function trialBalanceCsvFilename(prefix: string, organizationName: string | null, periodStart: string, periodEnd: string): string {
  const parts = [slug(prefix) || 'trial-balance', organizationName ? slug(organizationName) : '', periodPart(periodStart, periodEnd)]
  return `${parts.filter((part) => part.length > 0).join('-')}.csv`
}
