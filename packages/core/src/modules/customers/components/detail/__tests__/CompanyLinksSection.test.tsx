/** @jest-environment jsdom */

import * as React from 'react'
import { hydrateRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (_key: string, fallback?: string, params?: Record<string, unknown>) =>
    (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (match, name) => (params && name in params ? String(params[name]) : match))
  return { useT: () => translate }
})

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => <a href={href} {...props}>{children}</a>,
}))

const mockReadApiResultOrThrow = jest.fn()
const mockApiCall = jest.fn()
const mockWithScopedApiRequestHeaders = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: (...args: unknown[]) => mockWithScopedApiRequestHeaders(...args),
}))

const mockFlash = jest.fn()
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

const mockRaiseCrudError = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  raiseCrudError: (...args: unknown[]) => mockRaiseCrudError(...args),
}))

const mockSurfaceRecordConflict = jest.fn()
const mockReportTelemetryError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => mockSurfaceRecordConflict(...args),
}))

const mockConfirm = jest.fn()
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: (...args: unknown[]) => mockConfirm(...args), ConfirmDialogElement: null }),
}))

const mockAppEventHandlers: Array<(event: { id: string; payload: Record<string, unknown> }) => void> = []
const mockLiveRefetchPatterns: string[] = []
jest.mock('@open-mercato/ui/backend/injection/useLiveRefetch', () => ({
  useLiveRefetch: (
    pattern: string,
    refetch: () => void,
    options?: { filter?: (event: { id: string; payload: Record<string, unknown> }) => boolean },
  ) => {
    mockLiveRefetchPatterns.push(pattern)
    mockAppEventHandlers.push((event) => {
      if (!options?.filter || options.filter(event)) refetch()
    })
  },
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  ErrorMessage: ({ label, action }: { label: string; action?: React.ReactNode }) => <div>{label}{action}</div>,
  TabEmptyState: ({ title, description, actionLabel, onAction, children }: {
    title: string
    description?: string
    actionLabel?: string
    onAction?: () => void
    children?: React.ReactNode
  }) => (
    <div data-testid="empty-state">
      <p>{title}</p>
      <p>{description}</p>
      {actionLabel ? <button type="button" onClick={onAction}>{actionLabel}</button> : null}
      {children}
    </div>
  ),
}))

type MockColumn = {
  id?: string
  accessorKey?: string
  enableSorting?: boolean
  cell: (info: { row: { original: unknown } }) => React.ReactNode
}
type CapturedTableProps = {
  columns: MockColumn[]
  sorting?: Array<{ id: string; desc: boolean }>
  onSortingChange?: (next: Array<{ id: string; desc: boolean }>) => void
  manualSorting?: boolean
  stickyActionsColumn?: boolean
}
const mockTableProps: CapturedTableProps[] = []

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: CapturedTableProps & {
    data: Array<{ id: string }>
    toolbar?: React.ReactNode
    rowActions?: (row: unknown) => React.ReactNode
  }) => {
    mockTableProps.push(props)
    return (
      <div>
        {props.toolbar}
        <table>
          <tbody>
            {props.data.map((row) => (
              <tr key={row.id} data-testid={`row-${row.id}`}>
                {props.columns.map((column) => (
                  <td key={column.id ?? column.accessorKey} data-testid={`cell-${column.id ?? column.accessorKey}`}>
                    {column.cell({ row: { original: row } })}
                  </td>
                ))}
                <td data-testid="cell-actions">{props.rowActions ? props.rowActions(row) : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  },
}))

jest.mock('@open-mercato/ui/backend/FilterBar', () => ({
  FilterBar: ({ searchValue, onSearchChange, searchTrailing }: {
    searchValue?: string
    onSearchChange?: (value: string) => void
    searchTrailing?: React.ReactNode
  }) => (
    <div>
      <input aria-label="search" value={searchValue ?? ''} onChange={(event) => onSearchChange?.(event.target.value)} />
      {searchTrailing}
    </div>
  ),
}))

jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({ value, onValueChange, children }: { value?: string; onValueChange?: (value: string) => void; children: React.ReactNode }) => (
    <select data-testid="type-filter" value={value} onChange={(event) => onValueChange?.(event.target.value)}>{children}</select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => <option value={value}>{children}</option>,
}))

jest.mock('@open-mercato/ui/backend/RowActions', () => ({
  RowActions: ({ items }: { items: Array<{ id: string; label: string; onSelect: () => void }> }) => (
    <span>
      {items.map((item) => (
        <button key={item.id} type="button" onClick={item.onSelect}>{item.label}</button>
      ))}
    </span>
  ),
}))

