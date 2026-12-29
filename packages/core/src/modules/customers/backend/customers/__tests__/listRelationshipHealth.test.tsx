/** @jest-environment jsdom */
import * as React from 'react'
import { act, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { OPERATORS_BY_FIELD_TYPE, type FilterFieldDef } from '@open-mercato/shared/lib/query/advanced-filter'
import { makeRuleTree, type AdvancedFilterTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import type { CustomFieldDefinitionsPayload } from '@open-mercato/ui/backend/utils/customFieldDefs'
import CustomersPeoplePage from '../people/page'
import CustomersCompaniesPage from '../companies/page'

type TestRow = { id: string; relationshipHealth: string | null; cf_relationship_health?: string }
type TestColumn = {
  accessorKey: string
  cell: (context: { row: { original: TestRow } }) => React.ReactNode
}
type TableProps = {
  columns: TestColumn[]
  definitions: CustomFieldDefinitionsPayload
  data: TestRow[]
  activeFilterChips: React.ReactNode
  advancedFilter: { onApplyTree: (tree: AdvancedFilterTree) => void }
}

const mockDefinitions = {
  items: [
    { key: 'relationship_health', label: 'Legacy health', kind: 'select', listVisible: true },
    { key: 'account_code', label: 'Account code', kind: 'text', listVisible: true },
  ],
}
const mockItems = [
  { id: 'native', relationship_health: 'HeAlThY', cf_relationship_health: 'monitor' },
  { id: 'legacy', relationship_health: null, cf_relationship_health: 'monitor' },
  { id: 'historical', relationship_health: 'Previous tier' },
  { id: 'empty' },
]
const dict = {
  'customers.relationshipHealth.label': 'Relationship health',
  'customers.relationshipHealth.filterHelp': 'Filters only match native health values.',
  'customers.relationshipHealth.notReconciled': 'Not reconciled',
  'customers.people.list.noValue': 'Empty',
  'customers.companies.list.noValue': 'Empty',
}
const mockReadHealth = jest.fn()
const mockReportTelemetryError = jest.fn()
const mockListRequests: string[] = []
let mockScopeVersion = 0
let mockTable: TableProps
let mockFilterFields: FilterFieldDef[]

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn() }),
  usePathname: () => '/backend/customers',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
}))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  withDataTableNamespaces: <TRecord,>(record: TRecord) => record,
  DataTableWithFieldDefinitions: (props: TableProps) => {
    mockTable = props
    const column = props.columns.find((entry) => entry.accessorKey === 'relationshipHealth')
    return (
      <>
        {props.activeFilterChips}
        {props.data.map((original) => (
          <div key={original.id} data-testid={original.id}>{column?.cell({ row: { original } })}</div>
        ))}
      </>
    )
  },
}))
jest.mock('@open-mercato/ui/backend/filters/AdvancedFilterPanel', () => ({
  AdvancedFilterPanel: ({ fields }: { fields: FilterFieldDef[] }) => {
    mockFilterFields = fields
    return null
  },
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: async (url: string) => {
    mockListRequests.push(url)
    return { ok: true, result: { items: mockItems } }
  },
  readApiResultOrThrow: (url: string) => url.startsWith('/api/customers/dictionaries/relationship_health?')
    ? mockReadHealth(url)
    : Promise.resolve({ items: [] }),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))
jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  useCustomFieldDefinitionsPayload: () => ({ data: mockDefinitions }),
}))
jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({ useCurrentUserId: () => '' }))
jest.mock('@open-mercato/core/modules/customers/lib/assignableStaff', () => ({
  ensureCurrentUserFilterOption: (options: unknown[]) => options,
  fetchAssignableStaffMembers: async () => [],
  mapAssignableStaffToFilterOptions: () => [],
}))

beforeEach(() => {
  mockScopeVersion = 0
  mockListRequests.length = 0
  mockReportTelemetryError.mockReset()
  mockReadHealth.mockReset().mockResolvedValue({
    items: [
      { id: 'monitor', value: 'monitor', label: 'Watch closely' },
      { id: 'healthy', value: 'healthy', label: 'In good shape' },
    ],
  })
})

