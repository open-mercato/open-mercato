/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import CustomersDealsPage from '../page'
import messages from '../../../../i18n/en.json'
import { CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE } from '../../../../lib/dictionaries'
import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import { makeMultiRuleTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'

type TestRow = { id: string; dealType: string | null }
type TestColumn = {
  accessorKey: string
  cell: (context: { row: { original: TestRow } }) => React.ReactNode
  meta?: { hidden?: boolean; alwaysVisible?: boolean; filterOptions?: Array<{ value: string; label: string }> }
}

const mockReadDealTypes = jest.fn()
const mockReportError = jest.fn()
let mockScopeVersion = 0
let mockSearch = ''
const mockDealListUrls: string[] = []
const mockTokens = ['renewal', 'Renewal', 'none', 'Renewal', null]
const captured = { columns: [] as TestColumn[], externalPopover: false, exportUrl: '' }
const mockFilterWidgets: Array<{ filters: Array<{ id: string; label: string; type: string; strategy: string; options: Array<{ value: string; label: string }> }> }> = []

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  usePathname: () => '/backend/customers/deals',
  useSearchParams: () => new URLSearchParams(mockSearch),
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/frontend/useOrganizationScope'),
  useOrganizationScopeVersion: () => mockScopeVersion,
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  withDataTableNamespaces: <TRecord,>(record: TRecord) => record,
  DataTable: ({ data, columns, toolbar, advancedFilter, exporter }: { data: TestRow[]; columns: TestColumn[]; toolbar?: React.ReactNode; advancedFilter: { externalPopover: boolean }; exporter: { view: { getUrl: (format: string) => string } } }) => {
    captured.externalPopover = advancedFilter.externalPopover
    captured.exportUrl = exporter.view.getUrl('csv')
    captured.columns = columns
    const column = columns.find((entry) => entry.accessorKey === 'dealType')
    return <>{toolbar}{data.map((original) => <div data-testid="deal-type-cell" key={original.id}>{column?.cell({ row: { original } })}</div>)}</>
  },
}))
jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: mockFilterWidgets }),
}))
jest.mock('@open-mercato/ui/backend/FilterBar', () => ({
  FilterBar: ({ filters, onApply, onClear }: { filters: Array<{ id: string; label: string; options: Array<{ value: string; label: string }> }>; onApply: (values: Record<string, string>) => void; onClear: () => void }) => <>
    {filters.map((filter) => <select aria-label={filter.label} key={filter.id} onChange={(event) => onApply({ [filter.id]: event.target.value })}>
      <option value="">All</option>
      {filter.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>)}
    <button onClick={onClear}>Clear injected filters</button>
  </>,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: async (url: string) => {
    if (url.startsWith('/api/customers/deals?')) mockDealListUrls.push(url)
    return {
      ok: true,
      result: { items: url.startsWith('/api/customers/deals?') ? mockTokens.map((token, index) => ({ id: String(index), deal_type: token })) : [] },
    }
  },
  readApiResultOrThrow: (url: string) => url.startsWith('/api/customers/dictionaries/deal_types?')
    ? mockReadDealTypes(url)
    : Promise.resolve({ items: [] }),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
}))
jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({ useCurrentUserId: () => '' }))
jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({ useCustomFieldDefs: () => ({ data: [] }) }))
jest.mock('../../../../components/DealsKpiStrip', () => ({ DealsKpiStrip: () => null }))
jest.mock('../pipeline/components/ViewTabsRow', () => ({ ViewTabsRow: () => null }))
jest.mock('../components/ReassignOwnerDialog', () => ({ ReassignOwnerDialog: () => null }))

const items = [
  { id: 'renewal', value: 'renewal', label: 'Contract extension' },
  { id: 'new', value: 'new_business', label: 'First sale' },
]

beforeEach(() => {
  mockFilterWidgets.length = 0
  captured.columns = []
  mockScopeVersion = 0
  mockSearch = ''
  mockDealListUrls.length = 0
  mockReadDealTypes.mockReset()
  mockReportError.mockReset()
})

it.each([false, true])('offers exact dictionary and row tokens when organization required is %s', async (organizationRequired) => {
  if (organizationRequired) {
    mockReadDealTypes.mockRejectedValue({ code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE })
  } else {
    mockReadDealTypes.mockResolvedValue({ items })
  }
  renderWithProviders(<CustomersDealsPage />, { dict: messages })

  const expectedOptions = [
    ...(organizationRequired
      ? [{ value: 'renewal', label: 'renewal (not in list)' }]
      : [{ value: 'renewal', label: 'Contract extension' }, { value: 'new_business', label: 'First sale' }]),
    { value: 'Renewal', label: 'Renewal (not in list)' },
    { value: 'none', label: 'none (not in list)' },
  ]
  await waitFor(() => {
    expect(mockReadDealTypes).toHaveBeenCalled()
    const column = captured.columns[captured.columns.findIndex((entry) => entry.accessorKey === 'status') + 1]
    expect(column).toEqual(expect.objectContaining({
      accessorKey: 'dealType',
      meta: expect.objectContaining({ filterType: 'select', filterKey: 'deal_type', filterOptions: expectedOptions }),
    }))
    expect(column.meta?.hidden).toBeFalsy()
    expect(column.meta?.alwaysVisible).toBeFalsy()
  })
  expect(screen.getAllByTestId('deal-type-cell').map((cell) => cell.textContent)).toEqual([
    organizationRequired ? 'renewal' : 'Contract extension', 'Renewal', 'none', 'Renewal', messages['customers.deals.list.noValue'],
  ])
})