type SubmitInput = {
  type: CompanyLinkTypeOption
  relatedRole: 'parent' | 'child'
  relatedCompany: { id: string; displayName: string }
}
type CapturedLinkDialogProps = {
  open: boolean
  companyId: string
  companyName: string
  organizationId: string | null
  link: { id: string } | null
  types: CompanyLinkTypeOption[]
  onOpenChange: (open: boolean) => void
  onSubmit: (input: SubmitInput, link: unknown) => Promise<{ ok: boolean; message?: string }>
}
const mockLinkDialogProps: CapturedLinkDialogProps[] = []
jest.mock('../CompanyLinkDialog', () => ({
  ...jest.requireActual('../CompanyLinkDialog'),
  CompanyLinkDialog: (props: CapturedLinkDialogProps) => {
    mockLinkDialogProps.push(props)
    return props.open ? <div data-testid="link-dialog" data-mode={props.link ? 'edit' : 'add'} /> : null
  },
}))

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { CompanyLinksSection } from '../CompanyLinksSection'
import { buildCompanyLinkEndpoints } from '../CompanyLinkDialog'
import type { CompanyLinkTypeOption } from '../companyLinkTypes'

const COMPANY_ID = 'company-self'
const FRANCHISE_TYPE = {
  id: 'type-franchise',
  name: 'Franchise',
  dependencyType: 'parent_child',
  parentLabel: 'Franchisor',
  childLabel: 'Franchisee',
  updatedAt: '2026-12-01T09:00:00.000Z',
  usageCount: 1,
}
const CHILD_ROW = {
  id: 'link-1',
  updatedAt: '2026-12-01T10:00:00.000Z',
  role: 'child',
  label: 'Franchisee',
  linkType: { id: 'type-franchise', name: 'Franchise', dependencyType: 'parent_child', parentLabel: 'Franchisor', childLabel: 'Franchisee' },
  relatedCompany: { id: 'company-related', displayName: 'Related Retail', deletedAt: null },
}

function mockApi(options: { types: unknown[]; links: unknown[]; total?: number; organizationInScope?: boolean }) {
  mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/customers/company-link-types')) return { items: options.types }
    return {
      items: options.links,
      total: options.total ?? options.links.length,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      organizationInScope: options.organizationInScope ?? true,
    }
  })
}

function renderSection(props: Partial<React.ComponentProps<typeof CompanyLinksSection>> = {}) {
  return render(<CompanyLinksSection companyId={COMPANY_ID} companyName="Self Co" canManage {...props} />)
}

function latestLinkDialogProps(): CapturedLinkDialogProps {
  const props = mockLinkDialogProps[mockLinkDialogProps.length - 1]
  if (!props) throw new Error('CompanyLinkDialog was not rendered')
  return props
}

function emitAppEvent(payload: Record<string, unknown>) {
  const handler = mockAppEventHandlers[mockAppEventHandlers.length - 1]
  if (!handler) throw new Error('no app event handler registered')
  handler({ id: 'customers.company_link.created', payload })
}

function rowAction(name: string): HTMLElement {
  return within(screen.getByTestId('cell-actions')).getByRole('button', { name })
}

function linksRequestCount(): number {
  return mockReadApiResultOrThrow.mock.calls.filter((call) => String(call[0]).includes('/links?')).length
}

const PARTNER_TYPE = { ...FRANCHISE_TYPE, id: 'type-partner', name: 'Partner', dependencyType: 'equal', parentLabel: null, childLabel: null }
const PARTNER_ROW = {
  ...CHILD_ROW,
  id: 'link-2',
  role: 'peer',
  label: 'Partner',
  linkType: { id: 'type-partner', name: 'Partner', dependencyType: 'equal', parentLabel: null, childLabel: null },
  relatedCompany: { id: 'company-partner', displayName: 'Partner Co', deletedAt: null },
}
const ALPHA = { id: 'company-a', displayName: 'Alpha Co' }

function latestTableProps(): CapturedTableProps {
  const props = mockTableProps[mockTableProps.length - 1]
  if (!props) throw new Error('DataTable was not rendered')
  return props
}

function linksUrls(): string[] {
  return mockReadApiResultOrThrow.mock.calls.map((call) => String(call[0])).filter((url) => url.includes('/links?'))
}

beforeEach(() => {
  jest.clearAllMocks()
  mockAppEventHandlers.length = 0
  mockLiveRefetchPatterns.length = 0
  mockLinkDialogProps.length = 0
  mockTableProps.length = 0
  mockWithScopedApiRequestHeaders.mockImplementation(async (_headers: unknown, run: () => Promise<unknown>) => run())
  mockApiCall.mockResolvedValue({ ok: true, response: new Response('{}') })
  mockRaiseCrudError.mockImplementation(async () => {
    throw new Error('request failed')
  })
  mockSurfaceRecordConflict.mockReturnValue(false)
  mockConfirm.mockResolvedValue(true)
})

