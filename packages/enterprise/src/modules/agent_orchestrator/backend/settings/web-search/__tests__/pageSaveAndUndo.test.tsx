/**
 * @jest-environment jsdom
 */

import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import WebSearchSettingsPage from '../page'

let mockDragEnd: (event: { active: { id: string }; over: { id: string } }) => void

jest.mock('@dnd-kit/core', () => ({
  ...jest.requireActual('@dnd-kit/core'),
  DndContext: ({ children, onDragEnd }: { children: unknown; onDragEnd: typeof mockDragEnd }) => {
    mockDragEnd = onDragEnd
    return children
  },
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: ['agent_orchestrator.*'] } }),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation() }),
}))
jest.mock('../WebSearchPreview', () => ({ WebSearchPreview: () => null }))

const apiCallMock = apiCall as jest.Mock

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

function expectClean() {
  expect(screen.queryByText('Unsaved changes')).toBeNull()
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true)
}

function expectDirty() {
  expect(screen.getByText('Unsaved changes')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false)
}

describe('web search settings save and undo', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    apiCallMock.mockImplementation(async (url: string) => ({
      ok: true,
      result: url.includes('/health') ? { adapters: [] } : SETTINGS,
    }))
    renderWithProviders(<WebSearchSettingsPage />)
    await screen.findByRole('button', { name: 'Save' })
  })

  it('is clean again after a row is dragged away and back, despite a gap in the stored order', () => {
    act(() => mockDragEnd({ active: { id: 'tavily' }, over: { id: 'exa' } }))
    expectDirty()
    act(() => mockDragEnd({ active: { id: 'tavily' }, over: { id: 'exa' } }))
    expectClean()
  })

  it('is clean again after an unsaved API key is typed and cleared', () => {
    fireEvent.click(screen.getAllByRole('button', { name: /configure/i })[0])
    const input = document.querySelector('input[name="om-adapter-apiKey"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'secret' } })
    expectDirty()
    fireEvent.change(input, { target: { value: '' } })
    expectClean()
  })

  it('stops saving and reports the failure when the save request throws', async () => {
    const browserReporter = jest.fn()
    const unregister = registerTelemetryErrorReporter(browserReporter)
    try {
      const failure = new Error('[internal] Access denied')
      apiCallMock.mockRejectedValue(failure)
      fireEvent.change(screen.getByDisplayValue('4000'), { target: { value: '5000' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(flash).toHaveBeenCalledWith('Could not save web search settings.', 'error'))
      await waitFor(expectDirty)
      expect(browserReporter).toHaveBeenCalledWith(failure, {
        module: 'agent_orchestrator',
        code: 'agent_orchestrator.web_search_settings_save_failed',
      })
    } finally {
      unregister()
    }
  })

  it.each([
    [
      'shows the server message when the save is refused with one',
      { error: 'A saved search adapter key could not be decrypted.' },
      'A saved search adapter key could not be decrypted.',
    ],
    ['falls back to the generic text when the refusal has no message', null, 'Could not save web search settings.'],
    ['falls back to the generic text when the server message is empty', { error: '' }, 'Could not save web search settings.'],
  ])('%s', async (_name, result, expected) => {
    apiCallMock.mockResolvedValue({ ok: false, status: 503, result })
    fireEvent.change(screen.getByDisplayValue('4000'), { target: { value: '5000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(flash).toHaveBeenCalledWith(expected, 'error'))
    expect(flash).toHaveBeenCalledTimes(1)
    await waitFor(expectDirty)
  })

  it('keeps the placeholder text when entered in an ordinary string option', () => {
    fireEvent.click(screen.getAllByRole('button', { name: /configure/i })[0])
    const input = document.querySelector('input[name="om-adapter-userAgent"]') as HTMLInputElement
    fireEvent.change(input, { target: { value: '__om_secret_unchanged__' } })
    expect(input.value).toBe('__om_secret_unchanged__')
    expectDirty()
  })
})
