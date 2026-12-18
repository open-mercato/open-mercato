/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { registerCoreInjectionTables, registerCoreInjectionWidgets } from '@open-mercato/shared/modules/widgets/injection-loader'
import { apiCall, readScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { ContactPointDialog } from '../ContactPointDialog'
import { reconcileContactPoints, updateContactPoint, type ContactPointItem, type ContactPointValues } from '../contactPointsApi'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/utils/apiCall'),
  apiCall: jest.fn(),
}))

const row: ContactPointItem = {
  id: 'point-1', entityId: 'company-1', kind: 'email', type: 'retired-type', typeEntry: null,
  value: 'primary@example.test', normalizedValue: 'primary@example.test', normalizationState: 'valid',
  isPrimary: true, deliveryStatus: 'unknown', deliveryStatusAt: null, deletedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z',
}
const t = (key: string, fallback?: string) => fallback ?? key

function renderDialog(overrides: Partial<React.ComponentProps<typeof ContactPointDialog>> = {}) {
  const props = { entityId: row.entityId, row: null, onSubmit: jest.fn(), onClose: jest.fn(), t, ...overrides }
  const view = renderWithProviders(<ContactPointDialog {...props} />)
  return { ...view, ...props }
}

describe('contact point dialog', () => {
  beforeAll(() => {
    registerCoreInjectionWidgets([])
    registerCoreInjectionTables([], [])
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = jest.fn()
  })

  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(apiCall).mockResolvedValue({
      ok: true, status: 200, response: new Response(), cacheStatus: null,
      result: { page: 1, pageSize: 50, total: 0, items: [] },
    })
  })

  it.each(['ctrlKey', 'metaKey'])('submits the current create values once with %s + Enter', async (modifier) => {
    const { onSubmit } = renderDialog()
    const value = screen.getByRole('textbox', { name: /Value/ })
    expect(screen.getByRole('combobox', { name: /Kind/ })).toHaveTextContent('Email')
    fireEvent.change(value, { target: { value: 'new@example.test' } })
    fireEvent.keyDown(value, { key: 'Enter', [modifier]: true })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledWith({ kind: 'email', type: null, value: 'new@example.test', isPrimary: false })
    expect(jest.mocked(apiCall).mock.calls.filter(([url]) => String(url).includes('/contact-points'))).toHaveLength(0)
  })

  it('cancels the dialog with Escape', async () => {
    const { onClose, onSubmit } = renderDialog()
    fireEvent.keyDown(screen.getByRole('textbox', { name: /Value/ }), { key: 'Escape' })
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('lets the user choose phone on create', async () => {
    const { onSubmit } = renderDialog()
    fireEvent.keyDown(screen.getByRole('combobox', { name: /Kind/ }), { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('option', { name: 'Phone' }))
    const value = screen.getByRole('textbox', { name: /Value/ })
    fireEvent.change(value, { target: { value: '+48123456789' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({
      kind: 'phone', type: null, value: '+48123456789', isPrimary: false,
    }))
  })

  it('keeps the removed type visible and submits the edit under the child version', async () => {
    let submittedHeaders: Readonly<Record<string, string>> = {}
    const onSubmit = jest.fn(async () => { submittedHeaders = { ...readScopedApiRequestHeaders() } })
    renderDialog({ row, onSubmit })
    expect(screen.queryByRole('combobox', { name: /Kind/ })).toBeNull()
    expect(screen.getByRole('combobox', { name: 'Type' })).toHaveValue('retired-type')
    const primary = screen.getByRole('switch', { name: 'Primary' })
    fireEvent.click(primary)
    expect(primary).toHaveAccessibleDescription(/without a default destination/)
    fireEvent.keyDown(primary, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({
      kind: row.kind, type: row.type, value: row.value, isPrimary: false,
    }))
    expect(submittedHeaders).toMatchObject(buildOptimisticLockHeader(row.updatedAt))
  })

  it('keeps the edited row lock on its PUT and off a parent reconciliation run inside the same form submit', async () => {
    const sent: Array<{ method: string; path: string; lock: string | null }> = []
    jest.mocked(apiCall).mockImplementation(async (input, init, options) => {
      const headers = new Headers(init?.headers)
      if (options?.inheritScopedHeaders !== false) {
        for (const [name, header] of Object.entries(readScopedApiRequestHeaders())) headers.set(name, header)
      }
      if (init?.method) sent.push({ method: init.method, path: String(input), lock: headers.get(OPTIMISTIC_LOCK_HEADER_NAME) })
      return { ok: true, status: 200, response: new Response(), cacheStatus: null, result: { page: 1, pageSize: 50, total: 0, items: [] } }
    })
    const onSubmit = jest.fn(async (values: ContactPointValues) => {
      await reconcileContactPoints(row.entityId, [row.kind])
      await updateContactPoint(row, '2026-03-01T00:00:00.000Z', values)
    })
    renderDialog({ row, onSubmit })
    fireEvent.change(screen.getByRole('textbox', { name: /Value/ }), { target: { value: 'changed@example.test' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(sent).toHaveLength(2))
    expect(sent).toEqual([
      { method: 'POST', path: '/api/customers/contact-points/reconcile', lock: null },
      { method: 'PUT', path: '/api/customers/contact-points', lock: row.updatedAt },
    ])
  })

  it('shows the 422 errors at their fields and preserves the draft across a parent rerender', async () => {
    const onSubmit = jest.fn().mockRejectedValue(createCrudFormError('Invalid fields', {
      value: 'Invalid address', type: 'Unavailable type',
    }, { status: 422 }))
    const { rerender, onClose } = renderDialog({ row, onSubmit })
    const value = screen.getByRole('textbox', { name: /Value/ })
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Type' })).toHaveFocus())
    act(() => value.focus())
    fireEvent.change(value, { target: { value: 'my draft' } })
    const save = screen.getByRole('button', { name: 'Save' })
    act(() => save.focus())
    fireEvent.click(save)
    await waitFor(() => expect(value).toHaveAccessibleDescription('Invalid address'))
    expect(screen.getByRole('combobox', { name: 'Type' })).toHaveAccessibleDescription('Unavailable type')
    rerender(<ContactPointDialog entityId={row.entityId} row={row} onSubmit={onSubmit} onClose={onClose} t={t} />)
    expect(value).toHaveValue('my draft')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('submits null when a user clears a stored type', async () => {
    const { onSubmit } = renderDialog({ row })
    fireEvent.click(screen.getByRole('button', { name: 'Clear value' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ type: null })))
  })

  it('flashes a rejected mutation guard message and leaves the draft open', async () => {
    const message = 'Another user is editing this contact point.'
    const onSubmit = jest.fn().mockRejectedValue(createCrudFormError(message, undefined, { status: 423 }))
    const { onClose } = renderDialog({ row, onSubmit })
    const onFlash = jest.fn()
    window.addEventListener('flash', onFlash)
    try {
      const value = screen.getByRole('textbox', { name: /Value/ })
      fireEvent.change(value, { target: { value: 'draft@example.test' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(onFlash).toHaveBeenCalledWith(expect.objectContaining({ detail: { message, type: 'error' } })))
      expect(screen.getByRole('dialog')).toBeVisible()
      expect(value).toHaveValue('draft@example.test')
      expect(onClose).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('flash', onFlash)
    }
  })

  it('searches by q, loads the next matching page, and submits the selected token', async () => {
    const requests: URL[] = []
    jest.mocked(apiCall).mockImplementation(async (input) => {
      const request = new URL(String(input), 'http://localhost')
      requests.push(request)
      const page = Number(request.searchParams.get('page'))
      const match = request.searchParams.get('q') === 'field'
      const items = match ? [{ value: page === 1 ? 'dispatch' : 'support', label: page === 1 ? 'Field dispatch' : 'Field support',
        icon: null, color: null, isDefault: false }] : []
      return { ok: true, status: 200, response: new Response(), cacheStatus: null,
        result: { page, pageSize: 1, total: match ? 2 : 0, items } }
    })
    const { onSubmit } = renderDialog({ row })
    const typeInput = screen.getByRole('combobox', { name: 'Type' })
    fireEvent.focus(typeInput)
    fireEvent.change(screen.getByRole('combobox', { name: 'Type' }), { target: { value: 'field' } })
    expect(await screen.findByRole('option', { name: 'Field dispatch' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Field support' }))
    expect(requests.filter((request) => request.pathname === '/api/customers/contact-points/type-options'
      && request.searchParams.get('entityId') === row.entityId
      && request.searchParams.get('q') === 'field').map((request) => request.searchParams.get('page'))).toEqual(['1', '2'])
    expect(typeInput).toHaveValue('Field support')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ type: 'support' })))
  })
})