it('ignores a late vocabulary response after switching to all organizations', async () => {
  let finishPreviousScope!: (data: { items: typeof items }) => void
  mockReadDealTypes.mockImplementationOnce(() => new Promise((resolve) => { finishPreviousScope = resolve }))
  mockReadDealTypes.mockRejectedValue({ code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE })
  const { rerender } = renderWithProviders(<CustomersDealsPage />, { dict: messages })
  await waitFor(() => expect(mockReadDealTypes).toHaveBeenCalledTimes(1))

  mockScopeVersion = 1
  rerender(<CustomersDealsPage />)
  await waitFor(() => expect(mockReadDealTypes).toHaveBeenCalledTimes(2))
  await act(async () => { finishPreviousScope({ items }) })

  expect(screen.getAllByTestId('deal-type-cell')[0]).toHaveTextContent('renewal')
  expect(screen.queryByText('Contract extension')).toBeNull()
})

it.each([
  ['reports', new Error('Failed to load dictionary entries.'), 1],
  ['does not report', { code: CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE }, 0],
] as const)('%s a failed vocabulary read and still renders raw tokens', async (_label, failure, reports) => {
  mockReadDealTypes.mockRejectedValue(failure)
  renderWithProviders(<CustomersDealsPage />, { dict: messages })

  await waitFor(() => expect(mockReadDealTypes).toHaveBeenCalled())
  await waitFor(() => expect(screen.getAllByTestId('deal-type-cell')[0]).toHaveTextContent('renewal'))
  expect(mockReportError).toHaveBeenCalledTimes(reports)
  if (reports) {
    expect(mockReportError).toHaveBeenCalledWith(failure, { module: 'customers', code: 'customers.deals_list_dictionary_failed' })
  }
})

it('keeps reloaded exclusions and a literal JSON-looking token selectable and sends the literal unchanged', async () => {
  mockReadDealTypes.mockResolvedValue({ items })
  mockSearch = new URLSearchParams(serializeTree(makeMultiRuleTree([
    { field: 'deal_type', operator: 'is_none_of', value: ['retired_a', 'retired_b'] },
    { field: 'deal_type', operator: 'is_not', value: '[ "renewal" ]' },
  ]))).toString()
  renderWithProviders(<CustomersDealsPage />, { dict: messages })

  await waitFor(() => {
    const column = captured.columns.find((entry) => entry.accessorKey === 'dealType')
    expect(column?.meta?.filterOptions).toEqual(expect.arrayContaining([
      { value: 'retired_a', label: 'retired_a (not in list)' },
      { value: 'retired_b', label: 'retired_b (not in list)' },
      { value: '[ "renewal" ]', label: '[ "renewal" ] (not in list)' },
    ]))
  })
  const listQuery = new URLSearchParams(mockDealListUrls[mockDealListUrls.length - 1].split('?')[1])
  expect([...listQuery.values()]).toEqual(expect.arrayContaining(['[ "renewal" ]', JSON.stringify(['retired_a', 'retired_b'])]))
})

it('renders injected server controls with the external popover and applies them to list and export requests', async () => {
  mockReadDealTypes.mockResolvedValue({ items })
  mockFilterWidgets.push({ filters: [{ id: 'accessScopeView', label: 'Access view', type: 'select', strategy: 'server', options: [{ value: 'mine', label: 'Mine' }] }] })
  renderWithProviders(<CustomersDealsPage />, { dict: messages })
  expect(captured.externalPopover).toBe(true)
  fireEvent.change(await screen.findByLabelText('Access view'), { target: { value: 'mine' } })
  await waitFor(() => expect(new URL(mockDealListUrls.at(-1)!, 'http://localhost').searchParams.get('accessScopeView')).toBe('mine'))
  expect(new URL(captured.exportUrl, 'http://localhost').searchParams.get('accessScopeView')).toBe('mine')
  fireEvent.click(screen.getByText('Clear injected filters'))
  await waitFor(() => expect(new URL(mockDealListUrls.at(-1)!, 'http://localhost').searchParams.has('accessScopeView')).toBe(false))
})
