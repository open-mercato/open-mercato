/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { DndContext } from '@dnd-kit/core'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { BucketDef, FormulaDef, RelativeDateFilter } from '@open-mercato/shared/modules/reports/dsl'

const apiCallMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

import { FilterLogicInput, RelativeDateEditor } from '../backend/reports/[id]/components/FilterAuthoring'
import { BucketEditorDialog } from '../backend/reports/[id]/components/BucketEditorDialog'
import { FormulaEditorDialog, FORMULA_VALIDATE_DEBOUNCE_MS } from '../backend/reports/[id]/components/FormulaEditorDialog'
import { ComputedPaletteSection } from '../backend/reports/[id]/components/ComputedPalette'
import { ComputedFieldEditorsProvider } from '../backend/reports/[id]/components/ComputedFieldEditors'
import {
  bucketFromDraft,
  buildRelativeDateFilter,
  carryAuthoringExtras,
  checkFilterLogic,
  emptyBucketDraft,
  replaceAliasReferences,
  rulesFromDrafts,
  type AuthoringDefinition,
} from '../backend/reports/[id]/components/authoring-helpers'

const t: TranslateFn = (key, fallbackOrParams, params) => {
  const fallback = typeof fallbackOrParams === 'string' ? fallbackOrParams : key
  const vars = typeof fallbackOrParams === 'object' ? fallbackOrParams : params
  if (!vars) return fallback
  return fallback.replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? `{${name}}`))
}

describe('filter logic input', () => {
  function LogicHarness({ initial, count }: { initial: string; count: number }) {
    const [value, setValue] = React.useState(initial)
    return <FilterLogicInput value={value} filterCount={count} canEdit onChange={setValue} t={t} />
  }

  it('validates live against the numbered filters', () => {
    renderWithProviders(<LogicHarness initial="1 AND (2 OR 3)" count={3} />)
    const input = screen.getByTestId('reports-filter-logic-input')
    expect(screen.queryByTestId('reports-filter-logic-error')).toBeNull()

    fireEvent.change(input, { target: { value: '1 AND 4' } })
    expect(screen.getByTestId('reports-filter-logic-error').textContent).toContain('Filter 4 does not exist')
    expect(input.getAttribute('aria-invalid')).toBe('true')

    fireEvent.change(input, { target: { value: '1 OR 2' } })
    expect(screen.getByTestId('reports-filter-logic-error').textContent).toContain('Filter 3 is not used')

    fireEvent.change(input, { target: { value: '1 AND (2' } })
    expect(screen.getByTestId('reports-filter-logic-error')).toBeTruthy()

    fireEvent.change(input, { target: { value: 'NOT 1 OR (2 AND 3)' } })
    expect(screen.queryByTestId('reports-filter-logic-error')).toBeNull()
  })

  it('starts collapsed behind "Add filter logic" and clears on remove', () => {
    const onChange = jest.fn()
    renderWithProviders(<FilterLogicInput value="" filterCount={2} canEdit onChange={onChange} t={t} />)
    fireEvent.click(screen.getByTestId('reports-filter-logic-add'))
    expect(screen.getByTestId('reports-filter-logic-input')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter logic' }))
    expect(onChange).toHaveBeenCalledWith('')
    expect(screen.getByTestId('reports-filter-logic-add')).toBeTruthy()
  })

  it('empty logic is plain AND and logic without filters is rejected', () => {
    expect(checkFilterLogic('', 0, t)).toEqual({ ok: true })
    expect(checkFilterLogic('1', 0, t).ok).toBe(false)
  })
})

describe('relative date picker', () => {
  it('produces a relative_date filter from op, anchor, offset and unit', () => {
    const onChange = jest.fn()
    const filter: RelativeDateFilter = { kind: 'relative_date', field: 'placed_at', op: 'within', anchor: 'today', offset: -30, unit: 'day' }
    renderWithProviders(<RelativeDateEditor filter={filter} canEdit onChange={onChange} t={t} />)
    fireEvent.change(screen.getByRole('combobox', { name: 'Condition' }), { target: { value: 'before' } })
    expect(onChange).toHaveBeenLastCalledWith({ kind: 'relative_date', field: 'placed_at', op: 'before', anchor: 'today', offset: -30, unit: 'day' })
    fireEvent.change(screen.getByRole('combobox', { name: 'Anchor' }), { target: { value: 'start_of_quarter' } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ anchor: 'start_of_quarter', op: 'within' }))
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Offset' }), { target: { value: '2' } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 2 }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Unit' }), { target: { value: 'month' } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ unit: 'month' }))
  })

  it('clamps and truncates the offset', () => {
    expect(buildRelativeDateFilter('d', { op: 'on', anchor: 'now', offset: 5000.7, unit: 'hour' }))
      .toEqual({ kind: 'relative_date', field: 'd', op: 'on', anchor: 'now', offset: 1000, unit: 'hour' })
    expect(buildRelativeDateFilter('d', { op: 'bogus', anchor: 'bogus', offset: 'x', unit: 'bogus' }))
      .toEqual({ kind: 'relative_date', field: 'd', op: 'within', anchor: 'today', offset: 0, unit: 'day' })
  })
})

