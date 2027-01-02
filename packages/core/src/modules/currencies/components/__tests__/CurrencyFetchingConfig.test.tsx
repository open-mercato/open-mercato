/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import deDict from '../../i18n/de.json'
import enDict from '../../i18n/en.json'
import esDict from '../../i18n/es.json'
import koDict from '../../i18n/ko.json'
import plDict from '../../i18n/pl.json'
import CurrencyFetchingConfig from '../CurrencyFetchingConfig'

let mockScope = 1
let mockFeatures: string[] = []
let mockPolicyReady = true
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => mockScope,
}))

jest.mock('@open-mercato/shared/lib/frontend/organizationEvents', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/frontend/organizationEvents'),
  getCurrentOrganizationScopeVersion: () => mockScope,
}))

jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChromePolicy: () => ({ state: mockPolicyReady ? 'ready' : 'pending', features: mockFeatures }),
}))

const apiCallMock = jest.fn()
const flashMock = jest.fn()
const runMutationMock = jest.fn(({ operation }: { operation: () => unknown }) => operation())
const retryLastMutationMock = jest.fn()
const scopedHeadersSpy = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: (headers: unknown, run: () => unknown) => {
    scopedHeadersSpy(headers)
    return run()
  },
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: (updatedAt?: string | null) => (updatedAt ? { 'If-Unmodified-Since': updatedAt } : {}),
  extractOptimisticLockConflict: () => null,
}))