describe.each([
  { entity: 'people', Page: CustomersPeoplePage, showsLegacyHelp: false },
  { entity: 'companies', Page: CustomersCompaniesPage, showsLegacyHelp: true },
])('$entity relationship health list', ({ entity, Page, showsLegacyHelp }) => {
  it('reports a failed health dictionary lookup and still renders the raw native value', async () => {
    const failure = new Error('[internal] dictionary unavailable')
    mockReadHealth.mockReset().mockRejectedValue(failure)
    renderWithProviders(<Page />, { dict })
    await waitFor(() => expect(mockReportTelemetryError).toHaveBeenCalledWith(failure, {
      module: 'customers',
      code: `customers.${entity}_list_dictionary_lookup_failed`,
    }))
    expect(screen.getByTestId('native')).toHaveTextContent('HeAlThY')
  })

  it('uses the native field and dictionary for the column and the five select operators', async () => {
    renderWithProviders(<Page />, { dict })
    await waitFor(() => expect(screen.getByTestId('native')).toHaveTextContent('In good shape'))
    expect(mockReadHealth).toHaveBeenCalledTimes(1)
    expect(mockTable.data[0].relationshipHealth).toBe('HeAlThY')
    expect(screen.getByTestId('native')).not.toHaveTextContent('Not reconciled')
    expect(screen.getByTestId('historical')).toHaveTextContent('Previous tier')
    expect(screen.getByTestId('empty')).toHaveTextContent('Empty')
    const options = [
      { value: 'healthy', label: 'In good shape' },
      { value: 'monitor', label: 'Watch closely' },
    ]
    expect(mockTable.columns.find((column) => column.accessorKey === 'relationshipHealth')).toMatchObject({
      header: 'Relationship health',
      enableSorting: false,
      meta: { filterKey: 'relationship_health', filterType: 'select', filterOptions: options },
    })
    const health = mockFilterFields.filter((field) => field.key === 'relationship_health')
    expect(health).toHaveLength(1)
    expect(health[0]).toMatchObject({ label: 'Relationship health', type: 'select', options })
    expect(OPERATORS_BY_FIELD_TYPE[health[0].type]).toEqual(['is', 'is_not', 'is_any_of', 'is_none_of', 'is_empty'])
    expect(screen.queryByText(dict['customers.relationshipHealth.filterHelp'])).toBeNull()
    for (const operator of OPERATORS_BY_FIELD_TYPE[health[0].type]) {
      const multiple = operator === 'is_any_of' || operator === 'is_none_of'
      const value = operator === 'is_empty' ? null : multiple ? ['healthy', 'monitor'] : 'healthy'
      act(() => mockTable.advancedFilter.onApplyTree(makeRuleTree({ field: health[0].key, operator, value })))
      await waitFor(() => {
        const latestRequest = mockListRequests.filter((url) => url.startsWith(`/api/customers/${entity}?`)).at(-1)
        const params = new URL(latestRequest ?? '', 'http://test').searchParams
        expect(params.get('filter[root][children][0][field]')).toBe('relationship_health')
        expect(params.get('filter[root][children][0][op]')).toBe(operator)
        expect(params.get('filter[root][children][0][value]')).toBe(multiple ? JSON.stringify(value) : value)
      })
      expect(Boolean(screen.queryByText(dict['customers.relationshipHealth.filterHelp']))).toBe(showsLegacyHelp)
    }
  })

  it('ignores a late health dictionary from the previous organization', async () => {
    let finishPreviousRead!: (payload: unknown) => void
    mockReadHealth.mockImplementationOnce(() => new Promise((resolve) => { finishPreviousRead = resolve }))
    const { rerender } = renderWithProviders(<Page />, { dict })
    await waitFor(() => expect(mockReadHealth).toHaveBeenCalledTimes(1))
    mockScopeVersion += 1
    rerender(<Page />)
    await waitFor(() => expect(screen.getByTestId('native')).toHaveTextContent('In good shape'))
    await act(async () => {
      finishPreviousRead({ items: [{ id: 'old', value: 'healthy', label: 'Previous organization label' }] })
    })
    expect(screen.getByTestId('native')).toHaveTextContent('In good shape')
    expect(mockFilterFields.find((field) => field.key === 'relationship_health')?.options)
      .not.toContainEqual(expect.objectContaining({ label: 'Previous organization label' }))
  })
})

it('marks a legacy-only company and prevents duplicate columns and filters in both discovery paths', async () => {
  renderWithProviders(<CustomersCompaniesPage />, { dict })
  await waitFor(() => expect(screen.getByTestId('legacy')).toHaveTextContent('Watch closely'))
  expect(screen.getByTestId('legacy')).toHaveTextContent('Not reconciled')
  expect(mockTable.data[1]).toMatchObject({ relationshipHealth: null, cf_relationship_health: 'monitor' })
  expect(mockTable.definitions.items).toEqual([mockDefinitions.items[1]])
  expect(mockDefinitions.items).toHaveLength(2)
  expect(mockTable.columns.map((column) => column.accessorKey)).not.toContain('cf_relationship_health')
  expect(mockFilterFields.map((field) => field.key)).not.toContain('cf_relationship_health')
  expect(mockFilterFields.map((field) => field.key)).toContain('cf_account_code')
})

it('keeps unrelated people custom fields available and never uses them as native health', async () => {
  renderWithProviders(<CustomersPeoplePage />, { dict })
  await waitFor(() => expect(screen.getByTestId('native')).toHaveTextContent('In good shape'))
  expect(screen.getByTestId('legacy')).toHaveTextContent('Empty')
  expect(mockTable.definitions.items).toEqual(mockDefinitions.items)
  expect(mockTable.columns.map((column) => column.accessorKey)).toContain('cf_relationship_health')
  expect(mockFilterFields.map((field) => field.key)).toContain('cf_relationship_health')
})
