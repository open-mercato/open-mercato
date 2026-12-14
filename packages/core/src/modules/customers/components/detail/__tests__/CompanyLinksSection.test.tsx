/** @jest-environment jsdom */

import * as React from 'react'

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

jest.mock('@open-mercato/ui/backend/utils/serverErrors', () => ({
  raiseCrudError: jest.fn(async () => {
    throw new Error('request failed')
  }),
  createCrudFormError: (message: string) => new Error(message),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: () => false,
}))

const mockConfirm = jest.fn()
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: (...args: unknown[]) => mockConfirm(...args), ConfirmDialogElement: null }),
}))

const mockAppEventHandlers: Array<(event: { id: string; payload: Record<string, unknown> }) => void> = []
jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  useAppEvent: (_pattern: string, handler: (event: { id: string; payload: Record<string, unknown> }) => void) => {
    mockAppEventHandlers.push(handler)
  },
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  LoadingMessage: ({ label }: { label: string }) => <div>{label}</div>,
  ErrorMessage: ({ label, action }: { label: string; action?: React.ReactNode }) => <div>{label}{action}</div>,
  TabEmptyState: ({ title, description, actionLabel, onAction }: {
    title: string
    description?: string
    actionLabel?: string
    onAction?: () => void
  }) => (
    <div data-testid="empty-state">
      <p>{title}</p>
      <p>{description}</p>
      {actionLabel ? <button type="button" onClick={onAction}>{actionLabel}</button> : null}
    </div>
  ),
}))

type MockColumn = { id?: string; accessorKey?: string; cell: (info: { row: { original: unknown } }) => React.ReactNode }

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ data, columns, rowActions }: {
    data: Array<{ id: string }>
    columns: MockColumn[]
    rowActions?: (row: unknown) => React.ReactNode
  }) => (
    <table>
      <tbody>
        {data.map((row) => (
          <tr key={row.id} data-testid={`row-${row.id}`}>
            {columns.map((column) => (
              <td key={column.id ?? column.accessorKey}>{column.cell({ row: { original: row } })}</td>
            ))}
            <td>{rowActions ? rowActions(row) : null}</td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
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

type CapturedLinkDialogProps = {
  adapter: unknown
  onConfirm: (input: {
    addedIds: string[]
    removedIds: string[]
    nextSelectedIds: string[]
    optionsById: Record<string, { id: string; label: string }>
    linkSettings?: { linkTypeId: string | null; relatedRole: 'parent' | 'child' }
  }) => Promise<void>
}
const mockLinkDialogProps: CapturedLinkDialogProps[] = []
jest.mock('../../linking/LinkEntityDialog', () => ({
  LinkEntityDialog: (props: CapturedLinkDialogProps) => {
    mockLinkDialogProps.push(props)
    return null
  },
}))

jest.mock('../../linking/adapters/companyAdapter', () => ({
  createCompanyLinkAdapter: () => ({}),
}))

jest.mock('../CompanyLinksHierarchySummary', () => ({
  CompanyLinksHierarchySummary: () => <div data-testid="hierarchy-summary" />,
}))

jest.mock('../CompanyLinkDialog', () => ({
  ...jest.requireActual('../CompanyLinkDialog'),
  CompanyLinkDialog: () => null,
}))

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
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

function mockApi(options: { types: unknown[]; links: unknown[]; total?: number }) {
  mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
    if (url.startsWith('/api/customers/company-link-types')) return { items: options.types }
    return { items: options.links, total: options.total ?? options.links.length, page: 1, pageSize: 20, totalPages: 1 }
  })
}

function renderSection(props: Partial<React.ComponentProps<typeof CompanyLinksSection>> = {}) {
  return render(
    <CompanyLinksSection companyId={COMPANY_ID} companyName="Self Co" canManage onOpenHierarchy={() => {}} {...props} />,
  )
}

function latestLinkDialogProps(): CapturedLinkDialogProps {
  const props = mockLinkDialogProps[mockLinkDialogProps.length - 1]
  if (!props) throw new Error('LinkEntityDialog was not rendered')
  return props
}

function emitAppEvent(payload: Record<string, unknown>) {
  const handler = mockAppEventHandlers[mockAppEventHandlers.length - 1]
  if (!handler) throw new Error('no app event handler registered')
  handler({ id: 'customers.company_link.created', payload })
}

function linksRequestCount(): number {
  return mockReadApiResultOrThrow.mock.calls.filter((call) => String(call[0]).includes('/links?')).length
}

const PARTNER_TYPE = { ...FRANCHISE_TYPE, id: 'type-partner', name: 'Partner', dependencyType: 'equal', parentLabel: null, childLabel: null }
const OPTIONS_BY_ID = {
  'company-a': { id: 'company-a', label: 'Alpha Co' },
  'company-b': { id: 'company-b', label: 'Beta Co' },
}

beforeEach(() => {
  jest.clearAllMocks()
  mockAppEventHandlers.length = 0
  mockLinkDialogProps.length = 0
  mockWithScopedApiRequestHeaders.mockImplementation(async (_headers: unknown, run: () => Promise<unknown>) => run())
  mockApiCall.mockResolvedValue({ ok: true, response: new Response('{}') })
  mockConfirm.mockResolvedValue(true)
})

describe('CompanyLinksSection', () => {
  it('renders each relationship with its label and a link to the related company', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    const onTotalChange = jest.fn()
    renderSection({ onTotalChange })
    const link = await screen.findByRole('link', { name: 'Related Retail' })
    expect(link.getAttribute('href')).toBe('/backend/customers/companies-v2/company-related?tab=relationships')
    const row = screen.getByTestId('row-link-1')
    expect(row.textContent).toContain('Franchisee')
    expect(row.textContent).toContain('Franchise')
    expect(screen.getByTestId('hierarchy-summary')).toBeTruthy()
    expect(onTotalChange).toHaveBeenCalledWith(1)
    const linksUrl = mockReadApiResultOrThrow.mock.calls.map((call) => call[0] as string).find((url) => url.includes('/links?'))
    expect(linksUrl).toBe(`/api/customers/companies/${COMPANY_ID}/links?page=1&pageSize=20`)
  })

  it('shows the empty state with an add action when types exist', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [] })
    renderSection()
    expect(await screen.findByText('Record partners, franchise networks and other links between companies.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add relationship' })).toBeTruthy()
  })

  it('points to the settings and offers no add action when no types exist', async () => {
    mockApi({ types: [], links: [] })
    renderSection()
    expect(await screen.findByText('Add a relationship type in the customer settings first.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add relationship' })).toBeNull()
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

  it('publishes an enabled add action once types load for a manager', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    const onActionChange = jest.fn()
    renderSection({ onActionChange })
    await waitFor(() =>
      expect(onActionChange).toHaveBeenLastCalledWith(expect.objectContaining({ label: 'Add relationship', disabled: false })),
    )
  })

  it('removes a relationship with a DELETE carrying the optimistic-lock header', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    const runGuardedMutation = jest.fn()
    runGuardedMutation.mockImplementation(async (operation: () => Promise<unknown>) => operation())
    renderSection({ runGuardedMutation })
    await screen.findByRole('link', { name: 'Related Retail' })
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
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
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(mockConfirm).toHaveBeenCalled())
    expect(mockApiCall).not.toHaveBeenCalled()
  })
})

