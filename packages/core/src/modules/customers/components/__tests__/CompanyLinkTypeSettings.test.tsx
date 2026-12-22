/** @jest-environment jsdom */

import * as React from 'react'
import { hydrateRoot, type Root } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { createPortal } from 'react-dom'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (_key: string, fallback?: string, params?: Record<string, unknown>) =>
    (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (match, name) => (params && name in params ? String(params[name]) : match))
  return { useT: () => translate }
})

let mockScopeVersion = 0
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScopeVersion,
}))

const mockLoadTypes = jest.fn()
const mockLoadOrganizations = jest.fn()
let mockSearch = ''
let mockRenderPortaledOption = false
jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(mockSearch),
}))

jest.mock('@open-mercato/ui/primitives/select', () => ({
  Select: ({ value, onValueChange, children }: { value?: string; onValueChange?: (value: string) => void; children: React.ReactNode }) => {
    const trigger = React.Children.toArray(children)[0] as React.ReactElement<{ 'data-testid'?: string }>
    return (
      <select data-testid={trigger.props['data-testid']} value={value} onChange={(event) => onValueChange?.(event.target.value)}>
        <option value="" />
        {children}
        {mockRenderPortaledOption && trigger.props['data-testid'] === 'company-link-type-organization'
          ? createPortal(<button type="button" data-testid="portaled-option" />, document.body)
          : null}
      </select>
    )
  },
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => <option value={value}>{children}</option>,
}))

const mockApiCall = jest.fn()
const mockWithScopedApiRequestHeaders = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (url: string, ...args: unknown[]) =>
    url.startsWith('/api/directory/organization-switcher') ? mockLoadOrganizations(url, ...args) : mockLoadTypes(url, ...args),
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
jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => mockSurfaceRecordConflict(...args),
}))

const mockReportTelemetryError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

const mockConfirm = jest.fn()
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: (...args: unknown[]) => mockConfirm(...args), ConfirmDialogElement: null }),
}))