const SOURCE_FIELDS = [
  { key: 'amount', labelKey: 'Amount', kind: 'money' },
  { key: 'status', labelKey: 'Status', kind: 'enum' },
  { key: 'customer.name', labelKey: 'Name', label: 'Customer › Name', kind: 'text' },
]

describe('bucket editor', () => {
  it('builds an ascending range bucket', () => {
    const onSubmit = jest.fn()
    renderWithProviders(
      <BucketEditorDialog open onOpenChange={jest.fn()} initial={null} fields={SOURCE_FIELDS} takenAliases={new Set(['sum_amount'])} onSubmit={onSubmit} t={t} />,
    )
    fireEvent.change(screen.getByTestId('reports-bucket-alias'), { target: { value: 'size' } })
    fireEvent.change(screen.getByTestId('reports-bucket-label'), { target: { value: 'Deal size' } })
    const fieldSelect = screen.getByTestId('reports-bucket-field')
    expect(Array.from((fieldSelect as HTMLSelectElement).options).map((option) => option.value)).toEqual(['', 'amount'])
    fireEvent.change(fieldSelect, { target: { value: 'amount' } })
    fireEvent.click(screen.getByTestId('reports-bucket-add-range'))
    const ranges = screen.getAllByTestId('reports-bucket-range')
    const fill = (row: HTMLElement, upTo: string, label: string) => {
      const [upToInput, labelInput] = Array.from(row.querySelectorAll('input'))
      fireEvent.change(upToInput, { target: { value: upTo } })
      fireEvent.change(labelInput, { target: { value: label } })
    }
    fill(ranges[0], '1000', 'Small')
    fill(ranges[1], '10000', 'Medium')
    fireEvent.change(screen.getByTestId('reports-bucket-other'), { target: { value: 'Large' } })
    fireEvent.keyDown(screen.getByTestId('reports-bucket-dialog'), { key: 'Enter', metaKey: true })
    expect(onSubmit).toHaveBeenCalledWith({
      alias: 'size',
      label: 'Deal size',
      field: 'amount',
      kind: 'ranges',
      ranges: [{ upTo: 1000, label: 'Small' }, { upTo: 10000, label: 'Medium' }],
      otherLabel: 'Large',
    } satisfies BucketDef)
  })

  it('builds value groups and reports draft problems', () => {
    const onSubmit = jest.fn()
    renderWithProviders(
      <BucketEditorDialog open onOpenChange={jest.fn()} initial={null} fields={SOURCE_FIELDS} takenAliases={new Set(['taken'])} onSubmit={onSubmit} t={t} />,
    )
    fireEvent.change(screen.getByTestId('reports-bucket-alias'), { target: { value: 'taken' } })
    fireEvent.click(screen.getByTestId('reports-bucket-submit'))
    expect(screen.getByTestId('reports-bucket-issue').textContent).toBe('alias_taken')
    fireEvent.change(screen.getByTestId('reports-bucket-alias'), { target: { value: 'stage' } })
    fireEvent.change(screen.getByTestId('reports-bucket-kind'), { target: { value: 'values' } })
    fireEvent.change(screen.getByTestId('reports-bucket-field'), { target: { value: 'status' } })
    const [labelInput, valuesInput] = Array.from(screen.getByTestId('reports-bucket-group').querySelectorAll('input'))
    fireEvent.change(labelInput, { target: { value: 'Closed' } })
    fireEvent.change(valuesInput, { target: { value: 'won, lost' } })
    fireEvent.click(screen.getByTestId('reports-bucket-submit'))
    expect(onSubmit).toHaveBeenCalledWith({ alias: 'stage', field: 'status', kind: 'values', groups: [{ label: 'Closed', values: ['won', 'lost'] }] })
  })

  it('rejects descending ranges', () => {
    const draft = { ...emptyBucketDraft('amount'), alias: 'b', ranges: [{ upTo: '10', label: 'A' }, { upTo: '5', label: 'B' }] }
    expect(bucketFromDraft(draft, new Set())).toEqual({ ok: false, issue: 'ranges_order' })
  })
})