describe('CompanyLinksSection', () => {
  it('lists the company first and shows the type name only when it differs from the label', async () => {
    mockApi({ types: [FRANCHISE_TYPE, PARTNER_TYPE], links: [CHILD_ROW, PARTNER_ROW] })
    const onTotalChange = jest.fn()
    renderSection({ onTotalChange })
    const link = await screen.findByRole('link', { name: 'Related Retail' })
    expect(link.getAttribute('href')).toBe('/backend/customers/companies-v2/company-related?tab=relationships')
    expect(latestTableProps().columns.map((column) => column.id)).toEqual(['relatedCompany', 'relationship'])
    const directed = within(screen.getByTestId('row-link-1')).getByTestId('cell-relationship')
    expect(directed.textContent).toBe('FranchiseeFranchise')
    const equal = within(screen.getByTestId('row-link-2')).getByTestId('cell-relationship')
    expect(equal.textContent).toBe('Partner')
    expect(screen.queryByRole('heading')).toBeNull()
    expect(onTotalChange).toHaveBeenCalledWith(2)
    expect(linksUrls()[0]).toBe(`/api/customers/companies/${COMPANY_ID}/links?page=1&pageSize=20&sort=name-asc`)
  })

  it('sorts by company through the API and keeps row actions pinned', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    const table = latestTableProps()
    expect(table.manualSorting).toBe(true)
    expect(table.stickyActionsColumn).toBe(true)
    expect(table.sorting).toEqual([{ id: 'relatedCompany', desc: false }])
    expect(table.columns.map((column) => column.enableSorting)).toEqual([true, false])
    act(() => table.onSortingChange?.([{ id: 'relatedCompany', desc: true }]))
    await waitFor(() => expect(linksUrls().at(-1)).toContain('sort=name-desc'))
    act(() => latestTableProps().onSortingChange?.([]))
    await waitFor(() => expect(linksUrls().at(-1)).toContain('sort=name-asc'))
    expect(latestTableProps().sorting).toEqual([{ id: 'relatedCompany', desc: false }])
  })

  it('repeats the row actions next to the company for narrow screens', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    const inline = screen.getByTestId('company-link-row-actions-inline')
    expect(inline.className).toContain('md:hidden')
    expect(within(screen.getByTestId('cell-relatedCompany')).getByRole('button', { name: 'Remove' })).toBeTruthy()
    fireEvent.click(within(inline).getByRole('button', { name: 'Edit' }))
    expect(screen.getByTestId('link-dialog').getAttribute('data-mode')).toBe('edit')
  })

  it('offers only Remove while the relationship types are unavailable', async () => {
    mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/company-link-types')) throw new Error('boom')
      return { items: [CHILD_ROW], total: 1, page: 1, pageSize: 20, totalPages: 1 }
    })
    renderSection()
    await screen.findByTestId('company-links-types-error')
    await screen.findByRole('link', { name: 'Related Retail' })
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(rowAction('Remove')).toBeTruthy()
  })

  it('filters by type from an inline select only when there is more than one type', async () => {
    mockApi({ types: [FRANCHISE_TYPE, PARTNER_TYPE], links: [CHILD_ROW] })
    const first = renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    fireEvent.change(await screen.findByTestId('type-filter'), { target: { value: 'type-partner' } })
    await waitFor(() => expect(linksUrls().at(-1)).toContain('linkTypeId=type-partner'))
    fireEvent.change(screen.getByTestId('type-filter'), { target: { value: 'all' } })
    await waitFor(() => expect(linksUrls().at(-1)).not.toContain('linkTypeId'))
    first.unmount()
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    expect(screen.queryByTestId('type-filter')).toBeNull()
  })

  it('keeps the table while a cleared filter with no matches is reloading', async () => {
    let releaseUnfiltered: (() => void) | null = null
    let holdUnfiltered = false
    mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/company-link-types')) return { items: [FRANCHISE_TYPE, PARTNER_TYPE] }
      if (url.includes('linkTypeId=type-partner')) return { items: [], total: 0, page: 1, pageSize: 20, totalPages: 1 }
      if (holdUnfiltered) await new Promise<void>((resolve) => { releaseUnfiltered = resolve })
      return { items: [CHILD_ROW], total: 1, page: 1, pageSize: 20, totalPages: 1 }
    })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    fireEvent.change(screen.getByTestId('type-filter'), { target: { value: 'type-partner' } })
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Related Retail' })).toBeNull())
    holdUnfiltered = true
    fireEvent.change(screen.getByTestId('type-filter'), { target: { value: 'all' } })
    await waitFor(() => expect(releaseUnfiltered).not.toBeNull())
    expect(screen.queryByTestId('empty-state')).toBeNull()
    expect(screen.getByTestId('type-filter')).toBeTruthy()
    await act(async () => releaseUnfiltered?.())
    expect(await screen.findByRole('link', { name: 'Related Retail' })).toBeTruthy()
  })

  it('sends at most the 200 characters of a search the API accepts', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    fireEvent.change(screen.getByLabelText('search'), { target: { value: 'x'.repeat(300) } })
    await waitFor(() => expect(linksUrls().at(-1)).toContain('search='))
    expect(new URL(linksUrls().at(-1) as string, 'http://localhost').searchParams.get('search')).toBe('x'.repeat(200))
  })

  it('keeps the known types, the filter and Edit when a later types refresh fails', async () => {
    let failTypes = false
    mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/company-link-types')) {
        if (failTypes) throw new Error('boom')
        return { items: [FRANCHISE_TYPE, PARTNER_TYPE] }
      }
      return { items: [CHILD_ROW], total: 1, page: 1, pageSize: 20, totalPages: 1 }
    })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    fireEvent.change(screen.getByTestId('type-filter'), { target: { value: 'type-franchise' } })
    await waitFor(() => expect(linksUrls().at(-1)).toContain('linkTypeId=type-franchise'))
    failTypes = true
    act(() => emitAppEvent({ sourceCompanyEntityId: COMPANY_ID, targetCompanyEntityId: 'company-related' }))
    await screen.findByTestId('company-links-types-error')
    expect((screen.getByTestId('type-filter') as HTMLSelectElement).value).toBe('type-franchise')
    expect(linksUrls().at(-1)).toContain('linkTypeId=type-franchise')
    expect(rowAction('Edit')).toBeTruthy()
  })

  it('drops the type filter when its type is gone', async () => {
    let types: unknown[] = [FRANCHISE_TYPE, PARTNER_TYPE]
    mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/company-link-types')) return { items: types }
      return { items: [CHILD_ROW], total: 1, page: 1, pageSize: 20, totalPages: 1 }
    })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    fireEvent.change(screen.getByTestId('type-filter'), { target: { value: 'type-partner' } })
    await waitFor(() => expect(linksUrls().at(-1)).toContain('linkTypeId=type-partner'))
    types = [FRANCHISE_TYPE]
    act(() => emitAppEvent({ sourceCompanyEntityId: COMPANY_ID, targetCompanyEntityId: 'company-related' }))
    await waitFor(() => expect(screen.queryByTestId('type-filter')).toBeNull())
    await waitFor(() => expect(linksUrls().at(-1)).not.toContain('linkTypeId'))
  })

  it('drops the type filter when its select disappears with the last other type', async () => {
    let types: unknown[] = [FRANCHISE_TYPE, PARTNER_TYPE]
    mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/company-link-types')) return { items: types }
      return { items: [CHILD_ROW], total: 1, page: 1, pageSize: 20, totalPages: 1 }
    })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    fireEvent.change(screen.getByTestId('type-filter'), { target: { value: 'type-franchise' } })
    await waitFor(() => expect(linksUrls().at(-1)).toContain('linkTypeId=type-franchise'))
    types = [FRANCHISE_TYPE]
    act(() => emitAppEvent({ sourceCompanyEntityId: COMPANY_ID, targetCompanyEntityId: 'company-related' }))
    await waitFor(() => expect(screen.queryByTestId('type-filter')).toBeNull())
    await waitFor(() => expect(linksUrls().at(-1)).not.toContain('linkTypeId'))
  })

  it('shows the empty state with an add action when types exist', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [] })
    renderSection()
    expect(await screen.findByText('Record partners, franchise networks and other links between companies.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add relationship' }))
    expect(screen.getByTestId('link-dialog').getAttribute('data-mode')).toBe('add')
  })

  it('links to the settings when no types exist and the user can open them', async () => {
    mockApi({ types: [], links: [] })
    const onActionChange = jest.fn()
    renderSection({ canOpenSettings: true, onActionChange })
    expect(await screen.findByText('No relationship types are defined yet. Add one in the customer settings to start relating companies.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Open customer settings' }).getAttribute('href')).toBe('/backend/config/customers#company-link-types')
    expect(screen.queryByRole('button', { name: 'Add relationship' })).toBeNull()
    expect(onActionChange.mock.calls.every((call) => call[0] === null)).toBe(true)
  })

  it('keeps a readable link when the name of the related company is hidden', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [{ ...CHILD_ROW, relatedCompany: { ...CHILD_ROW.relatedCompany, displayName: '' } }] })
    renderSection()
    expect(await screen.findByRole('link', { name: 'Unnamed company' })).toBeTruthy()
  })

  it('carries the organization of the viewed company to the settings', async () => {
    mockApi({ types: [], links: [] })
    renderSection({ canOpenSettings: true, companyOrganizationId: 'org-child' })
    const link = await screen.findByRole('link', { name: 'Open customer settings' })
    expect(link.getAttribute('href')).toBe('/backend/config/customers?linkTypesOrganizationId=org-child#company-link-types')
  })

  it.each([{ rows: 'no rows', links: [] }, { rows: 'rows', links: [CHILD_ROW] }])(
    'asks to switch the organization instead of claiming there are no types, with $rows',
    async ({ links }) => {
      mockApi({ types: [], links, organizationInScope: false })
      renderSection({ canOpenSettings: true })
      expect(await screen.findByText('This company belongs to an organization outside the current selection. Switch to its organization to add or edit relationships.')).toBeTruthy()
      expect(screen.queryByText(/No relationship types are defined yet/)).toBeNull()
      expect(screen.queryByRole('link', { name: 'Open customer settings' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Add relationship' })).toBeNull()
    },
  )

  it('tells users without settings access to ask an administrator', async () => {
    mockApi({ types: [], links: [] })
    renderSection()
    expect(await screen.findByText('No relationship types are defined yet. Ask an administrator to add one in the customer settings.')).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Open customer settings' })).toBeNull()
  })

  it('shows a retryable error instead of the missing-types hint when types fail to load', async () => {
    let failTypes = true
    mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/customers/company-link-types')) {
        if (failTypes) throw new Error('boom')
        return { items: [FRANCHISE_TYPE] }
      }
      return { items: [], total: 0, page: 1, pageSize: 20, totalPages: 1 }
    })
    renderSection({ canOpenSettings: true })
    const typesError = await screen.findByTestId('company-links-types-error')
    expect(typesError.textContent).toContain('Failed to load relationship types.')
    expect(screen.queryByTestId('empty-state')).toBeNull()
    failTypes = false
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'customers', code: 'customers.company_link_types_load_failed' }),
    )
    fireEvent.click(within(typesError).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Add relationship' })).toBeTruthy()
    expect(screen.queryByTestId('company-links-types-error')).toBeNull()
  })

  it('hides the add action and row actions without the manage permission', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    const onActionChange = jest.fn()
    renderSection({ canManage: false, onActionChange })
    await screen.findByRole('link', { name: 'Related Retail' })
    expect(onActionChange).toHaveBeenCalled()
    expect(onActionChange.mock.calls.every((call) => call[0] === null)).toBe(true)
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  })

  it('publishes the add action once types load for a manager and opens the add dialog', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    const onActionChange = jest.fn()
    renderSection({ onActionChange })
    await waitFor(() => expect(onActionChange).toHaveBeenLastCalledWith(expect.objectContaining({ label: 'Add relationship' })))
    const action = onActionChange.mock.calls.at(-1)?.[0] as { disabled?: boolean; onClick: () => void }
    expect(action.disabled).toBeUndefined()
    act(() => action.onClick())
    expect(screen.getByTestId('link-dialog').getAttribute('data-mode')).toBe('add')
    expect(latestLinkDialogProps()).toEqual(expect.objectContaining({ companyId: COMPANY_ID, companyName: 'Self Co', link: null }))
  })

  it('removes a relationship with a DELETE carrying the optimistic-lock header', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    const runGuardedMutation = jest.fn()
    runGuardedMutation.mockImplementation(async (operation: () => Promise<unknown>) => operation())
    renderSection({ runGuardedMutation })
    await screen.findByRole('link', { name: 'Related Retail' })
    fireEvent.click(rowAction('Remove'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ text: 'Remove the relationship with Related Retail?' }))
    expect(mockWithScopedApiRequestHeaders.mock.calls[0][0]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: CHILD_ROW.updatedAt })
    expect(mockApiCall).toHaveBeenCalledWith('/api/customers/company-links', expect.objectContaining({
      method: 'DELETE',
      body: JSON.stringify({ id: 'link-1' }),
    }))
    expect(runGuardedMutation).toHaveBeenCalledWith(expect.any(Function), { action: 'delete', id: 'link-1' })
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Relationship removed', 'success'))
  })

  it('does not call the API when the removal is not confirmed', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    mockConfirm.mockResolvedValue(false)
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    fireEvent.click(rowAction('Remove'))
    await waitFor(() => expect(mockConfirm).toHaveBeenCalled())
    expect(mockApiCall).not.toHaveBeenCalled()
  })
})

