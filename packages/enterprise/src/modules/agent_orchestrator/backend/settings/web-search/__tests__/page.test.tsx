/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { DEFAULT_POLICY } from '@open-mercato/web-research'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import WebSearchSettingsPage from '../page'

const mockTranslate = createTranslator({})
const mockApiCall = jest.fn()
const mockFlash = jest.fn()
const mockRunMutation = jest.fn(async ({ operation }: { operation: () => Promise<void> }) => operation())

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => mockTranslate }))
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: ['agent_orchestrator.*'] } }),
}))
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: mockRunMutation }),
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: (_headers: unknown, run: () => unknown) => run(),
}))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: () => false }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))
jest.mock('@open-mercato/ui/backend/detail', () => ({ ErrorMessage: () => null }))
jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  PageBody: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  PageHeader: () => null,
}))
jest.mock('../AdapterRow', () => ({
  SECRET_PLACEHOLDER: '__om_secret_unchanged__',
  AdapterRow: ({ options, onOption }: { options: Record<string, unknown>; onOption: (field: string, value: unknown) => void }) => <>
    <input aria-label="Adapter key" value={String(options.apiKey ?? '')} onChange={(event) => onOption('apiKey', event.target.value)} />
    <input aria-label="Adapter URL" value={String(options.baseUrl ?? '')} onChange={(event) => onOption('baseUrl', event.target.value)} />
  </>,
}))
jest.mock('../WebSearchPreview', () => ({ WebSearchPreview: () => null }))

beforeEach(() => jest.clearAllMocks())

it('submits only the edited field and clears dirty state after a guarded save', async () => {
  const settings = {
    policy: { ...DEFAULT_POLICY, adapters: [] },
    guardrails: { allowDomains: [], denyDomains: [], allowPrivateHosts: [], searchesPerRun: 20, fetchesPerRun: 40, callsPerTenantPerMinute: 120, maxFetchBytes: 65536 },
    installed: [],
    source: 'tenant',
  }
  mockApiCall.mockImplementation(async (url: string, options?: { method?: string }) => {
    if (options?.method === 'PUT') {
      return { ok: true, result: { ...settings, policy: { ...settings.policy, concurrency: 4 } } }
    }
    return { ok: true, result: url === '/api/agent_orchestrator/web-search/health' ? { adapters: [] } : settings }
  })
  render(<WebSearchSettingsPage />)
  const label = await screen.findByText('Concurrent adapters')
  const input = label.parentElement?.querySelector('input')
  if (!input) throw new Error('[internal] Missing concurrency input')
  fireEvent.change(input, { target: { value: '4' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
  const writes = mockApiCall.mock.calls.filter(([, options]) => options?.method === 'PUT')
  expect(writes).toHaveLength(1)
  expect(JSON.parse(writes[0][1].body)).toEqual({ concurrency: 4 })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true))
  expect(input).toHaveProperty('value', '4')
})

it('shows saved timing and encryption status while keeping edits made during the save', async () => {
  const settings = {
    policy: { ...DEFAULT_POLICY, adapters: [] },
    guardrails: { allowDomains: [], denyDomains: [], allowPrivateHosts: [], searchesPerRun: 20, fetchesPerRun: 40, callsPerTenantPerMinute: 120, maxFetchBytes: 65536 },
    installed: [],
    source: 'tenant',
    secretsEncrypted: true,
  }
  const savedSettings = {
    ...settings,
    policy: { ...settings.policy, softDeadlineMs: 2500, hardDeadlineMs: 2500 },
    secretsEncrypted: false,
  }
  const save = Promise.withResolvers<{ ok: boolean; result: typeof settings }>()
  mockApiCall.mockImplementation(async (url: string, options?: { method?: string }) => {
    if (options?.method === 'PUT') return save.promise
    if (url === '/api/agent_orchestrator/web-search/health') return { ok: true, result: { adapters: [] } }
    return { ok: true, result: settings }
  })

  render(<WebSearchSettingsPage />)
  const hardDeadline = (await screen.findByText('Hard deadline (ms)')).parentElement?.querySelector('input')
  const softDeadline = screen.getByText('Soft deadline (ms)').parentElement?.querySelector('input')
  const concurrency = screen.getByText('Concurrent adapters').parentElement?.querySelector('input')
  if (!hardDeadline || !softDeadline || !concurrency) throw new Error('[internal] Missing timing or concurrency input')

  fireEvent.change(hardDeadline, { target: { value: '2500' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(1))
  fireEvent.change(concurrency, { target: { value: '6' } })
  save.resolve({ ok: true, result: savedSettings })

  await waitFor(() => expect(softDeadline).toHaveProperty('value', '2500'))
  expect(screen.getByText(/adapter API keys are stored unencrypted/i)).toBeTruthy()
  expect(concurrency).toHaveProperty('value', '6')
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false)
  fireEvent.change(concurrency, { target: { value: String(settings.policy.concurrency) } })
  expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true)
})

it('masks a just-saved key so a subsequent URL edit requires credential re-entry', async () => {
  const adapter = {
    id: 'exa', kind: 'api', packageName: 'fixture-exa', configured: true, configurationHint: null,
    fields: [{ name: 'apiKey', kind: 'string', secret: true }, { name: 'baseUrl', kind: 'string', secret: false }],
    options: { apiKey: '__om_secret_unchanged__', baseUrl: 'https://original.example' },
  }
  const settings = {
    policy: { ...DEFAULT_POLICY, adapters: [{ id: 'exa', enabled: true, order: 0, weight: 1 }] },
    guardrails: { allowDomains: [], denyDomains: [], allowPrivateHosts: [], searchesPerRun: 20, fetchesPerRun: 40, callsPerTenantPerMinute: 120, maxFetchBytes: 65536 },
    installed: [adapter], source: 'tenant',
  }
  mockApiCall.mockImplementation(async (url: string, options?: { body?: string; method?: string }) => {
    const payload = options?.body ? JSON.parse(options.body) as { adapterOptions?: { exa?: { baseUrl?: string } } } : null
    if (options?.method === 'PUT' && payload?.adapterOptions?.exa?.baseUrl === 'https://new.example') {
      return { ok: false, result: { error: 'Re-enter credentials when changing an adapter URL.' } }
    }
    return { ok: true, result: url.includes('/health') ? { adapters: [] } : settings }
  })
  render(<WebSearchSettingsPage />)
  const key = await screen.findByRole('textbox', { name: 'Adapter key' })
  fireEvent.change(key, { target: { value: 'fixture-replacement' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', true))
  expect(key).toHaveProperty('value', '__om_secret_unchanged__')
  fireEvent.change(screen.getByRole('textbox', { name: 'Adapter URL' }), { target: { value: 'https://new.example' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(mockRunMutation).toHaveBeenCalledTimes(2))
  const writes = mockApiCall.mock.calls.filter(([, options]) => options?.method === 'PUT')
  expect(JSON.parse(writes[1][1].body)).toEqual({
    adapterOptions: { exa: { apiKey: '__om_secret_unchanged__', baseUrl: 'https://new.example' } },
  })
  expect(mockFlash).toHaveBeenCalledWith('Re-enter credentials when changing an adapter URL.', 'error')
})
