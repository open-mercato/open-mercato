import type { Dataset, FormulaDef, ReportColumnDescriptor } from '@open-mercato/shared/modules/reports/dsl'
import { describeRef } from '../lib/authoring'
import { formatReportValue } from '../lib/format'
import {
  applySummaryFormulaCurrency,
  commonMoneyCurrency,
  formulaMoneyCurrency,
  rowFormulaCurrency,
} from '../lib/formula-currency'

const deals = {
  id: 'customers.deals',
  entityType: 'customers:customer_deal',
  labelKey: 'x',
  fields: [
    { key: 'value_amount', labelKey: 'x', kind: 'money', currencyField: 'value_currency' },
    { key: 'cost_amount', labelKey: 'x', kind: 'money', currencyField: 'value_currency' },
    { key: 'eur_amount', labelKey: 'x', kind: 'money', currency: 'eur' },
    { key: 'usd_amount', labelKey: 'x', kind: 'money', currency: 'USD' },
    { key: 'probability', labelKey: 'x', kind: 'integer' },
    { key: 'value_currency', labelKey: 'x', kind: 'enum' },
  ],
  joins: [{ id: 'company', dataset: 'customers.companies', on: { local: 'company_id', remote: 'id' }, cardinality: 'many-to-one' }],
} as unknown as Dataset

const companies = {
  id: 'customers.companies',
  entityType: 'customers:customer_company',
  labelKey: 'x',
  fields: [{ key: 'revenue', labelKey: 'x', kind: 'money', currencyField: 'revenue_currency' }],
} as unknown as Dataset

const money = (alias: string, expr: string): FormulaDef => ({ alias, kind: 'money', expr })

describe('row formula currency', () => {
  it('inherits a shared currency field', () => {
    expect(rowFormulaCurrency(money('weighted', 'value_amount * probability / 100'), deals)).toEqual({
      status: 'single',
      currency: { currencyField: 'value_currency' },
    })
    expect(rowFormulaCurrency(money('margin', 'value_amount - cost_amount'), deals)).toEqual({
      status: 'single',
      currency: { currencyField: 'value_currency' },
    })
  })

  it('inherits a fixed currency, upper-cased', () => {
    expect(rowFormulaCurrency(money('eur2', 'eur_amount * 2'), deals)).toEqual({ status: 'single', currency: { currency: 'EUR' } })
  })

  it('reports mixed currencies', () => {
    expect(rowFormulaCurrency(money('sum', 'eur_amount + usd_amount'), deals)).toEqual({ status: 'mixed' })
    expect(rowFormulaCurrency(money('sum', 'eur_amount + value_amount'), deals)).toEqual({ status: 'mixed' })
  })

  it('has no currency without money references or for other formula kinds', () => {
    expect(rowFormulaCurrency(money('p', 'probability * 2'), deals)).toEqual({ status: 'none' })
    expect(rowFormulaCurrency({ alias: 'n', kind: 'number', expr: 'value_amount * 2' }, deals)).toEqual({ status: 'none' })
    expect(rowFormulaCurrency(money('broken', 'value_amount *'), deals)).toEqual({ status: 'none' })
  })

  it('qualifies a joined field currency by the join id', () => {
    expect(rowFormulaCurrency(money('rev', 'company.revenue / 12'), deals, { 'customers.companies': companies })).toEqual({
      status: 'single',
      currency: { currencyField: 'company.revenue_currency' },
    })
  })

  it('copies the currency onto the formula column descriptor', () => {
    const definition = { formulas: [money('weighted', 'value_amount * probability / 100')] }
    expect(describeRef(deals, 'weighted', definition)).toEqual({ key: 'weighted', kind: 'money', currencyField: 'value_currency' })
    const mixed = { formulas: [money('both', 'eur_amount + usd_amount')] }
    expect(describeRef(deals, 'both', mixed)).toEqual({ key: 'both', kind: 'money' })
  })

  it('formats a formula value with the row currency', () => {
    const definition = { formulas: [money('weighted', 'value_amount * probability / 100')] }
    const column = describeRef(deals, 'weighted', definition)
    expect(formatReportValue(1250, column, { locale: 'en-US', row: { value_currency: 'USD' } })).toBe('$1,250.00')
  })
})

describe('summary formula currency', () => {
  const measureColumn = (key: string, extra: Partial<ReportColumnDescriptor>): ReportColumnDescriptor =>
    ({ key, kind: 'money', aggregation: 'sum', ...extra }) as ReportColumnDescriptor

  it('takes the resolved currency of the measures it reads', () => {
    const columns: ReportColumnDescriptor[] = [
      measureColumn('sum_value_amount', { currency: 'USD' }),
      measureColumn('sum_cost_amount', { currency: 'USD' }),
      { key: 'margin', kind: 'money' },
    ]
    applySummaryFormulaCurrency(columns, [money('margin', 'sum_value_amount - sum_cost_amount')])
    expect(columns[2]).toEqual({ key: 'margin', kind: 'money', currency: 'USD' })
  })

  it('stays without a symbol for mixed or unresolved measures', () => {
    const columns: ReportColumnDescriptor[] = [
      measureColumn('sum_eur', { currency: 'EUR' }),
      measureColumn('sum_usd', { currency: 'USD' }),
      measureColumn('sum_mixed', {}),
      { key: 'total', kind: 'money' },
      { key: 'other', kind: 'money' },
    ]
    applySummaryFormulaCurrency(columns, [money('total', 'sum_eur + sum_usd'), money('other', 'sum_mixed * 2')])
    expect(columns[3]).toEqual({ key: 'total', kind: 'money' })
    expect(columns[4]).toEqual({ key: 'other', kind: 'money' })
  })

  it('ignores non-money summary formulas', () => {
    const columns: ReportColumnDescriptor[] = [measureColumn('sum_value_amount', { currency: 'USD' }), { key: 'ratio', kind: 'float' }]
    applySummaryFormulaCurrency(columns, [{ alias: 'ratio', kind: 'number', expr: 'sum_value_amount / 2' }])
    expect(columns[1]).toEqual({ key: 'ratio', kind: 'float' })
  })
})

describe('commonMoneyCurrency', () => {
  it('treats a money ref without currency metadata as unknown', () => {
    expect(commonMoneyCurrency([{ kind: 'money' }])).toEqual({ status: 'none' })
    expect(formulaMoneyCurrency('a + b', (name) => (name === 'a' ? { kind: 'money', currency: 'PLN' } : { kind: 'integer' }))).toEqual({
      status: 'single',
      currency: { currency: 'PLN' },
    })
  })
})
