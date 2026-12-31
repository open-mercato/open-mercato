/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import CustomersCompaniesPage from '../page'

const apiCallMock = jest.fn()
const apiCallOrThrowMock = jest.fn()
const confirmMock = jest.fn()
const replaceMock = jest.fn()
const pushMock = jest.fn()
const dataTablePropsCapture: { current: Record<string, unknown> | null } = { current: null }

let mockChromeState: {
  payload: { grantedFeatures?: string[] } | null
  isReady: boolean
} = {
  payload: { grantedFeatures: [] },
  isReady: true,
}

let mockChromePolicy: {
  state: 'pending' | 'failed' | 'ready'
  features?: readonly string[]
} = {
  state: 'ready',
  features: [],
}

const mockT = (key: string, fallback?: string, params?: Record<string, unknown>) => {
  const base = fallback ?? key
  return Object.entries(params ?? {}).reduce(
    (label, [paramKey, value]) => label.replace(`{${paramKey}}`, String(value)),
    base,
  )
}

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: replaceMock, push: pushMock }),
  usePathname: () => '/backend/customers/companies',
  useSearchParams: () => new URLSearchParams(''),
}))

jest.mock('@open-mercato/core/modules/customers/extension-points', () => ({
  extensionPoints: {
    hosts: {
      companiesTable: { tableId: 'customers.companies.list' },
    },
  },
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => {
  const DataTable = (props: Record<string, unknown>) => {
    dataTablePropsCapture.current = props
    return <div data-testid="data-table">{props.actions as React.ReactNode}{props.emptyState as React.ReactNode}</div>
  }
  return {
    DataTable,
    DataTableWithFieldDefinitions: DataTable,
    withDataTableNamespaces: <T,>(row: T) => row,
  }
})

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children }: React.ButtonHTMLAttributes<HTMLButtonElement> & { asChild?: boolean }) => <>{children}</>,
}))

jest.mock('@open-mercato/ui/primitives/tag', () => ({
  Tag: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect?: () => void }> }) => (
    <div data-testid="row-actions" data-item-ids={items.map((item) => item.id).join(',')} />
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: (...args: unknown[]) => apiCallOrThrowMock(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  buildCrudExportUrl: jest.fn(() => '/api/customers/companies?format=csv'),
}))

jest.mock('@open-mercato/ui/backend/utils/bulkDelete', () => ({
  groupBulkDeleteFailures: jest.fn(() => []),
  runBulkDelete: jest.fn(async () => ({ succeeded: [], failures: [] })),
}))

jest.mock('@open-mercato/ui/backend/operations/store', () => ({
  coalesceLastOperations: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async <T,>({ operation }: { operation: () => Promise<T> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    customers: {
      customer_entity: 'customers.customer_entity',
      customer_company_profile: 'customers.customer_company_profile',
    },
  },
}), { virtual: true })

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  I18nProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useT: () => mockT,
  useOptionalT: () => mockT,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: (...args: unknown[]) => confirmMock(...args), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/BackendChromeProvider'),
  useBackendChrome: () => mockChromeState,
  useBackendChromePolicy: () => mockChromePolicy,
  useCurrentOrganization: () => null,
}))

jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({
  useModuleEnabled: () => false,
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldDefs', () => ({
  useCustomFieldDefinitionsPayload: () => ({
    data: { items: [] },
    isLoading: false,
    refetch: jest.fn(async () => ({})),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/customFieldColumns', () => ({
  mapCustomFieldKindToFilterType: jest.fn(() => 'text'),
  normalizeCustomFieldFilterOptions: jest.fn(() => []),
  supportsCustomFieldColumn: jest.fn(() => false),
}))

jest.mock('@open-mercato/ui/backend/utils/useAutoDiscoveredFields', () => ({
  useAutoDiscoveredFields: () => ({ advancedFilterFields: [] }),
}))

jest.mock('@open-mercato/ui/backend/hooks/useAdvancedFilter', () => ({
  useAdvancedFilterTree: ({ initial }: { initial: { root: { children: unknown[] } } }) => ({
    tree: initial,
    appliedTree: initial,
    setTree: jest.fn(),
    replaceTree: jest.fn(),
    flush: jest.fn(),
    clear: jest.fn(),
    dispatch: jest.fn(),
    pendingErrors: [],
  }),
}))

jest.mock('@open-mercato/ui/backend/filters/AdvancedFilterPanel', () => ({
  AdvancedFilterPanel: () => null,
}))

jest.mock('@open-mercato/ui/backend/filters/ActiveFilterChips', () => ({
  ActiveFilterChips: () => null,
}))

jest.mock('@open-mercato/ui/backend/filters/ListEmptyState', () => ({
  ListEmptyState: ({ createHref, createLabel }: { createHref?: string; createLabel?: string }) => (
    <div data-testid="empty-state" data-create-href={createHref ?? ''} data-create-label={createLabel ?? ''} />
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({
  useCurrentUserId: () => 'user-1',
}))

jest.mock('../../../../lib/dictionaries', () => ({
  DictionaryValue: ({ fallback }: { fallback: React.ReactNode }) => <>{fallback}</>,
  createEmptyCustomerDictionaryMaps: () => ({
    statuses: {},
    sources: {},
    'lifecycle-stages': {},
    'relationship-health': {},
    'company-relationship-types': {},
  }),
  dictionaryValueAppearance: () => 'plain',
  renderDictionaryIcon: () => null,
}))

jest.mock('../../../../components/detail/hooks/useCustomerDictionary', () => ({
  ensureCustomerDictionary: jest.fn(async () => ({ map: {}, entries: [] })),
}))

jest.mock('@open-mercato/core/modules/customers/lib/assignableStaff', () => ({
  ensureCurrentUserFilterOption: (options: unknown[]) => options,
  fetchAssignableStaffMembers: jest.fn(async () => []),
  mapAssignableStaffToFilterOptions: jest.fn(() => []),
}))

jest.mock('../../../../components/list/CollectionPreviewCell', () => ({
  CollectionPreviewCell: () => null,
  normalizeCollectionLabels: (values: string[]) => values.filter(Boolean),
}))

type RowActionItem = {
  id: string
  label: string
  destructive?: boolean
  onSelect?: () => void
}

function extractRowActionItems(row: { id: string; name: string }): RowActionItem[] {
  const rowActions = dataTablePropsCapture.current?.rowActions as ((r: { id: string; name: string }) => React.ReactElement<{ items: RowActionItem[] }>) | undefined
  expect(rowActions).toBeDefined()
  const element = rowActions!(row)
  return element.props.items
}

describe('CustomersCompaniesPage permission gating (#15146)', () => {
  const sampleRow = { id: 'company-1', name: 'Acme Corp' }

  beforeEach(() => {
    dataTablePropsCapture.current = null
    mockChromeState = { payload: { grantedFeatures: [] }, isReady: true }
    mockChromePolicy = { state: 'ready', features: [] }
    apiCallMock.mockReset()
    apiCallOrThrowMock.mockReset()
    confirmMock.mockReset()
    replaceMock.mockReset()
    pushMock.mockReset()
    confirmMock.mockResolvedValue(true)
    apiCallMock.mockResolvedValue({
      ok: true,
      result: {
        items: [{ id: sampleRow.id, display_name: sampleRow.name }],
        total: 1,
        page: 1,
        totalPages: 1,
      },
      cacheStatus: null,
    })
  })

  it('hides create, row delete, bulk delete, and empty-state create CTA for view-only users while keeping view, open-new-tab, and export', async () => {
    mockChromeState = { payload: { grantedFeatures: ['customers.companies.view'] }, isReady: true }
    mockChromePolicy = { state: 'ready', features: ['customers.companies.view'] }

    const { container } = renderWithProviders(<CustomersCompaniesPage />)

    await waitFor(() => expect(dataTablePropsCapture.current?.data).toHaveLength(1))

    expect(dataTablePropsCapture.current?.actions).toBeUndefined()
    expect(dataTablePropsCapture.current?.bulkActions).toBeUndefined()
    expect(dataTablePropsCapture.current?.exporter).toBeDefined()
    expect(container.querySelector('a[href="/backend/customers/companies/create"]')).toBeNull()

    const emptyState = container.querySelector('[data-testid="empty-state"]')
    expect(emptyState?.getAttribute('data-create-href')).toBe('')
    expect(emptyState?.getAttribute('data-create-label')).toBe('')

    const items = extractRowActionItems(sampleRow)
    expect(items.map((item) => item.id)).toEqual(['view', 'open-new-tab'])

    const onRowClick = dataTablePropsCapture.current?.onRowClick as ((row: typeof sampleRow) => void) | undefined
    onRowClick?.(sampleRow)
    expect(pushMock).toHaveBeenCalledWith('/backend/customers/companies-v2/company-1')
  })

  it.each([
    ['pending', { state: 'pending' as const }],
    ['failed', { state: 'failed' as const }],
  ])('fails closed when chrome policy is %s even if stale chrome payload had manage permission', async (_label, policy) => {
    mockChromeState = { payload: { grantedFeatures: ['customers.companies.manage'] }, isReady: true }
    mockChromePolicy = policy

    const { container } = renderWithProviders(<CustomersCompaniesPage />)

    await waitFor(() => expect(dataTablePropsCapture.current?.data).toHaveLength(1))

    expect(dataTablePropsCapture.current?.actions).toBeUndefined()
    expect(dataTablePropsCapture.current?.bulkActions).toBeUndefined()
    expect(container.querySelector('a[href="/backend/customers/companies/create"]')).toBeNull()
    expect(container.querySelector('[data-testid="empty-state"]')?.getAttribute('data-create-href')).toBe('')
    expect(extractRowActionItems(sampleRow).map((item) => item.id)).toEqual(['view', 'open-new-tab'])
  })

  it.each([
    ['explicit feature', ['customers.companies.view', 'customers.companies.manage']],
    ['module wildcard', ['customers.*']],
    ['global wildcard', ['*']],
  ])('shows create, row delete, bulk delete, and empty-state create CTA when user holds %s', async (_label, features) => {
    mockChromeState = { payload: { grantedFeatures: features }, isReady: true }
    mockChromePolicy = { state: 'ready', features }

    const { container } = renderWithProviders(<CustomersCompaniesPage />)

    await waitFor(() => expect(dataTablePropsCapture.current?.data).toHaveLength(1))

    expect(dataTablePropsCapture.current?.actions).toBeDefined()
    expect(container.querySelector('a[href="/backend/customers/companies/create"]')).not.toBeNull()
    expect(dataTablePropsCapture.current?.exporter).toBeDefined()

    const bulkActions = dataTablePropsCapture.current?.bulkActions as Array<{ id: string }> | undefined
    expect(bulkActions?.map((action) => action.id)).toEqual(['delete'])

    const items = extractRowActionItems(sampleRow)
    expect(items.map((item) => item.id)).toEqual(['view', 'open-new-tab', 'delete'])

    const emptyState = container.querySelector('[data-testid="empty-state"]')
    expect(emptyState?.getAttribute('data-create-href')).toBe('/backend/customers/companies/create')
    expect(emptyState?.getAttribute('data-create-label')).toBe('customers.companies.list.actions.new')
  })

  it('aborts an in-flight delete confirmation when manage permission is revoked before confirmation resolves', async () => {
    mockChromeState = { payload: { grantedFeatures: ['customers.companies.view', 'customers.companies.manage'] }, isReady: true }
    mockChromePolicy = { state: 'ready', features: ['customers.companies.view', 'customers.companies.manage'] }

    let resolveConfirm!: (accepted: boolean) => void
    confirmMock.mockImplementationOnce(() => new Promise<boolean>((resolve) => {
      resolveConfirm = resolve
    }))

    const { rerender } = renderWithProviders(<CustomersCompaniesPage />)
    await waitFor(() => expect(dataTablePropsCapture.current?.data).toHaveLength(1))

    const deleteItem = extractRowActionItems(sampleRow).find((item) => item.id === 'delete')
    expect(deleteItem).toBeDefined()

    const deletePromise = deleteItem!.onSelect!()

    mockChromeState = { payload: { grantedFeatures: ['customers.companies.view'] }, isReady: true }
    mockChromePolicy = { state: 'ready', features: ['customers.companies.view'] }
    rerender(<CustomersCompaniesPage />)

    await act(async () => {
      resolveConfirm(true)
      await deletePromise
    })

    expect(apiCallOrThrowMock).not.toHaveBeenCalled()
  })
})