type MockColumn = {
  id?: string
  accessorKey?: string
  header?: string
  enableSorting?: boolean
  cell: (info: { row: { original: unknown } }) => React.ReactNode
}
type CapturedTableProps = {
  title?: string
  columns: MockColumn[]
  sorting?: Array<{ id: string; desc: boolean }>
  onSortingChange?: (next: Array<{ id: string; desc: boolean }>) => void
  stickyActionsColumn?: boolean
  refreshButton?: { label: string; onRefresh: () => void }
}
const mockTableProps: CapturedTableProps[] = []

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: (props: CapturedTableProps & {
    data: Array<{ id: string }>
    actions?: React.ReactNode
    emptyState?: React.ReactNode
    isLoading?: boolean
    searchValue?: string
    onSearchChange?: (value: string) => void
    rowActions?: (row: unknown) => React.ReactNode
  }) => {
    mockTableProps.push(props)
    return (
      <div>
        <span data-testid="table-title">{props.title}</span>
        {props.actions}
        <input aria-label="search" value={props.searchValue ?? ''} onChange={(event) => props.onSearchChange?.(event.target.value)} />
        {props.data.length === 0 && !props.isLoading ? props.emptyState : null}
        <table>
          <tbody>
            {props.data.map((row) => (
              <tr key={row.id} data-testid={`row-${row.id}`}>
                {props.columns.map((column) => (
                  <td key={column.id ?? column.accessorKey}>{column.cell({ row: { original: row } })}</td>
                ))}
                <td>{props.rowActions ? props.rowActions(row) : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  },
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

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import CompanyLinkTypeSettings from '../CompanyLinkTypeSettings'
import { resolveScopeOrganizations } from '../useCompanyLinkTypeOrganizations'

const PARTNER = {
  id: 'type-partner',
  name: 'Partner',
  dependencyType: 'equal',
  parentLabel: null,
  childLabel: null,
  updatedAt: '2026-12-01T09:00:00.000Z',
  usageCount: 0,
}
const FRANCHISE = {
  id: 'type-franchise',
  name: 'Franchise',
  dependencyType: 'parent_child',
  parentLabel: 'Franchisor',
  childLabel: 'Franchisee',
  updatedAt: '2026-12-01T10:00:00.000Z',
  usageCount: 4,
}

function rowButton(typeId: string, label: string): HTMLElement {
  const row = screen.getByTestId(`row-${typeId}`)
  const button = Array.from(row.querySelectorAll('button')).find((element) => element.textContent === label)
  if (!button) throw new Error(`[internal] ${label} button missing`)
  return button
}

function editButton(typeId: string): HTMLElement {
  return rowButton(typeId, 'Edit')
}

function rowOrder(): string[] {
  return Array.from(document.querySelectorAll('tr[data-testid^="row-"]')).map((row) => row.getAttribute('data-testid') ?? '')
}

function latestTableProps(): CapturedTableProps {
  const props = mockTableProps[mockTableProps.length - 1]
  if (!props) throw new Error('[internal] DataTable was not rendered')
  return props
}

beforeEach(() => {
  jest.clearAllMocks()
  mockScopeVersion = 0
  mockSearch = ''
  mockRenderPortaledOption = false
  mockTableProps.length = 0
  mockLoadOrganizations.mockResolvedValue({ items: [{ id: 'org-1', name: 'Acme', selectable: true, children: [] }], selectedId: 'org-1' })
  mockLoadTypes.mockResolvedValue({ items: [PARTNER, FRANCHISE] })
  mockApiCall.mockResolvedValue({ ok: true, response: new Response('{}') })
  mockWithScopedApiRequestHeaders.mockImplementation(async (_headers: unknown, run: () => Promise<unknown>) => run())
  mockRaiseCrudError.mockImplementation(async () => {
    throw new Error('request failed')
  })
  mockConfirm.mockResolvedValue(true)
  mockSurfaceRecordConflict.mockReturnValue(false)
})

describe('CompanyLinkTypeSettings', () => {
  it('lists types in a sortable table with their dependency, labels and usage', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-franchise')
    const franchiseRow = screen.getByTestId('row-type-franchise')
    expect(franchiseRow.textContent).toContain('Parent → child')
    expect(franchiseRow.textContent).toContain('Franchisor / Franchisee')
    expect(franchiseRow.textContent).toContain('4')
    const partnerRow = screen.getByTestId('row-type-partner')
    expect(partnerRow.textContent).toContain('Equal')
    expect(partnerRow.textContent).not.toContain(' / ')
    const table = latestTableProps()
    expect(table.title).toBe('Company relationship types')
    expect(table.columns.map((column) => column.header)).toEqual(['Name', 'Dependency', 'Labels', 'In use'])
    expect(table.sorting).toEqual([{ id: 'name', desc: false }])
    expect(table.stickyActionsColumn).toBe(true)
    expect(table.refreshButton?.label).toBe('Refresh')
    expect(rowOrder()).toEqual(['row-type-franchise', 'row-type-partner'])
    expect(mockLoadTypes.mock.calls[0][0]).toBe('/api/customers/company-link-types?page=1&pageSize=100')
  })

  it('follows the structure of the sibling settings sections and is reachable by its anchor', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    const section = screen.getByTestId('company-link-type-settings')
    expect(section.getAttribute('id')).toBe('company-link-types')
    expect(screen.getByRole('heading', { level: 2, name: 'Company relationship types' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Company relationship types' })).toBeTruthy()
  })

  it('searches and sorts the loaded types', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    expect(rowOrder()).toEqual(['row-type-franchise', 'row-type-partner'])
    act(() => latestTableProps().onSortingChange?.([{ id: 'name', desc: true }]))
    expect(rowOrder()).toEqual(['row-type-partner', 'row-type-franchise'])
    act(() => latestTableProps().onSortingChange?.([{ id: 'usageCount', desc: true }]))
    expect(rowOrder()).toEqual(['row-type-franchise', 'row-type-partner'])
    act(() => latestTableProps().onSortingChange?.([{ id: 'usageCount', desc: false }]))
    expect(rowOrder()).toEqual(['row-type-partner', 'row-type-franchise'])
    fireEvent.change(screen.getByLabelText('search'), { target: { value: 'franchisee' } })
    expect(rowOrder()).toEqual(['row-type-franchise'])
    fireEvent.change(screen.getByLabelText('search'), { target: { value: 'nothing' } })
    expect(screen.getByText('No relationship types match the search.')).toBeTruthy()
    expect(screen.queryByText('No relationship types yet.')).toBeNull()
  })

  it('shows a load error with a retry instead of the empty state', async () => {
    mockLoadTypes.mockRejectedValueOnce(new Error('Failed to load relationship types.'))
    render(<CompanyLinkTypeSettings />)
    expect(await screen.findByText('Failed to load relationship types.')).toBeTruthy()
    expect(screen.queryByText('No relationship types yet.')).toBeNull()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'customers', code: 'customers.company_link_types_load_failed' }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByTestId('company-link-type-row-type-partner')).toBeTruthy()
    expect(mockLoadTypes).toHaveBeenCalledTimes(2)
  })

  it('keeps the types of the latest organization when an earlier load answers late', async () => {
    let answerFirstLoad: (value: unknown) => void = () => {}
    mockLoadTypes
      .mockImplementationOnce(() => new Promise((resolve) => { answerFirstLoad = resolve }))
      .mockResolvedValueOnce({ items: [FRANCHISE] })
    const { rerender } = render(<CompanyLinkTypeSettings />)
    mockScopeVersion = 1
    rerender(<CompanyLinkTypeSettings />)
    expect(await screen.findByTestId('company-link-type-row-type-franchise')).toBeTruthy()
    await act(async () => {
      answerFirstLoad({ items: [PARTNER] })
    })
    expect(screen.queryByTestId('company-link-type-row-type-partner')).toBeNull()
    expect(screen.getByTestId('company-link-type-row-type-franchise')).toBeTruthy()
  })

  it('shows the label inputs only for a parent_child type', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    fireEvent.click(screen.getByRole('button', { name: 'Add relationship type' }))
    await screen.findByLabelText('Name')
    expect(screen.queryByLabelText('Parent label')).toBeNull()
    expect(screen.queryByLabelText('Child label')).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: 'Parent → child' }))
    expect(await screen.findByLabelText('Parent label')).toBeTruthy()
    expect(screen.getByLabelText('Child label')).toBeTruthy()
  })

  it('locks the dependency control while the type is in use', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-franchise')
    fireEvent.click(editButton('type-franchise'))
    expect(await screen.findByText('The dependency cannot change while relationships use this type.')).toBeTruthy()
    expect(screen.getByRole('radio', { name: 'Equal' })).toBeDisabled()
    expect(screen.getByRole('radio', { name: 'Parent → child' })).toBeDisabled()
    expect((screen.getByLabelText('Parent label') as HTMLInputElement).value).toBe('Franchisor')
  })

  it('keeps the dependency control enabled for an unused type', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    fireEvent.click(editButton('type-partner'))
    await screen.findByLabelText('Name')
    expect(screen.queryByText('The dependency cannot change while relationships use this type.')).toBeNull()
    expect(screen.getByRole('radio', { name: 'Parent → child' })).not.toBeDisabled()
  })

  it('creates a parent_child type with trimmed labels and keeps Save disabled until both labels are set', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    fireEvent.click(screen.getByRole('button', { name: 'Add relationship type' }))
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: ' Managed by ' } })
    fireEvent.click(screen.getByRole('radio', { name: 'Parent → child' }))
    fireEvent.change(await screen.findByLabelText('Parent label'), { target: { value: ' Manager ' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Child label'), { target: { value: 'Managed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    expect(mockApiCall).toHaveBeenCalledWith('/api/customers/company-link-types', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ organizationId: 'org-1', name: 'Managed by', dependencyType: 'parent_child', parentLabel: 'Manager', childLabel: 'Managed' }),
    }))
    expect(mockWithScopedApiRequestHeaders).not.toHaveBeenCalled()
  })

  it('sends the optimistic-lock header when saving an edit', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    fireEvent.click(editButton('type-partner'))
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Alliance' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    expect(mockWithScopedApiRequestHeaders.mock.calls[0][0]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: PARTNER.updatedAt })
    expect(mockApiCall).toHaveBeenCalledWith('/api/customers/company-link-types', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ id: 'type-partner', name: 'Alliance', dependencyType: 'equal', parentLabel: null, childLabel: null }),
    }))
  })

  it('closes a stale edit and reloads the types when the conflict is refreshed', async () => {
    mockApiCall.mockResolvedValue({ ok: false, response: new Response('{}', { status: 409 }) })
    mockSurfaceRecordConflict.mockReturnValue(true)
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    fireEvent.click(editButton('type-partner'))
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Alliance' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mockSurfaceRecordConflict).toHaveBeenCalledTimes(1))
    expect(screen.getByLabelText('Name')).toBeTruthy()
    expect(mockFlash).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).not.toHaveBeenCalled()
    const loadsBefore = mockLoadTypes.mock.calls.length
    const conflictOptions = mockSurfaceRecordConflict.mock.calls[0][2] as { onRefresh: () => void }
    act(() => conflictOptions.onRefresh())
    await waitFor(() => expect(screen.queryByLabelText('Name')).toBeNull())
    await waitFor(() => expect(mockLoadTypes.mock.calls.length).toBe(loadsBefore + 1))
  })

  it('reports a duplicate name on the Name field and keeps the dialog open', async () => {
    mockApiCall.mockResolvedValue({ ok: false, response: new Response('{}', { status: 409 }) })
    mockRaiseCrudError.mockImplementation(async () => {
      throw Object.assign(new Error('A relationship type with this name already exists.'), { status: 409, code: 'company_link_type_duplicate_name' })
    })
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    fireEvent.click(screen.getByRole('button', { name: 'Add relationship type' }))
    const nameInput = await screen.findByLabelText('Name')
    fireEvent.change(nameInput, { target: { value: 'Partner' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('A relationship type with this name already exists.')).toBeTruthy()
    expect(screen.getByLabelText('Name').getAttribute('aria-invalid')).toBe('true')
    expect(mockFlash).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Partner 2' } })
    expect(screen.queryByText('A relationship type with this name already exists.')).toBeNull()
  })

  it('reloads the types when the dependency was locked by a relationship added meanwhile', async () => {
    mockApiCall.mockResolvedValue({ ok: false, response: new Response('{}', { status: 409 }) })
    mockRaiseCrudError.mockImplementation(async () => {
      throw Object.assign(new Error('locked'), { status: 409, code: 'company_link_type_dependency_type_locked' })
    })
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    fireEvent.click(rowButton('type-partner', 'Edit'))
    await screen.findByLabelText('Name')
    const directional = () => screen.getByRole('radio', { name: 'Parent → child' })
    expect(directional()).not.toBeDisabled()
    fireEvent.click(directional())
    fireEvent.change(await screen.findByLabelText('Parent label'), { target: { value: 'Franchisor' } })
    fireEvent.change(screen.getByLabelText('Child label'), { target: { value: 'Franchisee' } })
    mockLoadTypes.mockResolvedValue({ items: [{ ...PARTNER, usageCount: 1 }] })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('The dependency cannot change while relationships use this type.')).toBeTruthy()
    expect(directional()).toBeDisabled()
    expect(screen.queryByLabelText('Parent label')).toBeNull()
  })

  it('explains why a type in use cannot be deleted without asking for a confirmation', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-franchise')
    fireEvent.click(rowButton('type-franchise', 'Delete'))
    await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
    expect(mockConfirm).toHaveBeenCalledWith({
      title: 'Relationship type is in use',
      text: '"Franchise" is in use (relationships: 4). Remove them or change their type before deleting it.',
      confirmText: false,
      cancelText: 'Close',
    })
    expect(mockApiCall).not.toHaveBeenCalled()
    await waitFor(() => expect(mockLoadTypes).toHaveBeenCalledTimes(2))
  })

  it('scrolls to the section when the page is opened on its anchor and stops retrying once unmounted', async () => {
    const originalScrollIntoView = Element.prototype.scrollIntoView
    const originalHash = window.location.hash
    const scrollIntoView = jest.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    window.location.hash = '#company-link-types'
    jest.useFakeTimers()
    try {
      const view = render(<CompanyLinkTypeSettings />)
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
      expect(scrollIntoView.mock.contexts[0]).toBe(screen.getByTestId('company-link-type-settings'))
      act(() => { jest.advanceTimersByTime(400) })
      expect(scrollIntoView).toHaveBeenCalledTimes(3)
      view.unmount()
      act(() => { jest.advanceTimersByTime(2000) })
      expect(scrollIntoView).toHaveBeenCalledTimes(3)
    } finally {
      jest.useRealTimers()
      window.location.hash = originalHash
      if (originalScrollIntoView) Element.prototype.scrollIntoView = originalScrollIntoView
      else delete (Element.prototype as Partial<Element>).scrollIntoView
    }
  })

  it('deletes an unused type after a confirmation with the optimistic-lock header', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-type-partner')
    fireEvent.click(rowButton('type-partner', 'Delete'))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ variant: 'destructive', text: 'Delete the relationship type "Partner"?' }))
    expect(mockWithScopedApiRequestHeaders.mock.calls[0][0]).toEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: PARTNER.updatedAt })
    expect(mockApiCall).toHaveBeenCalledWith('/api/customers/company-link-types', expect.objectContaining({
      method: 'DELETE',
      body: JSON.stringify({ id: 'type-partner' }),
    }))
    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Relationship type deleted', 'success'))
  })
})

