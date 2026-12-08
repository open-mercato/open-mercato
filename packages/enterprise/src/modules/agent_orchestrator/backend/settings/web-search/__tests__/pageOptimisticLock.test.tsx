/**
 * @jest-environment jsdom
 */

import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import WebSearchSettingsPage from '../page'

const mockSentHeaders: Record<string, string>[] = []

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: (headers: Record<string, string>, run: () => unknown) => {
    mockSentHeaders.push(headers)
    return run()
  },
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn() }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: ['agent_orchestrator.*'] } }),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation() }),
}))
jest.mock('../WebSearchPreview', () => ({ WebSearchPreview: () => null }))

const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const apiCallMock = apiCall as jest.Mock
const conflictMock = surfaceRecordConflict as jest.Mock

const SETTINGS = {
  policy: {
    settleMode: 'race',
    concurrency: 2,
    minResults: 3,
    minConfidence: 0.5,
    softDeadlineMs: 4000,
    hardDeadlineMs: 15000,
    cacheTtlMs: 60000,
    lastResort: null,
    escalateToBrowser: false,
    content: { enabledByDefault: false, maxPages: 3, maxBytesPerPage: 65536 },
    adapters: [{ id: 'tavily', enabled: true, order: 0, weight: 1 }],
  },
  guardrails: {
    allowDomains: [],
    denyDomains: [],
    allowPrivateHosts: [],
    searchesPerRun: 20,
    fetchesPerRun: 40,
    callsPerTenantPerMinute: 120,
    maxFetchBytes: 65536,
  },
  installed: ['tavily', 'exa'].map((id) => ({
    id,
    kind: 'api',
    packageName: `@open-mercato/web-research-${id}`,
    fields: id === 'tavily' ? [
      { name: 'apiKey', kind: 'string', required: true, secret: true },
      { name: 'userAgent', kind: 'string', required: false, secret: false },
    ] : [],
    options: {},
    configured: true,
    configurationHint: null,
  })),
  source: 'tenant',
}

async function renderWith(updatedAt: string | null, put: () => unknown) {
  apiCallMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') return put()
    return { ok: true, status: 200, result: url.includes('/health') ? { adapters: [] } : { ...SETTINGS, updatedAt } }
  })
  renderWithProviders(<WebSearchSettingsPage />)
  await screen.findByRole('button', { name: 'Save' })
}

async function changeSoftDeadlineAndSave(from: string, to: string) {
  fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } })
  const button = screen.getByRole('button', { name: 'Save' })
  await waitFor(() => expect(button).toHaveProperty('disabled', false))
  const sent = mockSentHeaders.length
  fireEvent.click(button)
  await waitFor(() => expect(mockSentHeaders).toHaveLength(sent + 1))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' }).textContent).toBe('Save'))
}

describe('web search settings optimistic lock (#11736)', () => {
  const scrollTo = jest.fn()

  beforeEach(() => {
    jest.clearAllMocks()
    window.scrollTo = scrollTo
    mockSentHeaders.length = 0
  })

  it('sends the not-yet-saved version first, then the version the save returned', async () => {
    await renderWith(null, () => ({ ok: true, status: 200, result: { updatedAt: '2026-12-05T10:00:00.000Z' } }))
    await changeSoftDeadlineAndSave('4000', '5000')
    await waitFor(() => expect(flash).toHaveBeenCalledWith('Saved.', 'success'))
    await changeSoftDeadlineAndSave('5000', '6000')
    expect(mockSentHeaders).toEqual([
      { [LOCK_HEADER]: new Date(0).toISOString() },
      { [LOCK_HEADER]: '2026-12-05T10:00:00.000Z' },
    ])
  })

  it('sends the loaded version and hands a 409 to the conflict bar, which reloads', async () => {
    const body = { code: 'optimistic_lock_conflict' }
    conflictMock.mockReturnValue(true)
    await renderWith('2026-12-05T09:00:00.000Z', () => ({ ok: false, status: 409, result: body }))
    await changeSoftDeadlineAndSave('4000', '5000')

    expect(mockSentHeaders).toEqual([{ [LOCK_HEADER]: '2026-12-05T09:00:00.000Z' }])
    expect(conflictMock).toHaveBeenCalledWith({ status: 409, body }, expect.any(Function), expect.anything())
    expect(flash).not.toHaveBeenCalled()
    expect(scrollTo).toHaveBeenCalledWith({ top: 0 })

    conflictMock.mock.calls[0][2].onRefresh()
    await screen.findByDisplayValue('4000')
  })
})