describe('formula editor', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    apiCallMock.mockReset()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  async function flushValidation() {
    await act(async () => {
      jest.advanceTimersByTime(FORMULA_VALIDATE_DEBOUNCE_MS + 10)
    })
    await act(async () => { await Promise.resolve() })
  }

  it('validates on the server (debounced) and submits the formula', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { ok: true, type: 'money' } })
    const onSubmit = jest.fn()
    renderWithProviders(
      <FormulaEditorDialog
        open
        onOpenChange={jest.fn()}
        initial={null}
        scope="row"
        datasetId="sales.orders"
        takenAliases={new Set()}
        identifiers={[{ name: 'grand_total', label: 'Total' }]}
        onSubmit={onSubmit}
        t={t}
      />,
    )
    fireEvent.change(screen.getByTestId('reports-formula-alias'), { target: { value: 'margin' } })
    fireEvent.change(screen.getByTestId('reports-formula-kind'), { target: { value: 'money' } })
    fireEvent.click(screen.getByRole('button', { name: 'grand_total' }))
    fireEvent.change(screen.getByTestId('reports-formula-expr'), { target: { value: 'grand_total * 0.2' } })
    expect(apiCallMock).not.toHaveBeenCalled()
    await flushValidation()
    expect(apiCallMock).toHaveBeenCalledTimes(1)
    const [url, init] = apiCallMock.mock.calls[0] as [string, { body: string }]
    expect(url).toBe('/api/reports/formulas/validate')
    expect(JSON.parse(init.body)).toEqual({ datasetId: 'sales.orders', expr: 'grand_total * 0.2', scope: 'row', kind: 'money' })
    await waitFor(() => expect(screen.getByTestId('reports-formula-status').textContent).toContain('Valid formula (money)'))
    fireEvent.click(screen.getByTestId('reports-formula-submit'))
    expect(onSubmit).toHaveBeenCalledWith({ alias: 'margin', expr: 'grand_total * 0.2', kind: 'money' } satisfies FormulaDef)
  })

  it('shows the server error and blocks submit', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { ok: false, error: { reason: 'unknown_identifier', message: "Unknown field 'nope'", position: 4 } } })
    const onSubmit = jest.fn()
    renderWithProviders(
      <FormulaEditorDialog
        open
        onOpenChange={jest.fn()}
        initial={{ alias: 'x', expr: '1 + nope', kind: 'number' }}
        scope="row"
        datasetId="sales.orders"
        takenAliases={new Set()}
        identifiers={[]}
        onSubmit={onSubmit}
        t={t}
      />,
    )
    await flushValidation()
    await waitFor(() => expect(screen.getByTestId('reports-formula-status').textContent).toBe("Unknown field 'nope' (at character 5)"))
    expect((screen.getByTestId('reports-formula-submit') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(screen.getByTestId('reports-formula-dialog'), { key: 'Enter', ctrlKey: true })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('sends measures and earlier summary aliases for summary formulas', async () => {
    apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { ok: true, type: 'number' } })
    renderWithProviders(
      <FormulaEditorDialog
        open
        onOpenChange={jest.fn()}
        initial={null}
        scope="summary"
        datasetId="sales.orders"
        takenAliases={new Set()}
        identifiers={[]}
        measures={[{ field: 'grand_total', aggregation: 'sum' }, { field: 'id', aggregation: 'count', alias: 'orders' }]}
        summaryAliases={['avg_order']}
        onSubmit={jest.fn()}
        t={t}
      />,
    )
    fireEvent.change(screen.getByTestId('reports-formula-expr'), { target: { value: 'sum_grand_total / orders' } })
    await flushValidation()
    const body = JSON.parse((apiCallMock.mock.calls[0][1] as { body: string }).body)
    expect(body).toEqual({
      datasetId: 'sales.orders',
      expr: 'sum_grand_total / orders',
      scope: 'summary',
      kind: 'number',
      measures: [{ field: 'grand_total', aggregation: 'sum' }, { field: 'id', aggregation: 'count', alias: 'orders' }],
      summaryAliases: ['avg_order'],
    })
  })
})

