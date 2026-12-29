/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { LastOperationBanner } from '../LastOperationBanner'
import { apiCall } from '../../utils/apiCall'
import { flash } from '../../FlashMessages'
import { useBackendChrome } from '../../BackendChromeProvider'
import { getOperationStorageKey, markUndoSuccess, markUndoRefused, dismissOperation, useLastOperation } from '../store'

jest.setTimeout(20000)

jest.mock('../../utils/apiCall', () => ({
  apiCall: jest.fn(),
}))

jest.mock('../../BackendChromeProvider', () => ({
  useBackendChrome: jest.fn(),
}))

jest.mock('../../FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('../store', () => ({
  useLastOperation: jest.fn(),
  getOperationStorageKey: jest.fn(),
  markUndoSuccess: jest.fn(),
  markUndoRefused: jest.fn(),
  dismissOperation: jest.fn(),
  operationStackConstants: {
    LAST_OPERATION_TTL_MS: 60_000,
    LAST_OPERATION_AUTO_DISMISS_MS: 10_000,
  },
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    refresh: jest.fn(),
  }),
}))

const mockOperation = {
  actionLabel: 'audit_logs.actions.create',
  commandId: 'users.create',
  undoToken: 'token-123',
}

const createMockResponse = (status: number): Response => ({ status } as Response)

const dict = {
  'audit_logs.banner.last_operation': 'Last operation',
  'audit_logs.banner.undo': 'Undo',
  'audit_logs.actions.undoing': 'Undoing…',
  'audit_logs.banner.undo_success': 'Undo completed',
  'audit_logs.banner.undo_error': 'Undo failed',
  'audit_logs.actions.create': 'Created user',
}

