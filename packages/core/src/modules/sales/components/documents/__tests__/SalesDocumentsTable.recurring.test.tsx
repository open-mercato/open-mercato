/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, act, screen } from '@testing-library/react'
import type { SortingState } from '@tanstack/react-table'
import { SalesDocumentsTable } from '../SalesDocumentsTable'

jest.mock('../../useSalesChannelsEnabled', () => ({
  SALES_CHANNELS_TOGGLE_ID: 'sales_channels_enabled',
  useSalesChannelsEnabled: () => ({ enabled: true, isLoading: false }),
}))

type TestDataTableProps = {
  filters?: Array<{ id: string; type: string; label: string }>
  onFiltersApply?: (values: Record<string, unknown>) => void
  sortable?: boolean
  manualSorting?: boolean
  sorting?: SortingState
  columns?: Array<{
    id: string
    enableSorting?: boolean
    cell?: (context: { row: { original: { id: string } } }) => React.ReactNode
  }>
  data?: Array<{ id: string }>
  pagination?: { onPageChange?: (page: number) => void }
  onSortingChange?: (sorting: SortingState) => void
}

const mockDataTable = jest.fn<void, [TestDataTableProps]>()
const mockApiCall = jest.fn()

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  withDataTableNamespaces: (mappedRow: Record<string, unknown>) => mappedRow,
  DataTable: (props: TestDataTableProps) => {
    mockDataTable(props)
    const recurrenceColumn = props.columns?.find((column) => column.id === 'recurrence')
    return props.data?.map((original) => (
      <div key={original.id} data-testid={`row-${original.id}`}>{recurrenceColumn?.cell?.({ row: { original } })}</div>
    )) ?? null
  },
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  PageBody: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => <button {...props}>{children}</button>,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: (_header: unknown, callback: () => unknown) => callback?.(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: () => ({}),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  buildCrudExportUrl: () => '/export.csv',
  deleteCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn(), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: string) => fallback ?? key
  return { useT: () => translate, useLocale: () => 'pl' }
})

jest.mock('@open-mercato/core/modules/dictionaries/components/dictionaryAppearance', () => ({
  DictionaryValue: ({ value }: { value?: React.ReactNode }) => <span>{value}</span>,
  createDictionaryMap: () => ({}),
  normalizeDictionaryEntries: () => [],
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: React.ComponentProps<'a'>) => <a {...props}>{children}</a>,
}))

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}))

const latestProps = () => mockDataTable.mock.calls.at(-1)?.[0]

const listUrls = (resource: string) =>
  mockApiCall.mock.calls
    .map((call) => String(call[0]))
    .filter((url) => url.startsWith(`/api/sales/${resource}?`))

describe('SalesDocumentsTable recurring column and filter', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockApiCall.mockResolvedValue({ ok: true, result: { items: [] } })
  })

  it.each([
    ['order', 'orders'],
    ['quote', 'quotes'],
  ] as const)('shows the %s frequency label or leaves the cell empty', async (kind) => {
    mockApiCall.mockResolvedValue({
      ok: true,
      result: {
        items: [
          { id: 'doc-recurring', recurrence: { frequency: 'quarterly', status: 'active' } },
          { id: 'doc-once', recurrence: null },
        ],
      },
    })

    await act(async () => {
      render(<SalesDocumentsTable kind={kind} />)
    })

    expect(screen.getByTestId('row-doc-recurring')).toHaveTextContent('Quarterly')
    expect(screen.getByTestId('row-doc-once')).toBeEmptyDOMElement()
    const column = latestProps()?.columns?.find((entry) => entry.id === 'recurrence')
    expect(column?.enableSorting).toBe(false)
  })

  it.each([
    ['order', 'orders'],
    ['quote', 'quotes'],
  ] as const)('maps the Recurring only %s filter to recurring=true', async (kind, resource) => {
    await act(async () => {
      render(<SalesDocumentsTable kind={kind} />)
    })

    const filter = latestProps()?.filters?.find((entry) => entry.id === 'recurring')
    expect(filter).toEqual(expect.objectContaining({ type: 'checkbox', label: 'Recurring only' }))
    expect(new URLSearchParams(listUrls(resource).at(-1)!.split('?')[1]).get('recurring')).toBeNull()

    await act(async () => {
      latestProps()?.onFiltersApply?.({ recurring: true })
    })
    expect(new URLSearchParams(listUrls(resource).at(-1)!.split('?')[1]).get('recurring')).toBe('true')

    await act(async () => {
      latestProps()?.onFiltersApply?.({ recurring: false })
    })
    expect(new URLSearchParams(listUrls(resource).at(-1)!.split('?')[1]).get('recurring')).toBeNull()
  })
})