describe('CompanyLinksSection add flow', () => {
  it('posts every selected company and reports successes and failures separately', async () => {
    mockApi({ types: [PARTNER_TYPE], links: [CHILD_ROW] })
    mockApiCall
      .mockResolvedValueOnce({ ok: false, response: new Response('{}', { status: 409 }) })
      .mockResolvedValueOnce({ ok: true, response: new Response('{}') })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    const requestsBefore = linksRequestCount()
    await latestLinkDialogProps().onConfirm({
      addedIds: ['company-a', 'company-b'],
      removedIds: [],
      nextSelectedIds: ['company-a', 'company-b'],
      optionsById: OPTIONS_BY_ID,
      linkSettings: { linkTypeId: 'type-partner', relatedRole: 'parent' },
    })
    expect(mockApiCall).toHaveBeenCalledTimes(2)
    expect(mockFlash).toHaveBeenCalledWith('Alpha Co: request failed', 'error')
    expect(mockFlash).toHaveBeenCalledWith('Relationship added', 'success')
    await waitFor(() => expect(linksRequestCount()).toBeGreaterThan(requestsBefore))
  })

  it('creates the relationship in the viewed company organization and offers only its types', async () => {
    const ownPartner = { ...PARTNER_TYPE, organizationId: 'org-company' }
    const foreignPartner = { ...PARTNER_TYPE, id: 'type-partner-foreign', organizationId: 'org-other' }
    mockApi({ types: [foreignPartner, ownPartner], links: [CHILD_ROW] })
    renderSection({ companyOrganizationId: 'org-company' })
    await screen.findByRole('link', { name: 'Related Retail' })
    expect(mockReadApiResultOrThrow.mock.calls.map((call) => String(call[0]))).toContain(
      '/api/customers/company-link-types?page=1&pageSize=100&organizationId=org-company',
    )
    await waitFor(() =>
      expect(latestLinkDialogProps().adapter).toEqual(expect.objectContaining({ initialLinkSettings: expect.objectContaining({ linkTypeId: 'type-partner' }) })),
    )
    await latestLinkDialogProps().onConfirm({
      addedIds: ['company-a'],
      removedIds: [],
      nextSelectedIds: ['company-a'],
      optionsById: OPTIONS_BY_ID,
      linkSettings: { linkTypeId: 'type-partner', relatedRole: 'parent' },
    })
    expect(mockApiCall).toHaveBeenCalledWith('/api/customers/company-links', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ organizationId: 'org-company', linkTypeId: 'type-partner', sourceCompanyId: COMPANY_ID, targetCompanyId: 'company-a' }),
    }))
    await expect(
      latestLinkDialogProps().onConfirm({
        addedIds: ['company-b'],
        removedIds: [],
        nextSelectedIds: ['company-b'],
        optionsById: OPTIONS_BY_ID,
        linkSettings: { linkTypeId: 'type-partner-foreign', relatedRole: 'parent' },
      }),
    ).rejects.toThrow()
    expect(mockApiCall).toHaveBeenCalledTimes(1)
  })

  it('reports the success count when several companies are added', async () => {
    mockApi({ types: [PARTNER_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    await latestLinkDialogProps().onConfirm({
      addedIds: ['company-a', 'company-b'],
      removedIds: [],
      nextSelectedIds: ['company-a', 'company-b'],
      optionsById: OPTIONS_BY_ID,
      linkSettings: { linkTypeId: 'type-partner', relatedRole: 'parent' },
    })
    expect(mockFlash).toHaveBeenCalledWith('2 relationships added', 'success')
  })

  it('keeps the dialog open by rejecting when every company fails', async () => {
    mockApi({ types: [PARTNER_TYPE], links: [CHILD_ROW] })
    mockApiCall.mockResolvedValue({ ok: false, response: new Response('{}', { status: 409 }) })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    await expect(
      latestLinkDialogProps().onConfirm({
        addedIds: ['company-a', 'company-b'],
        removedIds: [],
        nextSelectedIds: ['company-a', 'company-b'],
        optionsById: OPTIONS_BY_ID,
        linkSettings: { linkTypeId: 'type-partner', relatedRole: 'parent' },
      }),
    ).rejects.toThrow('request failed')
    expect(mockFlash).toHaveBeenCalledWith('Alpha Co: request failed', 'error')
    expect(mockFlash).toHaveBeenCalledWith('Beta Co: request failed', 'error')
    expect(mockFlash).not.toHaveBeenCalledWith(expect.anything(), 'success')
  })

  it('rejects more than one parent before sending any request', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    await expect(
      latestLinkDialogProps().onConfirm({
        addedIds: ['company-a', 'company-b'],
        removedIds: [],
        nextSelectedIds: ['company-a', 'company-b'],
        optionsById: OPTIONS_BY_ID,
        linkSettings: { linkTypeId: 'type-franchise', relatedRole: 'parent' },
      }),
    ).rejects.toThrow()
    expect(mockApiCall).not.toHaveBeenCalled()
    expect(mockFlash).toHaveBeenCalledWith('A company can have only one parent of this type. Select one company.', 'error')
  })
})