describe('LastOperationBanner', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(getOperationStorageKey).mockReturnValue('operator-workspace')
    jest.mocked(useBackendChrome).mockReturnValue({
      payload: { groups: [], settingsSections: [], settingsPathPrefixes: [], profileSections: [], profilePathPrefixes: [], grantedFeatures: ['audit_logs.undo_self'], roles: [] },
      isReady: true,
      isLoading: false,
      refresh: jest.fn(),
    })
    ;(useLastOperation as jest.Mock).mockReturnValue(mockOperation)
  })

  it.each([
    { grantedFeatures: [] },
    { grantedFeatures: ['auth.users.create'] },
    { grantedFeatures: ['audit_logs.view'] },
    { grantedFeatures: ['audit_logs.undo_other'] },
  ])('hides undo without the required feature: $grantedFeatures', ({ grantedFeatures }) => {
    const chrome = jest.mocked(useBackendChrome)()
    jest.mocked(useBackendChrome).mockReturnValue({ ...chrome, payload: { ...chrome.payload!, grantedFeatures } })
    const { container } = renderWithProviders(<LastOperationBanner />, { dict })
    expect(container).toBeEmptyDOMElement()
    expect(apiCall).not.toHaveBeenCalled()
  })

  it.each(['audit_logs.undo_self', 'audit_logs.*', '*'])('offers undo with %s', (feature) => {
    const chrome = jest.mocked(useBackendChrome)()
    jest.mocked(useBackendChrome).mockReturnValue({ ...chrome, payload: { ...chrome.payload!, grantedFeatures: [feature] } })
    renderWithProviders(<LastOperationBanner />, { dict })
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument()
  })

  it('announces the available undo action as a polite status (#8874)', () => {
    renderWithProviders(<LastOperationBanner />, { dict })

    const status = screen.getByRole('status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveAttribute('aria-atomic', 'true')
    expect(status).toHaveTextContent('Last operation')
    expect(status).toHaveTextContent('Created user')
    expect(status).toHaveTextContent('Undo')
  })

  it('waits for permissions to be ready', () => {
    const chrome = jest.mocked(useBackendChrome)()
    jest.mocked(useBackendChrome).mockReturnValue({ ...chrome, isReady: false })
    const { container, rerender } = renderWithProviders(<LastOperationBanner />, { dict })
    expect(container).toBeEmptyDOMElement()
    jest.mocked(useBackendChrome).mockReturnValue(chrome)
    rerender(<LastOperationBanner />)
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument()
  })

  it('removes undo when permissions are revoked', () => {
    const chrome = jest.mocked(useBackendChrome)()
    const { container, rerender } = renderWithProviders(<LastOperationBanner />, { dict })
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument()
    jest.mocked(useBackendChrome).mockReturnValue({ ...chrome, payload: { ...chrome.payload!, grantedFeatures: [] } })
    rerender(<LastOperationBanner />)
    expect(container).toBeEmptyDOMElement()
    expect(apiCall).not.toHaveBeenCalled()
  })

  it('fails closed when the chrome payload is missing', () => {
    const chrome = jest.mocked(useBackendChrome)()
    jest.mocked(useBackendChrome).mockReturnValue({ ...chrome, payload: null })
    const { container } = renderWithProviders(<LastOperationBanner />, { dict })
    expect(container).toBeEmptyDOMElement()
    expect(apiCall).not.toHaveBeenCalled()
  })

  it('renders nothing when there is no operation', () => {
    ;(useLastOperation as jest.Mock).mockReturnValue(null)
    const { container } = renderWithProviders(<LastOperationBanner />, { dict })
    expect(container).toBeEmptyDOMElement()
  })

  it('shows translated label and handles successful undo', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: {},
      response: createMockResponse(200),
    })

    renderWithProviders(<LastOperationBanner />, { dict })

    expect(screen.getByText('Last operation')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /undo/i }))

    await waitFor(() => {
      expect(apiCall).toHaveBeenCalledWith('/api/audit_logs/audit-logs/actions/undo', expect.objectContaining({
        method: 'POST',
      }))
    })
    expect(markUndoSuccess).toHaveBeenCalledWith(['token-123'])
    expect(flash).toHaveBeenCalledWith('Undo completed', 'success')
  })

  it('re-localizes a stored literal operation label when the viewer changes language', () => {
    jest.mocked(useLastOperation).mockReturnValue({
      ...mockOperation,
      commandId: 'customers.companies.update',
      actionLabel: 'Update company',
    } as ReturnType<typeof useLastOperation>)
    const englishDict = { ...dict, 'customers.audit.companies.update': 'Update company' }
    const polishDict = {
      ...dict,
      'audit_logs.banner.last_operation': 'Ostatnia operacja',
      'customers.audit.companies.update': 'Zaktualizuj firmę',
    }
    const { rerender } = renderWithProviders(
      <I18nProvider locale="en" dict={englishDict}><LastOperationBanner /></I18nProvider>,
    )
    expect(screen.getByRole('status')).toHaveTextContent('Update company')

    rerender(<I18nProvider locale="pl" dict={polishDict}><LastOperationBanner /></I18nProvider>)

    expect(screen.getByRole('status')).toHaveTextContent('Ostatnia operacja')
    expect(screen.getByRole('status')).toHaveTextContent('Zaktualizuj firmę')
    expect(screen.getByRole('status')).not.toHaveTextContent('Update company')
    expect(dismissOperation).not.toHaveBeenCalled()
  })

  it.each([
    { commandId: 'catalog.option-schemas.create', actionLabel: 'Create option schema', key: 'catalog.audit.optionSchemas.create', translated: 'Utwórz schemat opcji' },
    { commandId: 'catalog.option_schemas.create', actionLabel: 'Create option schema', key: 'catalog.audit.optionSchemas.create', translated: 'Utwórz schemat opcji' },
    { commandId: 'currencies.currencies.update', actionLabel: 'Update currency', key: 'currencies.audit.update', translated: 'Zaktualizuj walutę' },
  ])('resolves an audit label for $commandId', ({ commandId, actionLabel, key, translated }) => {
    jest.mocked(useLastOperation).mockReturnValue({ ...mockOperation, commandId, actionLabel } as ReturnType<typeof useLastOperation>)

    renderWithProviders(<LastOperationBanner />, { dict: { ...dict, [key]: translated }, locale: 'pl' })

    expect(screen.getByRole('status')).toHaveTextContent(translated)
  })

  it.each([
    { commandId: 'custom.unknown.action', actionLabel: 'Operator note 42', translations: {} },
    { commandId: 'customer_groups.credit.adjust', actionLabel: 'Reversal of adjustment 42', translations: { 'customer_groups.audit.credit.adjust': 'Cofnięcie korekty {entryId}' } },
  ])('preserves unknown or interpolated labels for $commandId', ({ commandId, actionLabel, translations }) => {
    jest.mocked(useLastOperation).mockReturnValue({ ...mockOperation, commandId, actionLabel } as ReturnType<typeof useLastOperation>)

    renderWithProviders(<LastOperationBanner />, { dict: { ...dict, ...translations }, locale: 'pl' })

    expect(screen.getByRole('status')).toHaveTextContent(actionLabel)
    expect(screen.getByRole('status')).not.toHaveTextContent('{entryId}')
  })

  it('preserves coalesced bulk operation labels instead of overwriting them with singular command audit labels', () => {
    jest.mocked(useLastOperation).mockReturnValue({
      ...mockOperation,
      undoToken: 'bulk:companies',
      commandId: 'customers.companies.delete',
      actionLabel: 'Delete 5 companies',
      bulkUndoTokens: ['tk-1', 'tk-2', 'tk-3', 'tk-4', 'tk-5'],
      bulkCount: 5,
    } as ReturnType<typeof useLastOperation>)

    renderWithProviders(<LastOperationBanner />, {
      dict: { ...dict, 'customers.audit.companies.delete': 'Delete company' },
      locale: 'en',
    })

    expect(screen.getByRole('status')).toHaveTextContent('Delete 5 companies')
    expect(screen.getByRole('status')).not.toHaveTextContent('Delete company')
  })

  it('iterates bulkUndoTokens in reverse and reports completed tokens to the store on full success', async () => {
    ;(useLastOperation as jest.Mock).mockReturnValue({
      ...mockOperation,
      undoToken: 'bulk:abc',
      bulkUndoTokens: ['tk-1', 'tk-2', 'tk-3'],
      bulkCount: 3,
    })
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      result: {},
      response: createMockResponse(200),
    })

    renderWithProviders(<LastOperationBanner />, { dict })
    fireEvent.click(screen.getByRole('button', { name: /undo/i }))

    await waitFor(() => {
      expect(apiCall).toHaveBeenCalledTimes(3)
    })
    const tokenBodies = (apiCall as jest.Mock).mock.calls.map((call) => JSON.parse(call[1].body))
    expect(tokenBodies.map((body: { undoToken: string }) => body.undoToken)).toEqual(['tk-3', 'tk-2', 'tk-1'])
    expect(markUndoSuccess).toHaveBeenCalledWith(['tk-1', 'tk-2', 'tk-3'])
  })

  it('on partial bulk failure flashes the error and reports only the completed tokens', async () => {
    ;(useLastOperation as jest.Mock).mockReturnValue({
      ...mockOperation,
      undoToken: 'bulk:abc',
      bulkUndoTokens: ['tk-1', 'tk-2', 'tk-3'],
      bulkCount: 3,
    })
    ;(apiCall as jest.Mock)
      .mockResolvedValueOnce({ ok: true, status: 200, result: {}, response: createMockResponse(200) })
      .mockResolvedValueOnce({ ok: false, status: 500, result: { error: 'boom' }, response: createMockResponse(500) })

    renderWithProviders(<LastOperationBanner />, { dict })
    fireEvent.click(screen.getByRole('button', { name: /undo/i }))

    await waitFor(() => {
      expect(flash).toHaveBeenCalledWith('boom', 'error')
    })
    expect(markUndoSuccess).toHaveBeenCalledWith(['tk-3'])
  })

  it.each([false, true])('preserves newer work before stale timer cleanup, coalesced=%s', (coalesced) => {
    const store = jest.requireActual<typeof import('../store')>('../store')
    jest.mocked(useLastOperation).mockImplementation(store.useLastOperation)
    jest.mocked(dismissOperation).mockImplementation(store.dismissOperation)
    jest.useFakeTimers()
    store.setOperationOwner('user', { tenantId: 'tenant', organizationId: 'org' })
    store.clearAllOperations()
    const entry = { ...mockOperation, resourceKind: null, resourceId: null, executedAt: new Date().toISOString() }
    store.pushOperation({ ...entry, id: 'displayed', undoToken: 'displayed-token' })
    const view = renderWithProviders(<LastOperationBanner />, { dict })

    try {
      act(() => { jest.advanceTimersByTime(9_999) })
      act(() => {
        store.pushOperation({ ...entry, id: 'newer', undoToken: 'newer-token' })
        if (coalesced) store.coalesceLastOperations(2)
        jest.advanceTimersByTime(1)
      })

      expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
      if (coalesced) {
        expect(store.getLastOperation()?.bulkUndoTokens).toEqual(['displayed-token', 'newer-token'])
      } else {
        expect(store.getLastOperation()?.undoToken).toBe('newer-token')
      }
    } finally {
      view.unmount()
      store.clearAllOperations()
      jest.useRealTimers()
    }
  })

  it('auto-dismisses the banner after the configured timeout when no undo is in flight', () => {
    jest.useFakeTimers()
    try {
      renderWithProviders(<LastOperationBanner />, { dict })
      expect(dismissOperation).not.toHaveBeenCalled()
      jest.advanceTimersByTime(9_999)
      expect(dismissOperation).not.toHaveBeenCalled()
      jest.advanceTimersByTime(1)
      expect(dismissOperation).toHaveBeenCalledTimes(1)
      expect(dismissOperation).toHaveBeenCalledWith('token-123', { includeEarlier: true })
    } finally {
      jest.useRealTimers()
    }
  })

  it('does not offer older operations after the real banner timeout (#8865)', () => {
    const store = jest.requireActual<typeof import('../store')>('../store')
    jest.mocked(useLastOperation).mockImplementation(store.useLastOperation)
    jest.mocked(dismissOperation).mockImplementation(store.dismissOperation)
    jest.useFakeTimers()
    store.setOperationOwner('user', { tenantId: 'tenant', organizationId: 'org' })
    store.clearAllOperations()
    const entry = { ...mockOperation, resourceKind: null, resourceId: null, executedAt: new Date().toISOString() }
    store.pushOperation({ ...entry, id: 'older', undoToken: 'older-token' })
    store.pushOperation({ ...entry, id: 'latest', undoToken: 'latest-token' })
    const view = renderWithProviders(<LastOperationBanner />, { dict })

    try {
      expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
      act(() => { jest.advanceTimersByTime(10_000) })
      expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
      expect(store.getLastOperation()).toBeNull()
      act(() => { jest.advanceTimersByTime(30_000) })
      expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
      expect(apiCall).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      store.clearAllOperations()
      jest.useRealTimers()
    }
  })

  it('does not auto-dismiss while an undo request is in flight', async () => {
    jest.useFakeTimers()
    try {
      let resolveCall!: (value: unknown) => void
      ;(apiCall as jest.Mock).mockImplementation(() => new Promise((resolve) => { resolveCall = resolve }))

      renderWithProviders(<LastOperationBanner />, { dict })
      fireEvent.click(screen.getByRole('button', { name: /undo/i }))

      jest.advanceTimersByTime(10_000)
      expect(dismissOperation).not.toHaveBeenCalled()

      resolveCall({ ok: true, status: 200, result: {}, response: createMockResponse(200) })
      await Promise.resolve()
    } finally {
      jest.useRealTimers()
    }
  })

  it('does not fire a spurious dismiss after a successful undo removes the operation', async () => {
    jest.useFakeTimers()
    try {
      let resolveCall!: (value: unknown) => void
      ;(apiCall as jest.Mock).mockImplementation(() => new Promise((resolve) => { resolveCall = resolve }))

      const { rerender } = renderWithProviders(<LastOperationBanner />, { dict })
      fireEvent.click(screen.getByRole('button', { name: /undo/i }))

      resolveCall({ ok: true, status: 200, result: {}, response: createMockResponse(200) })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()

      ;(useLastOperation as jest.Mock).mockReturnValue(null)
      rerender(<LastOperationBanner />)

      jest.advanceTimersByTime(10_000)
      expect(dismissOperation).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it('clears the auto-dismiss timer when the operation is replaced before timeout fires', () => {
    jest.useFakeTimers()
    try {
      const { rerender } = renderWithProviders(<LastOperationBanner />, { dict })
      jest.advanceTimersByTime(2_000)

      ;(useLastOperation as jest.Mock).mockReturnValue({ ...mockOperation, undoToken: 'token-456' })
      rerender(<LastOperationBanner />)

      jest.advanceTimersByTime(9_999)
      expect(dismissOperation).not.toHaveBeenCalled()
      jest.advanceTimersByTime(1)
      expect(dismissOperation).toHaveBeenCalledTimes(1)
      expect(dismissOperation).toHaveBeenCalledWith('token-456', { includeEarlier: true })
    } finally {
      jest.useRealTimers()
    }
  })

  it('shows a clear translated permission message when undo is rejected with 403 Forbidden', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: false,
      status: 403,
      result: { error: 'Forbidden' },
      response: createMockResponse(403),
    })

    renderWithProviders(<LastOperationBanner />, {
      dict: {
        ...dict,
        'audit_logs.error.undo_forbidden': "You don't have permission to undo this change.",
      },
    })
    fireEvent.click(screen.getByRole('button', { name: /undo/i }))

    await waitFor(() => {
      expect(flash).toHaveBeenCalledWith("You don't have permission to undo this change.", 'error')
    })
    expect(markUndoSuccess).not.toHaveBeenCalled()
  })

  it('surfaces undo errors from the API', async () => {
    ;(apiCall as jest.Mock).mockResolvedValue({
      ok: false,
      status: 500,
      result: { error: 'failed' },
      response: createMockResponse(500),
    })

    renderWithProviders(<LastOperationBanner />, { dict })
    fireEvent.click(screen.getByRole('button', { name: /undo/i }))

    await waitFor(() => {
      expect(flash).toHaveBeenCalledWith('failed', 'error')
    })
    expect(markUndoSuccess).not.toHaveBeenCalled()
  })
  it('dismisses an EUDR conflict without recording a successful undo', async () => {
    jest.mocked(apiCall).mockResolvedValue({
      ok: false, status: 409, cacheStatus: null,
      result: { code: 'eudr.errors.undoConflict', error: 'The later version was kept. Reopen the record and re-apply your change manually.' },
      response: createMockResponse(409),
    })
    renderWithProviders(<LastOperationBanner />, { dict })
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(markUndoRefused).toHaveBeenCalledWith('token-123', 'operator-workspace'))
    expect(markUndoSuccess).not.toHaveBeenCalled()
    expect(flash).toHaveBeenCalledWith(expect.stringContaining('Reopen the record'), 'error')
  })

  it.each([
    { status: 409, code: 'other.conflict' },
    { status: 500, code: 'eudr.errors.undoConflict' },
  ])('keeps retry available for $status $code', async ({ status, code }) => {
    jest.mocked(apiCall).mockResolvedValue({
      ok: false, status, cacheStatus: null,
      result: { code, error: 'Try again' }, response: createMockResponse(status),
    })
    renderWithProviders(<LastOperationBanner />, { dict })
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith('Try again', 'error'))
    expect(markUndoRefused).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
  })

})