describe('CompanyLinksSection add and edit', () => {
  it('creates one relationship in the viewed company organization and offers only its types', async () => {
    const ownPartner = { ...PARTNER_TYPE, organizationId: 'org-company' }
    const foreignPartner = { ...PARTNER_TYPE, id: 'type-partner-foreign', organizationId: 'org-other' }
    mockApi({ types: [foreignPartner, ownPartner], links: [CHILD_ROW] })
    const runGuardedMutation = jest.fn(async (operation: () => Promise<unknown>) => operation())
    renderSection({ companyOrganizationId: 'org-company', runGuardedMutation: runGuardedMutation as never })
    await screen.findByRole('link', { name: 'Related Retail' })
    expect(mockReadApiResultOrThrow.mock.calls.map((call) => String(call[0]))).toContain(
      '/api/customers/company-link-types?page=1&pageSize=100&organizationId=org-company',
    )
    await waitFor(() => expect(latestLinkDialogProps().types.map((type) => type.id)).toEqual(['type-partner']))
    expect(latestLinkDialogProps().organizationId).toBe('org-company')
    const requestsBefore = linksRequestCount()
    const result = await latestLinkDialogProps().onSubmit(
      { type: ownPartner as CompanyLinkTypeOption, relatedRole: 'child', relatedCompany: ALPHA },
      null,
    )
    expect(result).toEqual({ ok: true })
    const body = { organizationId: 'org-company', linkTypeId: 'type-partner', linkTypeUpdatedAt: PARTNER_TYPE.updatedAt, sourceCompanyId: COMPANY_ID, targetCompanyId: 'company-a' }
    expect(mockApiCall).toHaveBeenCalledTimes(1)
    expect(mockApiCall).toHaveBeenCalledWith('/api/customers/company-links', expect.objectContaining({ method: 'POST', body: JSON.stringify(body) }))
    expect(mockWithScopedApiRequestHeaders).not.toHaveBeenCalled()
    expect(runGuardedMutation).toHaveBeenCalledWith(expect.any(Function), { action: 'create', ...body })
    expect(mockFlash).toHaveBeenCalledWith('Relationship added', 'success')
    await waitFor(() => expect(linksRequestCount()).toBeGreaterThan(requestsBefore))
  })

  it('stores the related company as the parent when the viewed company is the child', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    await latestLinkDialogProps().onSubmit(
      { type: FRANCHISE_TYPE as CompanyLinkTypeOption, relatedRole: 'parent', relatedCompany: ALPHA },
      null,
    )
    expect(mockApiCall).toHaveBeenCalledWith('/api/customers/company-links', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ linkTypeId: 'type-franchise', linkTypeUpdatedAt: FRANCHISE_TYPE.updatedAt, sourceCompanyId: 'company-a', targetCompanyId: COMPANY_ID }),
    }))
  })

  it('returns the failure to the dialog instead of a toast', async () => {
    mockApi({ types: [PARTNER_TYPE], links: [CHILD_ROW] })
    mockApiCall.mockResolvedValue({ ok: false, response: new Response('{}', { status: 409 }) })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    const requestsBefore = linksRequestCount()
    const result = await latestLinkDialogProps().onSubmit(
      { type: PARTNER_TYPE as CompanyLinkTypeOption, relatedRole: 'child', relatedCompany: ALPHA },
      null,
    )
    expect(result).toEqual({ ok: false, message: 'request failed' })
    expect(mockFlash).not.toHaveBeenCalled()
    expect(linksRequestCount()).toBe(requestsBefore)
  })

  it.each([
    ['parent', 'Self Co'],
    ['child', 'Alpha Co'],
  ] as const)('names the child company when it already has a parent (related company is the %s)', async (relatedRole, childName) => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    mockApiCall.mockResolvedValue({ ok: false, response: new Response('{}', { status: 409 }) })
    mockRaiseCrudError.mockImplementation(async () => {
      throw Object.assign(new Error('This company already has a parent of this relationship type.'), { code: 'company_link_parent_exists' })
    })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    const result = await latestLinkDialogProps().onSubmit(
      { type: FRANCHISE_TYPE as CompanyLinkTypeOption, relatedRole, relatedCompany: ALPHA },
      null,
    )
    expect(result).toEqual({ ok: false, message: `${childName} already has a parent of this relationship type.` })
  })

  it('updates a relationship with the optimistic-lock header and keeps the pair for equal types', async () => {
    mockApi({ types: [FRANCHISE_TYPE, PARTNER_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    fireEvent.click(rowAction('Edit'))
    expect(screen.getByTestId('link-dialog').getAttribute('data-mode')).toBe('edit')
    const link = latestLinkDialogProps().link
    expect(link).toEqual(expect.objectContaining({ id: 'link-1' }))
    const related = { id: 'company-related', displayName: 'Related Retail' }
    await latestLinkDialogProps().onSubmit({ type: FRANCHISE_TYPE as CompanyLinkTypeOption, relatedRole: 'child', relatedCompany: related }, link)
    expect(mockWithScopedApiRequestHeaders.mock.calls[0][0]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: CHILD_ROW.updatedAt })
    expect(mockApiCall).toHaveBeenLastCalledWith('/api/customers/company-links', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ id: 'link-1', linkTypeId: 'type-franchise', linkTypeUpdatedAt: FRANCHISE_TYPE.updatedAt, sourceCompanyId: COMPANY_ID, targetCompanyId: 'company-related' }),
    }))
    expect(mockFlash).toHaveBeenCalledWith('Relationship updated', 'success')
    await latestLinkDialogProps().onSubmit({ type: PARTNER_TYPE as CompanyLinkTypeOption, relatedRole: 'child', relatedCompany: related }, link)
    expect(mockApiCall).toHaveBeenLastCalledWith('/api/customers/company-links', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ id: 'link-1', linkTypeId: 'type-partner', linkTypeUpdatedAt: PARTNER_TYPE.updatedAt }),
    }))
  })

  it('reloads the types and asks for the direction again when the type changed before the save', async () => {
    mockApi({ types: [PARTNER_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    await waitFor(() => expect(latestLinkDialogProps().types).toHaveLength(1))
    const directional = { ...FRANCHISE_TYPE, id: 'type-partner', updatedAt: '2026-12-01T11:00:00.000Z' }
    mockApi({ types: [directional], links: [CHILD_ROW] })
    mockApiCall.mockResolvedValue({ ok: false, response: new Response('{}', { status: 409 }) })
    mockRaiseCrudError.mockImplementation(async () => {
      throw Object.assign(new Error('type changed'), { status: 409, code: 'company_link_type_changed' })
    })
    let result: unknown
    await act(async () => {
      result = await latestLinkDialogProps().onSubmit(
        { type: PARTNER_TYPE as CompanyLinkTypeOption, relatedRole: 'child', relatedCompany: ALPHA },
        null,
      )
    })
    expect(result).toEqual({
      ok: false,
      directionOutdated: true,
      message: 'This relationship type changed while the form was open. Check the type and the direction, then save again.',
    })
    await waitFor(() => expect(latestLinkDialogProps().types[0]).toMatchObject({ dependencyType: 'parent_child', updatedAt: directional.updatedAt }))
    expect(mockFlash).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).not.toHaveBeenCalled()
  })

  it('stops offering a type that was deleted while the form was open', async () => {
    mockApi({ types: [FRANCHISE_TYPE, PARTNER_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    await waitFor(() => expect(latestLinkDialogProps().types).toHaveLength(2))
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    mockApiCall.mockResolvedValue({ ok: false, response: new Response('{}', { status: 404 }) })
    mockRaiseCrudError.mockImplementation(async () => {
      throw Object.assign(new Error('Relationship type not found.'), { status: 404, code: 'company_link_type_not_found' })
    })
    let result: unknown
    await act(async () => {
      result = await latestLinkDialogProps().onSubmit({ type: PARTNER_TYPE as CompanyLinkTypeOption, relatedRole: null, relatedCompany: ALPHA }, null)
    })
    expect(result).toEqual({ ok: false, message: 'Relationship type not found.' })
    await waitFor(() => expect(latestLinkDialogProps().types).toHaveLength(1))
  })

  it('leaves a stale edit to the conflict bar without an inline message', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    mockApiCall.mockResolvedValue({ ok: false, response: new Response('{}', { status: 409 }) })
    mockSurfaceRecordConflict.mockReturnValue(true)
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    fireEvent.click(rowAction('Edit'))
    const link = latestLinkDialogProps().link
    const result = await latestLinkDialogProps().onSubmit(
      { type: FRANCHISE_TYPE as CompanyLinkTypeOption, relatedRole: 'parent', relatedCompany: { id: 'company-related', displayName: 'Related Retail' } },
      link,
    )
    expect(result).toEqual({ ok: false })
    expect(mockFlash).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).not.toHaveBeenCalled()
    expect(latestLinkDialogProps().open).toBe(true)
    const requestsBefore = linksRequestCount()
    const conflictOptions = mockSurfaceRecordConflict.mock.calls[0][2] as { onRefresh: () => void }
    act(() => conflictOptions.onRefresh())
    expect(latestLinkDialogProps().open).toBe(false)
    await waitFor(() => expect(linksRequestCount()).toBe(requestsBefore + 1))
  })

  it('reports an unexpected save failure but not an answer from a server rule', async () => {
    mockApi({ types: [PARTNER_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    const input = { type: PARTNER_TYPE as CompanyLinkTypeOption, relatedRole: 'child' as const, relatedCompany: ALPHA }
    mockApiCall.mockResolvedValue({ ok: false, response: new Response('{}', { status: 409 }) })
    mockRaiseCrudError.mockImplementation(async () => {
      throw Object.assign(new Error('duplicate'), { status: 409, code: 'company_link_duplicate' })
    })
    expect(await latestLinkDialogProps().onSubmit(input, null)).toEqual({ ok: false, message: 'duplicate' })
    expect(mockReportTelemetryError).not.toHaveBeenCalled()
    mockApiCall.mockRejectedValue(new TypeError('network down'))
    expect(await latestLinkDialogProps().onSubmit(input, null)).toEqual({ ok: false, message: 'network down' })
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'customers', code: 'customers.company_link_save_failed' }),
    )
  })

  it('keeps the tab count current when a relationship is added under a filter', async () => {
    mockApi({ types: [FRANCHISE_TYPE, PARTNER_TYPE], links: [CHILD_ROW], total: 1 })
    const onTotalChange = jest.fn()
    renderSection({ onTotalChange })
    await screen.findByRole('link', { name: 'Related Retail' })
    expect(onTotalChange).toHaveBeenLastCalledWith(1)
    fireEvent.change(screen.getByTestId('type-filter'), { target: { value: 'type-partner' } })
    await waitFor(() => expect(linksUrls()[linksUrls().length - 1]).toContain('linkTypeId=type-partner'))
    onTotalChange.mockClear()
    await act(async () => {
      await latestLinkDialogProps().onSubmit(
        { type: PARTNER_TYPE as CompanyLinkTypeOption, relatedRole: 'child', relatedCompany: ALPHA },
        null,
      )
    })
    expect(onTotalChange).toHaveBeenLastCalledWith(2)
  })
})

describe('CompanyLinksSection live updates', () => {
  it('reloads only for relationship events that involve the viewed company', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    expect(new Set(mockLiveRefetchPatterns)).toEqual(new Set(['customers.company_link.*']))
    const requestsBefore = linksRequestCount()
    emitAppEvent({ sourceCompanyEntityId: 'company-x', targetCompanyEntityId: 'company-y' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(linksRequestCount()).toBe(requestsBefore)
    emitAppEvent({ sourceCompanyEntityId: 'company-x', targetCompanyEntityId: COMPANY_ID })
    await waitFor(() => expect(linksRequestCount()).toBe(requestsBefore + 1))
  })

  it('keeps the dialog types stable when a reload returns the same types', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    await waitFor(() => expect(latestLinkDialogProps().types.map((type) => type.id)).toEqual(['type-franchise']))
    const typesBefore = latestLinkDialogProps().types
    const typeRequestsBefore = mockReadApiResultOrThrow.mock.calls.filter((call) => String(call[0]).startsWith('/api/customers/company-link-types')).length
    emitAppEvent({ sourceCompanyEntityId: COMPANY_ID, targetCompanyEntityId: 'company-y' })
    await waitFor(() =>
      expect(mockReadApiResultOrThrow.mock.calls.filter((call) => String(call[0]).startsWith('/api/customers/company-link-types')).length).toBeGreaterThan(typeRequestsBefore),
    )
    await waitFor(() => expect(screen.getByRole('link', { name: 'Related Retail' })).toBeTruthy())
    expect(latestLinkDialogProps().types).toBe(typesBefore)
  })
})

describe('buildCompanyLinkEndpoints', () => {
  const parentChild = FRANCHISE_TYPE as CompanyLinkTypeOption
  const equal: CompanyLinkTypeOption = { ...parentChild, id: 'type-partner', name: 'Partner', dependencyType: 'equal', parentLabel: null, childLabel: null }

  it('stores the viewed company as parent (source) when the related company is the child', () => {
    expect(buildCompanyLinkEndpoints(COMPANY_ID, 'company-related', parentChild, 'child')).toEqual({
      sourceCompanyId: COMPANY_ID,
      targetCompanyId: 'company-related',
    })
  })

  it('stores the related company as parent (source) when it is the parent', () => {
    expect(buildCompanyLinkEndpoints(COMPANY_ID, 'company-related', parentChild, 'parent')).toEqual({
      sourceCompanyId: 'company-related',
      targetCompanyId: COMPANY_ID,
    })
  })

  it('ignores the role for equal types', () => {
    expect(buildCompanyLinkEndpoints(COMPANY_ID, 'company-related', equal, 'parent')).toEqual({
      sourceCompanyId: COMPANY_ID,
      targetCompanyId: 'company-related',
    })
  })
})

describe('hydration', () => {
  it('renders the same markup on the server and on the first client pass', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    const element = <CompanyLinksSection companyId={COMPANY_ID} companyName="Self Co" companyOrganizationId="org-1" canManage canOpenSettings />
    const container = document.createElement('div')
    document.body.appendChild(container)
    container.innerHTML = renderToString(element)
    expect(container.innerHTML).not.toBe('')
    const onRecoverableError = jest.fn()
    let root: Root | undefined
    await act(async () => {
      root = hydrateRoot(container, element, { onRecoverableError })
    })
    expect(onRecoverableError).not.toHaveBeenCalled()
    await act(async () => root?.unmount())
    container.remove()
  })
})