// Guarded mutations (#3191) are mocked with a pass-through spy so routing can be
// asserted while the component keeps rendering real DS primitives (#3192).
jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({ runMutation: runMutationMock, retryLastMutation: retryLastMutationMock }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

// Any of these substrings appearing on a rendered element means the screen is
// still leaning on hardcoded Tailwind status palettes instead of DS status tokens.
const HARDCODED_STATUS_COLOR_SELECTOR = [
  '[class*="bg-green-"]',
  '[class*="text-green-"]',
  '[class*="bg-red-"]',
  '[class*="text-red-"]',
  '[class*="border-red-"]',
  '[class*="bg-yellow-"]',
  '[class*="text-yellow-"]',
].join(',')

const enabledErrorConfig = {
  id: 'cfg-1',
  provider: 'NBP',
  isEnabled: true,
  syncTime: '09:00',
  lastSyncAt: null,
  lastSyncStatus: 'error',
  lastSyncMessage: 'Provider unavailable',
  lastSyncCount: 5,
  updatedAt: '2026-01-01T00:00:00.000Z',
}

const enabledNbp = {
  id: 'cfg-nbp',
  provider: 'NBP',
  isEnabled: true,
  syncTime: '09:00',
  lastSyncAt: null,
  lastSyncStatus: null,
  lastSyncMessage: null,
  lastSyncCount: null,
  updatedAt: '2024-01-01',
}

const disabledRaiffeisen = {
  id: 'cfg-raif',
  provider: 'Raiffeisen Bank Polska',
  isEnabled: false,
  syncTime: '09:00',
  lastSyncAt: null,
  lastSyncStatus: null,
  lastSyncMessage: null,
  lastSyncCount: null,
  updatedAt: '2024-01-01',
}

const disabledNbpAverage = {
  id: 'cfg-nbp-average',
  provider: 'nbp_average',
  isEnabled: false,
  syncTime: '09:00',
  lastSyncAt: null,
  lastSyncStatus: null,
  lastSyncMessage: null,
  lastSyncCount: null,
  updatedAt: '2024-01-01',
}

describe('CurrencyFetchingConfig', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockScope = 1
    mockPolicyReady = true
    mockFeatures = ['currencies.fetch.manage']
    runMutationMock.mockImplementation(({ operation }: { operation: () => unknown }) => operation())
  })

  it('does not initialize or edit providers without manage rights', async () => {
    mockFeatures = ['currencies.fetch.view']
    apiCallMock.mockResolvedValue({ result: { configs: [enabledNbp] } })
    renderWithProviders(<CurrencyFetchingConfig />)
    const provider = await screen.findByRole('switch')
    expect(provider).toBeDisabled()
    expect(screen.getByRole('button', { name: 'currencies.fetch.fetch_now' })).toBeDisabled()
    fireEvent.click(provider)
    expect(apiCallMock).toHaveBeenCalledTimes(1)
    expect(runMutationMock).not.toHaveBeenCalled()
  })

  it('waits for the new organization policy before enabling a manager', async () => {
    mockPolicyReady = false
    apiCallMock.mockResolvedValue({ result: { configs: [enabledNbp] } })
    const { rerender } = renderWithProviders(<CurrencyFetchingConfig />)
    expect(await screen.findByRole('switch')).toBeDisabled()
    expect(runMutationMock).not.toHaveBeenCalled()
    mockPolicyReady = true
    mockFeatures = ['currencies.*']
    apiCallMock.mockResolvedValue({ result: { configs: [enabledNbp, disabledNbpAverage, disabledRaiffeisen] } })
    rerender(<CurrencyFetchingConfig />)
    expect((await screen.findAllByRole('switch'))[0]).toBeEnabled()
  })

  it('cancels a guarded fetch if the organization changes while the guard is pending', async () => {
    apiCallMock.mockResolvedValue({ result: { configs: [enabledNbp, disabledNbpAverage, disabledRaiffeisen] } })
    let finishGuard!: () => void
    const guard = new Promise<void>((resolve) => { finishGuard = resolve })
    runMutationMock.mockImplementationOnce(async ({ operation, isCurrent }: { operation: () => unknown; isCurrent?: () => boolean }) => {
      await guard
      if (isCurrent?.() === false) throw new DOMException('Aborted', 'AbortError')
      return operation()
    })
    renderWithProviders(<CurrencyFetchingConfig />)
    fireEvent.click(await screen.findByRole('button', { name: 'currencies.fetch.fetch_now' }))
    expect(runMutationMock).toHaveBeenCalledTimes(1)
    mockScope += 1
    await act(async () => { finishGuard() })
    expect(apiCallMock).toHaveBeenCalledTimes(1)
    expect(flashMock).not.toHaveBeenCalled()
  })

  it('discards the previous selection and never initializes providers for All', async () => {
    mockFeatures = ['currencies.*']
    let resolvePrevious!: (response: unknown) => void
    apiCallMock.mockImplementationOnce(() => new Promise((resolve) => { resolvePrevious = resolve }))
    apiCallMock.mockResolvedValue({ result: { configs: [enabledNbp], requiresOrganization: true } })
    const { rerender } = renderWithProviders(<CurrencyFetchingConfig />)
    mockScope += 1
    rerender(<CurrencyFetchingConfig />)
    expect(await screen.findByText('currencies.fetch.select_organization')).toBeVisible()
    await act(async () => { resolvePrevious({ result: { configs: [] } }) })
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    expect(apiCallMock).toHaveBeenCalledTimes(2)
    expect(runMutationMock).not.toHaveBeenCalled()
  })

  describe('design-system + i18n cleanup (#3192)', () => {
    it('renders the separate NBP table-C and average-rate providers', async () => {
      apiCallMock.mockResolvedValue({ result: { configs: [enabledNbp, disabledNbpAverage, disabledRaiffeisen] } })

      renderWithProviders(<CurrencyFetchingConfig />)

      expect(await screen.findByText('currencies.fetch.provider_nbp')).toBeInTheDocument()
      expect(screen.getByText('currencies.fetch.provider_nbp_average')).toBeInTheDocument()
      expect(screen.getByText('currencies.fetch.provider_nbp_average_description')).toBeInTheDocument()
    })

    it('renders an enabled provider with DS primitives instead of raw controls and hardcoded status colors', async () => {
      apiCallMock.mockResolvedValue({ result: { configs: [enabledErrorConfig] } })

      const { container } = renderWithProviders(<CurrencyFetchingConfig />)

      await waitFor(() =>
        expect(screen.getByText('currencies.fetch.fetch_now')).toBeInTheDocument(),
      )

      // No hardcoded Tailwind status palettes — the status badge and error notice
      // must use DS status tokens (issue #3192 :195-204 and :321-323).
      expect(container.querySelectorAll(HARDCODED_STATUS_COLOR_SELECTOR)).toHaveLength(0)

      // The raw <input type="time"> is replaced by the shared TimeInput primitive (:279-284).
      expect(container.querySelector('input[type="time"]')).toBeNull()

      // A missing last-sync date is localized, never the hardcoded English "Never" (:187-190).
      expect(screen.queryByText('Never')).toBeNull()
      expect(screen.getByText('currencies.fetch.last_sync_never')).toBeInTheDocument()

      // Non-submit action button carries an explicit type=button (:297-311).
      expect(
        screen.getByRole('button', { name: 'currencies.fetch.fetch_now' }),
      ).toHaveAttribute('type', 'button')

      // The error message renders through the DS Alert primitive (role="alert"), not a raw red <div>.
      expect(screen.getByRole('alert')).toHaveTextContent('Provider unavailable')
    })

    it('renders localized Polish sync status badges instead of raw English status strings', async () => {
      apiCallMock.mockResolvedValue({
        result: {
          configs: [
            { ...enabledNbp, lastSyncAt: '2026-12-31T08:00:00.000Z', lastSyncStatus: 'success', lastSyncCount: 12 },
            { ...disabledNbpAverage, isEnabled: true, lastSyncAt: '2026-12-31T08:00:00.000Z', lastSyncStatus: 'partial', lastSyncCount: 0 },
            { ...disabledRaiffeisen, isEnabled: true, lastSyncAt: '2026-12-31T08:00:00.000Z', lastSyncStatus: 'error', lastSyncCount: 0 },
          ],
        },
      })

      renderWithProviders(<CurrencyFetchingConfig />, { locale: 'pl', dict: plDict })

      expect(await screen.findByText('Sukces')).toBeInTheDocument()
      expect(screen.getByText('Częściowo')).toBeInTheDocument()
      expect(screen.getByText('Niepowodzenie')).toBeInTheDocument()
      expect(screen.queryByText(/^success$/i)).toBeNull()
      expect(screen.queryByText(/^partial$/i)).toBeNull()
      expect(screen.queryByText(/^error$/i)).toBeNull()
    })

    it('normalizes known statuses and falls back safely for unknown or blank statuses', async () => {
      apiCallMock.mockResolvedValue({
        result: {
          configs: [
            { ...enabledNbp, lastSyncStatus: ' SUCCESS ' },
            { ...disabledNbpAverage, isEnabled: true, lastSyncStatus: 'custom_state' },
            { ...disabledRaiffeisen, isEnabled: true, lastSyncStatus: 'toString' },
          ],
        },
      })

      renderWithProviders(<CurrencyFetchingConfig />, { locale: 'en', dict: enDict })

      expect(await screen.findByText('Success')).toBeInTheDocument()
      expect(screen.getByText('custom_state')).toBeInTheDocument()
      expect(screen.getByText('toString')).toBeInTheDocument()
    })

    it('provides localized status badge translations across all five supported locales', () => {
      const keys = [
        'currencies.fetch.status.success',
        'currencies.fetch.status.partial',
        'currencies.fetch.status.error',
      ] as const
      const nonEnglish = [
        ['pl', plDict],
        ['de', deDict],
        ['es', esDict],
        ['ko', koDict],
      ] as const

      for (const key of keys) {
        expect(enDict[key].trim().length).toBeGreaterThan(0)
        for (const [, dict] of nonEnglish) {
          expect(dict[key].trim().length).toBeGreaterThan(0)
          expect(dict[key]).not.toBe(enDict[key])
        }
      }
    })

    it.each([
      [{ count: 0, errors: ['offline'] }, 'sync_error', 'error'],
      [undefined, 'sync_error', 'error'],
      [{ count: 0 }, 'sync_no_rates', 'warning'],
      [{ count: 0, reason: 'no_pairs' }, 'sync_no_pairs', 'warning'],
      [{ count: 0, reason: 'deleted' }, 'sync_deleted', 'warning'],
    ] as const)('gives specific advice for %j', async (result, key, level) => {
      apiCallMock.mockImplementation(async (url: string) => url === '/api/currencies/fetch-rates'
        ? { result: { byProvider: { NBP: result } } }
        : { result: { configs: [enabledNbp, disabledNbpAverage, disabledRaiffeisen] } })
      renderWithProviders(<CurrencyFetchingConfig />)
      fireEvent.click(await screen.findByRole('button', { name: 'currencies.fetch.fetch_now' }))
      await waitFor(() => expect(flashMock).toHaveBeenCalledWith(`currencies.fetch.${key}`, level))
    })

    it('flashes a localized success message without hardcoded copy after fetching rates', async () => {
      apiCallMock.mockImplementation((url: string) => {
        if (url === '/api/currencies/fetch-rates') {
          return Promise.resolve({ result: { byProvider: { NBP: { count: 3 } } } })
        }
        return Promise.resolve({ result: { configs: [enabledErrorConfig] } })
      })

      renderWithProviders(<CurrencyFetchingConfig />)

      const fetchButton = await screen.findByRole('button', {
        name: 'currencies.fetch.fetch_now',
      })
      fireEvent.click(fetchButton)

      await waitFor(() => expect(flashMock).toHaveBeenCalled())
      const successCall = flashMock.mock.calls.find(([, level]) => level === 'success')
      expect(successCall).toBeTruthy()
      // The success copy is fully sourced from i18n — no hardcoded "rates fetched" suffix (:172).
      expect(String(successCall?.[0])).not.toMatch(/rates fetched/i)
    })

    it('marks the Initialize Providers button as type=button in the empty state', async () => {
      apiCallMock.mockResolvedValue({ result: {} })

      renderWithProviders(<CurrencyFetchingConfig />)

      const initButton = await screen.findByRole('button', {
        name: 'currencies.fetch.initialize_providers',
      })
      // Non-submit action button carries an explicit type=button (:335-339).
      expect(initButton).toHaveAttribute('type', 'button')
    })
  })

  describe('guarded mutations (#3191)', () => {
    it('routes toggle, sync-time, and fetch-now through the guarded mutation', async () => {
      apiCallMock.mockResolvedValue({
        ok: true,
        status: 200,
        result: { configs: [enabledNbp, disabledRaiffeisen] },
      })

      renderWithProviders(<CurrencyFetchingConfig />)
      await waitFor(() => expect(screen.getAllByRole('switch').length).toBeGreaterThan(0))

      // toggle (PUT)
      fireEvent.click(screen.getAllByRole('switch')[0])
      await waitFor(() => expect(runMutationMock).toHaveBeenCalled())
      expect(runMutationMock.mock.calls.at(-1)?.[0]?.context?.resourceKind).toBe('currencies.fetch_config')

      // sync-time (PUT)
      runMutationMock.mockClear()
      const hourInput = screen.getByRole('spinbutton', { name: 'Hour', exact: true })
      expect(hourInput).toBeTruthy()
      fireEvent.change(hourInput, { target: { value: '10' } })
      await waitFor(() => expect(runMutationMock).toHaveBeenCalled())
      expect(runMutationMock.mock.calls.at(-1)?.[0]?.context?.resourceKind).toBe('currencies.fetch_config')

      // fetch-now (POST)
      runMutationMock.mockClear()
      fireEvent.click(screen.getByRole('button', { name: 'currencies.fetch.fetch_now' }))
      await waitFor(() => expect(runMutationMock).toHaveBeenCalled())
      const fetchCalls = runMutationMock.mock.calls.filter(
        ([request]) => request?.context?.resourceKind === 'currencies.fetch_rates',
      )
      expect(fetchCalls).toHaveLength(1)
      expect(fetchCalls[0]?.[0]?.mutationPayload).toEqual({ providers: ['NBP'] })
    })

    it('routes auto-initialized provider creation through the guarded mutation', async () => {
      apiCallMock.mockResolvedValue({
        ok: true,
        status: 200,
        result: { configs: [] },
      })

      renderWithProviders(<CurrencyFetchingConfig />)

      await waitFor(() => expect(runMutationMock).toHaveBeenCalled())
      expect(runMutationMock.mock.calls.at(-1)?.[0]?.context?.resourceKind).toBe('currencies.fetch_config')
    })

    it.each(['time', 'toggle'])('keeps a saved %s when a pre-save reload arrives late', async (edit) => {
      const initial = { result: { configs: [enabledNbp, disabledNbpAverage, disabledRaiffeisen] } }
      const saved = {
        ...enabledNbp,
        ...(edit === 'time' ? { syncTime: '11:00' } : { isEnabled: false }),
        updatedAt: '2024-01-02',
      }
      let finishReload!: () => void
      const reload = new Promise<typeof initial>((resolve) => {
        finishReload = () => resolve(initial)
      })
      apiCallMock
        .mockReset()
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce({ result: { byProvider: {} } })
        .mockReturnValueOnce(reload)
        .mockResolvedValueOnce({ ok: true, result: { config: saved } })
        .mockResolvedValueOnce({ ok: true, result: {} })

      renderWithProviders(<CurrencyFetchingConfig />)
      fireEvent.click(await screen.findByRole('button', { name: 'currencies.fetch.fetch_now' }))
      await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(3))
      const providerSwitch = () => screen.getAllByRole('switch')[0]
      const hour = () => screen.getByRole('spinbutton', { name: 'Hour' })
      await act(async () => {
        if (edit === 'time') fireEvent.change(hour(), { target: { value: '11' } })
        else fireEvent.click(providerSwitch())
      })
      expect(apiCallMock).toHaveBeenCalledTimes(4)
      await act(async () => finishReload())

      expect(providerSwitch()).toHaveAttribute('aria-checked', String(saved.isEnabled))
      if (edit === 'time') {
        expect(hour()).toHaveValue('11')
        fireEvent.change(hour(), { target: { value: '12' } })
      } else {
        fireEvent.click(providerSwitch())
      }
      await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(5))
      expect(JSON.parse(apiCallMock.mock.calls[4][1].body)).toEqual({
        id: saved.id,
        ...(edit === 'time' ? { syncTime: '12:00' } : { isEnabled: true }),
      })
      expect(scopedHeadersSpy).toHaveBeenLastCalledWith({ 'If-Unmodified-Since': saved.updatedAt })
    })

    it('serializes rapid two-digit time edits against the returned version without clobbering the draft', async () => {
      const initialConfig = {
        ...enabledNbp,
        syncTime: '00:00',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }
      const secondVersion = '2026-01-01T00:00:01.000Z'
      const thirdVersion = '2026-01-01T00:00:02.000Z'
      let resolveFirstPut: ((value: unknown) => void) | null = null
      const putRequests: Array<{ body: { id: string; syncTime: string | null }; headers: unknown }> = []

      apiCallMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (!init?.method || init.method === 'GET') {
          return Promise.resolve({ ok: true, status: 200, result: { configs: [initialConfig, disabledNbpAverage, disabledRaiffeisen] } })
        }
        if (url === '/api/currencies/fetch-configs' && init.method === 'PUT') {
          const body = JSON.parse(init.body ?? '{}') as { id: string; syncTime: string | null }
          const headers = scopedHeadersSpy.mock.calls.at(-1)?.[0]
          putRequests.push({ body, headers })
          if (putRequests.length === 1) {
            return new Promise((resolve) => {
              resolveFirstPut = resolve
            })
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            result: { config: { ...initialConfig, syncTime: body.syncTime, updatedAt: thirdVersion } },
          })
        }
        return Promise.resolve({ ok: true, status: 200, result: {} })
      })

      renderWithProviders(<CurrencyFetchingConfig />)
      const hourInput = await screen.findByRole('spinbutton', { name: 'Hour', exact: true }) as HTMLInputElement

      // Type "1" then "1" before the first PUT resolves.
      fireEvent.focus(hourInput)
      fireEvent.change(hourInput, { target: { value: '1' } })
      await waitFor(() => expect(putRequests).toHaveLength(1))
      expect(putRequests[0]).toEqual({
        body: { id: 'cfg-nbp', syncTime: '01:00' },
        headers: { 'If-Unmodified-Since': initialConfig.updatedAt },
      })

      fireEvent.change(hourInput, { target: { value: '11' } })
      expect(hourInput.value).toBe('11')
      // Competing PUT must not fire while the first save is still in flight.
      expect(putRequests).toHaveLength(1)

      // Resolving the first PUT must preserve the newer "11" draft and queue the second PUT with the updated version.
      resolveFirstPut?.({
        ok: true,
        status: 200,
        result: { config: { ...initialConfig, syncTime: '01:00', updatedAt: secondVersion } },
      })

      await waitFor(() => expect(putRequests).toHaveLength(2))
      expect(putRequests[1]).toEqual({
        body: { id: 'cfg-nbp', syncTime: '11:00' },
        headers: { 'If-Unmodified-Since': secondVersion },
      })
      expect(hourInput.value).toBe('11')
      fireEvent.blur(hourInput)
      expect(hourInput.value).toBe('11')
      expect(flashMock).not.toHaveBeenCalled()
    })

    it('serializes a provider toggle queued while a syncTime PUT is in flight', async () => {
      const initialConfig = {
        ...enabledNbp,
        syncTime: '09:00',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }
      const secondVersion = '2026-01-01T00:00:01.000Z'
      const thirdVersion = '2026-01-01T00:00:02.000Z'
      let resolveFirstPut: ((value: unknown) => void) | null = null
      const putRequests: Array<{ body: Record<string, unknown>; headers: unknown }> = []

      apiCallMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (!init?.method || init.method === 'GET') {
          return Promise.resolve({ ok: true, status: 200, result: { configs: [initialConfig, disabledNbpAverage, disabledRaiffeisen] } })
        }
        if (url === '/api/currencies/fetch-configs' && init.method === 'PUT') {
          const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>
          const headers = scopedHeadersSpy.mock.calls.at(-1)?.[0]
          putRequests.push({ body, headers })
          if (putRequests.length === 1) {
            return new Promise((resolve) => {
              resolveFirstPut = resolve
            })
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            result: { config: { ...initialConfig, syncTime: '10:00', isEnabled: false, updatedAt: thirdVersion } },
          })
        }
        return Promise.resolve({ ok: true, status: 200, result: {} })
      })

      renderWithProviders(<CurrencyFetchingConfig />)
      const hourInput = await screen.findByRole('spinbutton', { name: 'Hour', exact: true }) as HTMLInputElement
      fireEvent.change(hourInput, { target: { value: '10' } })
      await waitFor(() => expect(putRequests).toHaveLength(1))

      // Toggle provider off while the syncTime PUT is still in flight.
      fireEvent.click(screen.getAllByRole('switch')[0])
      expect(putRequests).toHaveLength(1)

      resolveFirstPut?.({
        ok: true,
        status: 200,
        result: { config: { ...initialConfig, syncTime: '10:00', updatedAt: secondVersion } },
      })

      await waitFor(() => expect(putRequests).toHaveLength(2))
      expect(putRequests[1]).toEqual({
        body: { id: 'cfg-nbp', isEnabled: false },
        headers: { 'If-Unmodified-Since': secondVersion },
      })
    })

    it('flashes server error text or localized fallback instead of raw [internal] error strings', async () => {
      apiCallMock.mockImplementation((url: string, init?: { method?: string }) => {
        if (!init?.method || init.method === 'GET') {
          return Promise.resolve({ ok: true, status: 200, result: { configs: [enabledNbp, disabledNbpAverage, disabledRaiffeisen] } })
        }
        if (url === '/api/currencies/fetch-configs' && init.method === 'PUT') {
          return Promise.resolve({ ok: false, status: 500, result: null })
        }
        return Promise.resolve({ ok: true, status: 200, result: {} })
      })

      renderWithProviders(<CurrencyFetchingConfig />)
      const hourInput = await screen.findByRole('spinbutton', { name: 'Hour', exact: true })
      fireEvent.change(hourInput, { target: { value: '10' } })

      await waitFor(() => expect(flashMock).toHaveBeenCalledWith('currencies.fetch.error_update_sync_time', 'error'))
      expect(String(flashMock.mock.calls[0]?.[0])).not.toContain('[internal]')
    })
  })
})