describe('CompanyLinksSection live updates', () => {
  it('reloads only for relationship events that involve the viewed company', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    const requestsBefore = linksRequestCount()
    emitAppEvent({ sourceCompanyEntityId: 'company-x', targetCompanyEntityId: 'company-y' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(linksRequestCount()).toBe(requestsBefore)
    emitAppEvent({ sourceCompanyEntityId: 'company-x', targetCompanyEntityId: COMPANY_ID })
    await waitFor(() => expect(linksRequestCount()).toBe(requestsBefore + 1))
  })

  it('keeps the add dialog adapter stable when a reload returns the same types', async () => {
    mockApi({ types: [FRANCHISE_TYPE], links: [CHILD_ROW] })
    renderSection()
    await screen.findByRole('link', { name: 'Related Retail' })
    await waitFor(() => expect(latestLinkDialogProps().adapter).toEqual(expect.objectContaining({ initialLinkSettings: expect.objectContaining({ linkTypeId: 'type-franchise' }) })))
    const adapterBefore = latestLinkDialogProps().adapter
    const typeRequestsBefore = mockReadApiResultOrThrow.mock.calls.filter((call) => String(call[0]).startsWith('/api/customers/company-link-types')).length
    emitAppEvent({ sourceCompanyEntityId: COMPANY_ID, targetCompanyEntityId: 'company-y' })
    await waitFor(() =>
      expect(mockReadApiResultOrThrow.mock.calls.filter((call) => String(call[0]).startsWith('/api/customers/company-link-types')).length).toBeGreaterThan(typeRequestsBefore),
    )
    await waitFor(() => expect(screen.getByRole('link', { name: 'Related Retail' })).toBeTruthy())
    expect(latestLinkDialogProps().adapter).toBe(adapterBefore)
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
