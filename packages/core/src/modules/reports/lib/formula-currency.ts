import type { Dataset, FormulaDef, ReportColumnDescriptor } from '@open-mercato/shared/modules/reports/dsl'
import { formulaIdentifiers, parseFormula } from './formula'

/**
 * Currency of a money formula (spec 2026-12-11 #3). A `money` formula takes
 * the currency of the money values it references when they all share one
 * fixed `currency` or one `currencyField`; mixed or unknown currencies leave
 * it without one, so it formats as a plain number. Pure: used by the column
 * descriptors, the aggregate currency check and the builder's formula dialog.
 */

export type MoneyCurrency = { currency?: string; currencyField?: string }

export type MoneyRef = { kind: string; currency?: string; currencyField?: string }

export type MoneyCurrencyStatus =
  | { status: 'single'; currency: MoneyCurrency }
  | { status: 'mixed' }
  | { status: 'none' }

function identifiersOf(expr: string): string[] {
  try {
    return Array.from(formulaIdentifiers(parseFormula(expr)))
  } catch {
    return []
  }
}

function currencyKey(ref: MoneyRef): string | null {
  if (ref.currency && ref.currency.trim()) return `currency:${ref.currency.trim().toUpperCase()}`
  if (ref.currencyField) return `field:${ref.currencyField}`
  return null
}

/** One shared currency across the money refs, `mixed` when they differ, `none` without money refs. */
export function commonMoneyCurrency(refs: ReadonlyArray<MoneyRef | undefined>): MoneyCurrencyStatus {
  const money = refs.filter((ref): ref is MoneyRef => ref?.kind === 'money')
  if (money.length === 0) return { status: 'none' }
  const keys = new Set(money.map(currencyKey))
  if (keys.size > 1) return { status: 'mixed' }
  const [only] = money
  if (keys.has(null)) return { status: 'none' }
  if (only.currency && only.currency.trim()) return { status: 'single', currency: { currency: only.currency.trim().toUpperCase() } }
  return { status: 'single', currency: { currencyField: only.currencyField } }
}

/** Currency status of a formula expression, given how its identifiers resolve. */
export function formulaMoneyCurrency(expr: string, lookup: (name: string) => MoneyRef | undefined): MoneyCurrencyStatus {
  return commonMoneyCurrency(identifiersOf(expr).map(lookup))
}

/**
 * Money metadata of a row-formula identifier: a dataset field or a
 * `<joinId>.<field>` (whose `currencyField` is qualified by the join id).
 */
export function datasetMoneyRef(
  dataset: Dataset,
  joinedDatasets: Readonly<Record<string, Dataset>>,
  name: string,
): MoneyRef | undefined {
  const own = dataset.fields.find((field) => field.key === name)
  if (own) return { kind: own.kind, currency: own.currency, currencyField: own.currencyField }
  const dot = name.indexOf('.')
  if (dot <= 0) return undefined
  const joinId = name.slice(0, dot)
  const join = dataset.joins?.find((entry) => entry.id === joinId)
  const target = join ? joinedDatasets[join.dataset] : undefined
  const field = target?.fields.find((entry) => entry.key === name.slice(dot + 1))
  if (!field) return undefined
  return {
    kind: field.kind,
    currency: field.currency,
    currencyField: field.currencyField ? `${joinId}.${field.currencyField}` : undefined,
  }
}

/** Currency inherited by a row formula (`none` unless it is a `money` formula). */
export function rowFormulaCurrency(
  formula: Pick<FormulaDef, 'kind' | 'expr'>,
  dataset: Dataset,
  joinedDatasets: Readonly<Record<string, Dataset>> = {},
): MoneyCurrencyStatus {
  if (formula.kind !== 'money') return { status: 'none' }
  return formulaMoneyCurrency(formula.expr, (name) => datasetMoneyRef(dataset, joinedDatasets, name))
}

/**
 * Summary formulas run over measure aliases after aggregation: a `money`
 * summary formula takes the resolved currency of the measure columns it
 * references (after the aggregate currency check). Mutates and returns
 * `columns`.
 */
export function applySummaryFormulaCurrency(
  columns: ReportColumnDescriptor[],
  summaryFormulas: readonly FormulaDef[],
): ReportColumnDescriptor[] {
  const byKey = new Map(columns.map((column) => [column.key, column]))
  for (const formula of summaryFormulas) {
    if (formula.kind !== 'money') continue
    const column = byKey.get(formula.alias)
    if (!column) continue
    const status = formulaMoneyCurrency(formula.expr, (name) => {
      const source = byKey.get(name)
      return source ? { kind: source.kind, currency: source.currency, currencyField: source.currencyField } : undefined
    })
    delete column.currency
    delete column.currencyField
    if (status.status !== 'single') continue
    column.kind = 'money'
    if (status.currency.currency) column.currency = status.currency.currency
    if (status.currency.currencyField) column.currencyField = status.currency.currencyField
  }
  return columns
}