describe('CompanyLinkTypeSettings across organizations', () => {
  const PARENT_AND_CHILD = {
    items: [{ id: 'org-parent', name: 'Acme', selectable: true, children: [{ id: 'org-child', name: 'Retail', selectable: true, children: [] }] }],
    selectedId: 'org-parent',
  }
  const PARENT_PARTNER = { ...PARTNER, id: 'partner-parent', organizationId: 'org-parent' }
  const CHILD_PARTNER = { ...PARTNER, id: 'partner-child', organizationId: 'org-child' }

  beforeEach(() => {
    mockLoadOrganizations.mockResolvedValue(PARENT_AND_CHILD)
    mockLoadTypes.mockImplementation(async (url: string) => {
      const organizationId = new URL(url, 'http://localhost').searchParams.get('organizationId')
      const items = [PARENT_PARTNER, CHILD_PARTNER].filter((type) => !organizationId || type.organizationId === organizationId)
      return { items }
    })
  })

  async function openCreateDialog() {
    const addButton = screen.getByRole('button', { name: 'Add relationship type' })
    await waitFor(() => expect(addButton).not.toBeDisabled())
    fireEvent.click(addButton)
    await screen.findByLabelText('Name')
  }

  it('tells identically named types of a parent and a child organization apart', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-partner-parent')
    await waitFor(() => expect(latestTableProps().columns.map((column) => column.header)).toContain('Organization'))
    const organizationColumn = latestTableProps().columns.find((column) => column.id === 'organization')
    expect(render(<>{organizationColumn?.cell({ row: { original: PARENT_PARTNER } })}</>).container.textContent).toBe('Acme')
    expect(render(<>{organizationColumn?.cell({ row: { original: CHILD_PARTNER } })}</>).container.textContent).toBe('Acme / Retail')
  })

  it('lists and creates in the organization the link came from', async () => {
    mockSearch = 'linkTypesOrganizationId=org-child'
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-partner-child')
    expect(screen.queryByTestId('company-link-type-row-partner-parent')).toBeNull()
    expect(mockLoadTypes.mock.calls.every((call) => String(call[0]).includes('organizationId=org-child'))).toBe(true)
    await openCreateDialog()
    expect((screen.getByTestId('company-link-type-organization') as HTMLSelectElement).value).toBe('org-child')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Supplier' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    expect(JSON.parse((mockApiCall.mock.calls[0][1] as { body: string }).body)).toMatchObject({ organizationId: 'org-child', name: 'Supplier' })
  })

  it('requires an explicit organization when the list spans several', async () => {
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-partner-parent')
    await openCreateDialog()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Supplier' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(screen.getByTestId('company-link-type-organization'), { target: { value: 'org-parent' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(mockApiCall).toHaveBeenCalled())
    expect(JSON.parse((mockApiCall.mock.calls[0][1] as { body: string }).body)).toMatchObject({ organizationId: 'org-parent' })
  })

  it('does not save when Cmd/Ctrl+Enter chooses an option outside the dialog element', async () => {
    mockSearch = 'linkTypesOrganizationId=org-child'
    render(<CompanyLinkTypeSettings />)
    await screen.findByTestId('company-link-type-row-partner-child')
    await openCreateDialog()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Supplier' } })
    mockRenderPortaledOption = true
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Supplier ' } })
    fireEvent.keyDown(screen.getByTestId('portaled-option'), { key: 'Enter', metaKey: true })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(mockApiCall).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Enter', metaKey: true })
    await waitFor(() => expect(mockApiCall).toHaveBeenCalledTimes(1))
  })

  it('drops an organization outside the current scope from the filter', async () => {
    mockSearch = 'linkTypesOrganizationId=org-elsewhere'
    render(<CompanyLinkTypeSettings />)
    expect(await screen.findByTestId('company-link-type-row-partner-parent')).toBeTruthy()
    expect((screen.getByTestId('company-link-type-organization-filter') as HTMLSelectElement).value).toBe('all')
  })

  it('shows a retryable error instead of an ambiguous list when the organizations fail to load', async () => {
    mockLoadOrganizations.mockRejectedValueOnce(new Error('down'))
    render(<CompanyLinkTypeSettings />)
    expect(await screen.findByText('Failed to load relationship types.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByTestId('company-link-type-row-partner-parent')).toBeTruthy()
    expect(mockLoadOrganizations).toHaveBeenCalledTimes(2)
  })
})

describe('resolveScopeOrganizations', () => {
  const tree = [
    {
      id: 'root',
      name: 'Root',
      selectable: false,
      children: [
        { id: 'north', name: 'North', selectable: true, children: [{ id: 'north-shop', name: 'Shop', selectable: true, children: [] }] },
        { id: 'south', name: 'South', selectable: true, children: [{ id: 'south-shop', name: 'Shop', selectable: true, children: [] }] },
      ],
    },
  ]

  it('offers the selected organization with its descendants', () => {
    expect(resolveScopeOrganizations({ items: tree, selectedId: 'north' }).options).toEqual([
      { id: 'north', label: 'Root / North' },
      { id: 'north-shop', label: 'Root / North / Shop' },
    ])
  })

  it('offers every selectable organization when none is selected', () => {
    const { options, labels } = resolveScopeOrganizations({ items: tree, selectedId: null })
    expect(options.map((option) => option.id)).toEqual(['north', 'north-shop', 'south', 'south-shop'])
    expect(labels.get('root')).toBe('Root')
  })
})

describe('hydration', () => {
  it('renders the same markup on the server and on the first client pass', async () => {
    mockSearch = 'linkTypesOrganizationId=org-1'
    const element = <CompanyLinkTypeSettings />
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