describe('computed section of the field palette', () => {
  beforeAll(() => {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.setAttribute('open', '') },
    })
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) { this.removeAttribute('open') },
    })
  })

  const renderPalette = (definition: AuthoringDefinition, onChange = jest.fn()) => {
    renderWithProviders(
      <DndContext>
        <ComputedFieldEditorsProvider definition={definition} datasetId="d" fields={SOURCE_FIELDS} canEdit onChange={onChange} measureLabel={(m) => m.field} t={t}>
          <ComputedPaletteSection query="" />
        </ComputedFieldEditorsProvider>
      </DndContext>,
    )
    return onChange
  }

  it('asks before removing a bucket the report uses, then strips every reference', async () => {
    const definition = {
      type: 'grouped',
      fields: [],
      groupBy: ['size'],
      measures: [{ field: 'size', aggregation: 'count_distinct' }, { field: 'amount', aggregation: 'sum' }],
      filters: [{ kind: 'literal', field: 'size', op: 'eq', value: 'S' }, { kind: 'literal', field: 'amount', op: 'gt', value: 1 }],
      filterLogic: '1 AND 2',
      sort: [{ field: 'size', dir: 'asc' }],
      buckets: [{ alias: 'size', field: 'amount', kind: 'ranges', ranges: [{ upTo: 10, label: 'S' }] }],
      conditionalFormats: [{ column: 'size', rules: [{ op: 'eq', value: 'S', tone: 'info' }] }],
    } as AuthoringDefinition
    const onChange = renderPalette(definition)
    expect(screen.queryByTestId('reports-add-summary-formula')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete size' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('used in 5 places')
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({
      type: 'grouped',
      fields: [],
      groupBy: [],
      measures: [{ field: 'amount', aggregation: 'sum' }],
      filters: [{ kind: 'literal', field: 'amount', op: 'gt', value: 1 }],
      sort: [],
    }))
  })

  it('removes an unused formula without asking', async () => {
    const onChange = renderPalette({
      type: 'flat_list',
      fields: ['amount'],
      filters: [],
      sort: [],
      formulas: [{ alias: 'double', kind: 'number', expr: 'amount * 2' }],
    } as AuthoringDefinition)
    fireEvent.click(screen.getByRole('button', { name: 'Delete double' }))
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ type: 'flat_list', fields: ['amount'], filters: [], sort: [] }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('lists buckets and formulas as draggable entries with edit actions', () => {
    renderPalette({
      type: 'flat_list',
      fields: [],
      filters: [],
      sort: [],
      formulas: [{ alias: 'double', label: 'Double', kind: 'number', expr: 'amount * 2' }],
    } as AuthoringDefinition)
    const rows = screen.getAllByTestId('reports-computed-row')
    expect(rows).toHaveLength(1)
    expect(rows[0].textContent).toContain('amount * 2')
    expect(screen.getByRole('button', { name: 'Edit Double' })).toBeTruthy()
    expect(screen.queryByTestId('reports-add-summary-formula')).toBeNull()
  })

  it('offers summary formulas for aggregated reports only once measures exist', () => {
    renderPalette({ type: 'summary', measures: [], filters: [] } as AuthoringDefinition)
    expect((screen.getByTestId('reports-add-summary-formula') as HTMLButtonElement).disabled).toBe(true)
  })

  it('renames references when an alias changes and keeps extras across a type switch', () => {
    const definition = { type: 'grouped', fields: [], groupBy: ['size'], measures: [], filters: [], sort: [], showSubtotals: true, filterLogic: '1' } as AuthoringDefinition
    expect(replaceAliasReferences(definition, 'size', 'deal_size')).toEqual(expect.objectContaining({ groupBy: ['deal_size'] }))
    const flat = carryAuthoringExtras(definition, { type: 'flat_list', fields: [], filters: [], sort: [] } as AuthoringDefinition)
    expect(flat).toEqual({ type: 'flat_list', fields: [], filters: [], sort: [], filterLogic: '1' })
  })
})

describe('conditional format rules', () => {
  it('keeps complete rules only, at most three', () => {
    expect(rulesFromDrafts([
      { op: 'gt', value: '100', to: '', tone: 'success' },
      { op: 'eq', value: '', to: '', tone: 'error' },
      { op: 'between', value: '1', to: '5', tone: 'warning' },
      { op: 'is_null', value: '', to: '', tone: 'neutral' },
      { op: 'lt', value: '0', to: '', tone: 'error' },
    ])).toEqual([
      { op: 'gt', value: 100, tone: 'success' },
      { op: 'between', value: { from: 1, to: 5 }, tone: 'warning' },
      { op: 'is_null', tone: 'neutral' },
    ])
  })
})
