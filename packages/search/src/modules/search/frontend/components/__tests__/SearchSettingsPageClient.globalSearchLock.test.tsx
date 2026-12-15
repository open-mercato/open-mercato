/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'

type ApiResult = { ok: boolean; status: number; result: unknown }

const mockApiCall = jest.fn<Promise<ApiResult>, [string, RequestInit?]>()
const mockScopedHeaders: Array<Record<string, string>> = []
const mockSurfaceRecordConflict = jest.fn()
const mockFlash = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (url: string, init?: RequestInit) => mockApiCall(url, init),
  readApiResultOrThrow: jest.fn().mockResolvedValue(null),
  withScopedApiRequestHeaders: async (headers: Record<string, string>, run: () => Promise<unknown>) => {
    mockScopedHeaders.push(headers)
    return run()
  },
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => mockSurfaceRecordConflict(...args),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  BRIDGE_RECONNECTED_EVENT_ID: 'bridge.reconnected',
  useAppEvent: () => undefined,
}))

jest.mock('@open-mercato/ui/primitives/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) => {
    const { variant: _variant, size: _size, ...rest } = props
    return <button {...rest}>{children}</button>
  },
}))

jest.mock('@open-mercato/ui/primitives/spinner', () => ({
  Spinner: () => null,
}))

jest.mock('../sections/GlobalSearchSection', () => ({
  GlobalSearchSection: ({ strategies, saving, onToggleStrategy }: { strategies: Set<string>; saving: boolean; onToggleStrategy: (id: string) => void }) => (
    <div>
      {['fulltext', 'vector', 'tokens'].map((id) => (
        <button key={id} type="button" disabled={saving} data-enabled={strategies.has(id) ? 'yes' : 'no'} onClick={() => onToggleStrategy(id)}>
          {`toggle-${id}`}
        </button>
      ))}
    </div>
  ),
}))

jest.mock('../sections/FulltextSearchSection', () => ({ FulltextSearchSection: () => null }))
jest.mock('../sections/VectorSearchSection', () => ({ VectorSearchSection: () => null }))

import { SearchSettingsPageClient } from '../SearchSettingsPageClient'
import { GLOBAL_SEARCH_NOT_YET_SAVED_VERSION } from '../../../lib/global-search-config'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const VERSION_1 = '2026-12-01T10:00:00.000Z'
const VERSION_2 = '2026-12-01T10:05:00.000Z'

function respondTo(handlers: { getVersion: () => string | null; post: () => ApiResult }) {
  mockApiCall.mockImplementation(async (url, init) => {
    if (url === '/api/search/settings/global-search' && init?.method === 'POST') return handlers.post()
    if (url === '/api/search/settings/global-search') {
      return { ok: true, status: 200, result: { enabledStrategies: ['fulltext', 'tokens'], source: 'tenant', updatedAt: handlers.getVersion() } }
    }
    return { ok: false, status: 404, result: null }
  })
}

function renderPage() {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <SearchSettingsPageClient />
    </I18nProvider>,
  )
}

async function waitForLoadedStrategies() {
  await waitFor(() => expect(screen.getByText('toggle-vector').getAttribute('data-enabled')).toBe('no'))
}

describe('SearchSettingsPageClient Global Search optimistic locking (#11622)', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
    mockScopedHeaders.length = 0
    mockSurfaceRecordConflict.mockReset()
    mockFlash.mockReset()
  })

  it('sends the loaded version with a save and the returned version with the next save', async () => {
    respondTo({
      getVersion: () => VERSION_1,
      post: () => ({ ok: true, status: 200, result: { ok: true, enabledStrategies: [], updatedAt: VERSION_2 } }),
    })
    renderPage()
    await waitForLoadedStrategies()

    await act(async () => { fireEvent.click(screen.getByText('toggle-vector')) })
    await waitFor(() => expect(mockScopedHeaders).toHaveLength(1))
    await waitFor(() => expect(screen.getByText('toggle-vector')).not.toHaveProperty('disabled', true))

    await act(async () => { fireEvent.click(screen.getByText('toggle-tokens')) })
    await waitFor(() => expect(mockScopedHeaders).toHaveLength(2))

    expect(mockScopedHeaders[0]).toEqual({ [LOCK_HEADER]: VERSION_1 })
    expect(mockScopedHeaders[1]).toEqual({ [LOCK_HEADER]: VERSION_2 })
  })

  it('sends the not-yet-saved version while the tenant has no stored row', async () => {
    respondTo({
      getVersion: () => null,
      post: () => ({ ok: true, status: 200, result: { ok: true, enabledStrategies: [], updatedAt: VERSION_1 } }),
    })
    renderPage()
    await waitForLoadedStrategies()

    await act(async () => { fireEvent.click(screen.getByText('toggle-vector')) })
    await waitFor(() => expect(mockScopedHeaders).toHaveLength(1))

    expect(mockScopedHeaders[0]).toEqual({ [LOCK_HEADER]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION })
    expect(GLOBAL_SEARCH_NOT_YET_SAVED_VERSION).toBe(OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION)
  })

  it('reverts the checkboxes and surfaces the conflict bar with a refresh handler on 409', async () => {
    const conflictBody = { error: 'record_modified', code: 'optimistic_lock_conflict', currentUpdatedAt: VERSION_2, expectedUpdatedAt: VERSION_1 }
    respondTo({
      getVersion: () => VERSION_1,
      post: () => ({ ok: false, status: 409, result: conflictBody }),
    })
    mockSurfaceRecordConflict.mockReturnValue(true)
    renderPage()
    await waitForLoadedStrategies()

    await act(async () => { fireEvent.click(screen.getByText('toggle-vector')) })

    await waitFor(() => expect(mockSurfaceRecordConflict).toHaveBeenCalledTimes(1))
    const [error, , options] = mockSurfaceRecordConflict.mock.calls[0] as [unknown, unknown, { onRefresh?: () => void }]
    expect(error).toEqual({ status: 409, body: conflictBody })
    expect(typeof options.onRefresh).toBe('function')
    expect(mockFlash).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByText('toggle-vector').getAttribute('data-enabled')).toBe('no'))
  })

  it('falls back to the error flash for a non-conflict failure', async () => {
    respondTo({
      getVersion: () => VERSION_1,
      post: () => ({ ok: false, status: 500, result: { error: 'Boom' } }),
    })
    mockSurfaceRecordConflict.mockReturnValue(false)
    renderPage()
    await waitForLoadedStrategies()

    await act(async () => { fireEvent.click(screen.getByText('toggle-vector')) })

    await waitFor(() => expect(mockFlash).toHaveBeenCalledWith('Boom', 'error'))
  })
})
