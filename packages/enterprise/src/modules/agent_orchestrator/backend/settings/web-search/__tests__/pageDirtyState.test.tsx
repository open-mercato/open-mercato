/**
 * @jest-environment jsdom
 */

import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import WebSearchSettingsPage from '../page'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: ['agent_orchestrator.*'] } }),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation() }),
}))
jest.mock('../WebSearchPreview', () => ({ WebSearchPreview: () => null }))

const apiCallMock = apiCall as jest.Mock

const POLICY = {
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
}

const GUARDRAILS = {
  allowDomains: ['example.com'],
  denyDomains: ['blocked.example'],
  allowPrivateHosts: ['searxng.internal'],
  searchesPerRun: 20,
  fetchesPerRun: 40,
  callsPerTenantPerMinute: 120,
  maxFetchBytes: 65536,
}

const ADAPTER = {
  id: 'tavily',
  kind: 'api',
  packageName: '@open-mercato/web-research-tavily',
  fields: [],
  options: {},
  configured: true,
  configurationHint: null,
}

const SCENARIOS = [
  {
    name: 'without a saved adapter',
    source: 'instance',
    adapters: [],
    options: {},
  },
  {
    name: 'with a saved adapter',
    source: 'tenant',
    adapters: [{ id: 'tavily', enabled: true, order: 0, weight: 1 }],
    options: { apiKey: '__om_secret_unchanged__' },
  },
]

function expectClean() {
  expect(screen.queryByText('Unsaved changes')).toBeNull()
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true)
}

function expectDirty() {
  expect(screen.getByText('Unsaved changes')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false)
}

describe.each(SCENARIOS)('web search settings dirty state $name', ({ source, adapters, options }) => {
  beforeEach(async () => {
    apiCallMock.mockImplementation(async (url: string) => ({
      ok: true,
      result: url.includes('/health')
        ? { adapters: [] }
        : {
            policy: { ...POLICY, adapters },
            guardrails: GUARDRAILS,
            installed: [{ ...ADAPTER, options }],
            source,
          },
    }))
    renderWithProviders(<WebSearchSettingsPage />)
    await screen.findByRole('button', { name: 'Save' })
  })

  it('is clean right after load and still shows the instance-only hosts', () => {
    expectClean()
    expect(screen.getByDisplayValue('searxng.internal')).toHaveProperty('disabled', true)
  })

  it('becomes dirty on a tuning edit and clean again when reverted', () => {
    const input = screen.getByDisplayValue('4000')
    fireEvent.change(input, { target: { value: '5000' } })
    expectDirty()
    fireEvent.change(input, { target: { value: '4000' } })
    expectClean()
  })

  it('becomes dirty on an adapter toggle and clean again when reverted', () => {
    const [adapterSwitch] = screen.getAllByRole('switch')
    fireEvent.click(adapterSwitch)
    expectDirty()
    fireEvent.click(adapterSwitch)
    expectClean()
  })
})
