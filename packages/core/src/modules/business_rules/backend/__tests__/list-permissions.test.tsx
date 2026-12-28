/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { apiCallOrThrow, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import en from '../../i18n/en.json'
import RulesListPage from '../rules/page'
import RuleSetsListPage from '../sets/page'

let mockChrome: { state: 'pending' | 'failed' | 'ready'; features: string[] }
const mockPush = jest.fn()
const mockConfirm = jest.fn<Promise<boolean>, []>()

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props} />,
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/BackendChromeProvider'),
  useBackendChromePolicy: () => mockChrome,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: async () => ({ ok: true, result: { granted: [] } }),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))
jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

const row = {
  id: 'item-1', ruleId: 'RULE-1', setId: 'SET-1', ruleName: 'Test rule', setName: 'Test set',
  ruleType: 'GUARD', entityType: 'order', priority: 1, enabled: true, updatedAt: '2026-10-12T12:00:00.000Z',
}

describe.each([
  {
    kind: 'rules', Page: RulesListPage, id: row.ruleId, createLabel: 'Create Rule',
    manage: 'business_rules.manage', other: 'business_rules.manage_sets',
  },
  {
    kind: 'sets', Page: RuleSetsListPage, id: row.setId, createLabel: 'Create Rule Set',
    manage: 'business_rules.manage_sets', other: 'business_rules.manage',
  },
])('$kind list permissions', ({ kind, Page, id, createLabel, manage, other }) => {
  function show(items = [row]) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    jest.mocked(readApiResultOrThrow).mockResolvedValue({ items, total: items.length, totalPages: 1 })
    return render(<Page />, {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <I18nProvider locale="en" dict={en}>{children}</I18nProvider>
        </QueryClientProvider>
      ),
    })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockChrome = { state: 'ready', features: ['business_rules.view'] }
    mockConfirm.mockResolvedValue(true)
  })

  it.each([
    { as: 'a reader', state: 'ready', grants: [] },
    { as: 'a manager of the other list', state: 'ready', grants: [other] },
    { as: 'a manager while permissions load', state: 'pending', grants: [manage] },
    { as: 'a manager after a permission lookup fails', state: 'failed', grants: [manage] },
  ] as const)('keeps records readable without write controls for $as', async ({ state, grants }) => {
    mockChrome.state = state
    mockChrome.features.push(...grants)
    show()
    const identifier = await screen.findByText(id)
    const record = within(identifier.closest('tr')!)
    expect(identifier.closest('a')).toBeNull()
    expect(record.getByText('Yes')).toBeVisible()
    expect(record.queryByRole('button')).toBeNull()
    expect(record.queryByRole('link')).toBeNull()
    expect(screen.queryByRole('link', { name: createLabel })).toBeNull()
    fireEvent.click(identifier)
    fireEvent.click(record.getByText('Yes'))
    expect(mockPush).not.toHaveBeenCalled()
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(apiCallOrThrow).not.toHaveBeenCalled()
  })

  it('updates both create links only when the empty list becomes manageable', async () => {
    const view = show([])
    await screen.findByText(/No .* yet/)
    expect(screen.queryByRole('link', { name: createLabel })).toBeNull()
    mockChrome.features.push(manage)
    mockChrome.state = 'pending'
    view.rerender(<Page />)
    expect(screen.queryByRole('link', { name: createLabel })).toBeNull()
    mockChrome.state = 'ready'
    view.rerender(<Page />)
    const links = screen.getAllByRole('link', { name: createLabel })
    expect(links).toHaveLength(2)
    for (const link of links) expect(link).toHaveAttribute('href', '/backend/' + kind + '/create')
  })

  it.each([
    { grant: manage, enabled: true },
    { grant: 'business_rules.*', enabled: false },
  ])('retains the toolbar, edit menu and enabled toggle with $grant', async ({ grant, enabled }) => {
    mockChrome.features.push(grant)
    show([{ ...row, enabled }])
    const identifier = await screen.findByText(id)
    const record = within(identifier.closest('tr')!)
    expect(screen.getByRole('link', { name: createLabel })).toHaveAttribute('href', '/backend/' + kind + '/create')
    const editHref = '/backend/' + kind + '/' + row.id
    if (kind === 'sets') expect(identifier.closest('a')).toHaveAttribute('href', editHref)
    fireEvent.click(record.getByRole('button', { name: 'Open actions' }))
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveAttribute('href', editHref)
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: enabled ? 'Disable' : 'Enable' })).toBeVisible()
    if (kind === 'rules') expect(screen.getByRole('menuitem', { name: 'Duplicate' })).toBeVisible()
    fireEvent.click(record.getByRole('button', { name: enabled ? 'Yes' : 'No' }))
    await waitFor(() => expect(apiCallOrThrow).toHaveBeenCalledWith(
      '/api/business_rules/' + kind,
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ id: row.id, enabled: !enabled }) }),
      expect.anything(),
    ))
  })

  it('offers enable and submits a confirmed delete for a disabled record', async () => {
    mockChrome.features.push(manage)
    show([{ ...row, enabled: false }])
    await screen.findByText(id)
    fireEvent.click(screen.getByRole('button', { name: 'Open actions' }))
    expect(screen.getByRole('menuitem', { name: 'Enable' })).toBeVisible()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(apiCallOrThrow).toHaveBeenCalledWith(
      '/api/business_rules/' + kind + '?id=' + row.id,
      expect.objectContaining({ method: 'DELETE' }),
      expect.anything(),
    ))
  })

  it('prevents a pending delete from submitting when a wildcard grant is revoked', async () => {
    mockChrome.features.push('business_rules.*')
    let confirmDelete!: (result: boolean) => void
    mockConfirm.mockReturnValueOnce(new Promise((resolve) => { confirmDelete = resolve }))
    const view = show()
    await screen.findByText(id)
    fireEvent.click(screen.getByRole('button', { name: 'Open actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    mockChrome.features = ['business_rules.view']
    view.rerender(<Page />)
    await act(async () => { confirmDelete(true) })
    expect(screen.queryByRole('button', { name: 'Open actions' })).toBeNull()
    expect(apiCallOrThrow).not.toHaveBeenCalled()
  })
})
