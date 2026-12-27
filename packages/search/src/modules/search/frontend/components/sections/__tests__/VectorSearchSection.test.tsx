/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { dismissRecordConflict, getRecordConflictForTest } from '@open-mercato/ui/backend/conflicts'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import {
  VectorSearchSection,
  type VectorSearchSectionProps,
} from '../VectorSearchSection'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import polishTranslations from '../../../../i18n/pl.json'

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  ...jest.requireActual('@open-mercato/ui/backend/injection/useAppEvent'),
  useAppEvent: jest.fn(),
}))

const readApiResultOrThrowMock = jest.fn()
const scopedHeadersMock = jest.fn((_headers: Record<string, string>, operation: () => Promise<unknown>) => operation())

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: ({ operation }: { operation: () => Promise<unknown> }) => operation(),
    retryLastMutation: jest.fn(),
  }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(() => new Promise(() => undefined)),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
  withScopedApiRequestHeaders: (headers: Record<string, string>, operation: () => Promise<unknown>) => scopedHeadersMock(headers, operation),
}))

const flashMock = jest.fn()

beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) { this.setAttribute('open', '') },
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement) { this.removeAttribute('open') },
  })
})

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

const embeddingSettings: NonNullable<VectorSearchSectionProps['embeddingSettings']> = {
  openaiConfigured: true,
  autoIndexingEnabled: true,
  autoIndexingLocked: false,
  lockReason: null,
  embeddingConfig: {
    providerId: 'openai',
    model: 'text-embedding-3-small',
    dimension: 1536,
    updatedAt: '2026-07-26T12:00:00.000Z',
  },
  embeddingConfigSource: 'tenant',
  configuredProviders: ['openai', 'ollama'],
  providerAvailability: [
    { providerId: 'openai', available: true },
    { providerId: 'ollama', available: true },
  ],
  indexedDimension: null,
  reindexRequired: false,
  documentCount: 0,
}

const vectorStoreConfig: NonNullable<VectorSearchSectionProps['vectorStoreConfig']> = {
  currentDriver: 'pgvector',
  configured: true,
  drivers: [
    {
      id: 'pgvector',
      name: 'pgvector',
      configured: true,
      implemented: true,
      envVars: [],
    },
  ],
}

function renderSection(
  settings: NonNullable<VectorSearchSectionProps['embeddingSettings']> = embeddingSettings,
  storeConfig: NonNullable<VectorSearchSectionProps['vectorStoreConfig']> = vectorStoreConfig,
) {
  return render(
    <I18nProvider locale="en" dict={{}}>
      <VectorSearchSection
        embeddingSettings={settings}
        embeddingLoading={false}
        vectorStoreConfig={storeConfig}
        vectorStoreConfigLoading={false}
        vectorReindexLock={null}
        onEmbeddingSettingsUpdate={jest.fn()}
        onRefreshEmbeddings={jest.fn().mockResolvedValue(undefined)}
      />
    </I18nProvider>,
  )
}

describe('VectorSearchSection provider controls', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: jest.fn(() => new Promise(() => undefined)),
    })
  })

  it('opts out of access-denied warnings for optional activity logs', () => {
    jest.mocked(apiCall).mockClear()
    renderSection()

    expect(apiCall).toHaveBeenCalledWith('/api/query_index/status', {
      headers: { 'x-om-forbidden-redirect': '0' },
    })
  })

  it('renders the provider configuration controls outside the provider button', () => {
    const { container } = renderSection()

    const providerButton = screen.getByRole('button', { name: /Ollama \(Local\)/ })
    fireEvent.click(providerButton)

    const configuration = document.getElementById('provider-ollama-configuration')
    const applyButton = screen.getByRole('button', { name: 'Apply' })
    const cancelButton = screen.getByRole('button', { name: 'Cancel' })

    expect(configuration).not.toBeNull()
    expect(providerButton.getAttribute('aria-expanded')).toBe('true')
    expect(configuration?.contains(applyButton)).toBe(true)
    expect(configuration?.contains(cancelButton)).toBe(true)
    expect(providerButton.contains(configuration)).toBe(false)
    expect(container.querySelector('button button')).toBeNull()
  })

  it('does not expose disclosure metadata for unavailable providers', () => {
    const unavailableSettings = {
      ...embeddingSettings,
      configuredProviders: ['openai'],
      providerAvailability: [
        { providerId: 'openai', available: true },
        { providerId: 'ollama', available: false, reason: 'Unavailable' },
      ],
    }

    renderSection(unavailableSettings)

    const providerButton = screen.getByRole('button', { name: /Ollama \(Local\)/ })

    expect(providerButton).toHaveProperty('disabled', true)
    expect(providerButton.getAttribute('aria-expanded')).toBeNull()
    expect(providerButton.getAttribute('aria-controls')).toBeNull()
    expect(providerButton.parentElement?.classList.contains('cursor-not-allowed')).toBe(true)
    expect(document.getElementById('provider-ollama-configuration')).toBeNull()
  })
})

describe('VectorSearchSection confirmation keyboard controls', () => {
  beforeEach(() => {
    readApiResultOrThrowMock.mockReset()
    readApiResultOrThrowMock.mockResolvedValue(null)
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: jest.fn(() => new Promise(() => undefined)),
    })
  })

  it('cancels reindex with Escape without sending a mutation and can reopen', async () => {
    renderSection()
    fireEvent.click(screen.getByRole('tab', { name: 'Index Management' }))
    fireEvent.click(screen.getByRole('button', { name: 'Full Reindex' }))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(readApiResultOrThrowMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Full Reindex' }))
    expect(screen.getByRole('alertdialog')).toBeTruthy()
  })

  it.each(['ctrlKey', 'metaKey'])('confirms reindex once with %s+Enter', async (modifier) => {
    renderSection()
    fireEvent.click(screen.getByRole('tab', { name: 'Index Management' }))
    fireEvent.click(screen.getByRole('button', { name: 'Full Reindex' }))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key: 'Enter', [modifier]: true })
    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(1))
    expect(readApiResultOrThrowMock.mock.calls[0][0]).toBe('/api/search/embeddings/reindex')
  })

  it('keeps provider confirmation open for another pointer click at Apply, but cancels elsewhere', async () => {
    renderSection()
    fireEvent.click(screen.getByRole('button', { name: /Ollama \(Local\)/ }))
    const applyButton = screen.getByRole('button', { name: 'Apply' })
    jest.spyOn(applyButton, 'getBoundingClientRect').mockReturnValue({
      left: 10, right: 110, top: 20, bottom: 60, width: 100, height: 40, x: 10, y: 20, toJSON: () => ({}),
    })
    fireEvent.click(applyButton)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

    fireEvent(document.body, new MouseEvent('pointerdown', { bubbles: true, clientX: 50, clientY: 40 }))
    fireEvent.click(document.body, { clientX: 50, clientY: 40 })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(readApiResultOrThrowMock).not.toHaveBeenCalled()

    fireEvent(document.body, new MouseEvent('pointerdown', { bubbles: true, clientX: 200, clientY: 200 }))
    fireEvent.click(document.body, { clientX: 200, clientY: 200 })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(readApiResultOrThrowMock).not.toHaveBeenCalled()
  })

  it('cancels a provider change with Escape without persisting it', async () => {
    renderSection()
    fireEvent.click(screen.getByRole('button', { name: /Ollama \(Local\)/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Confirm' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(readApiResultOrThrowMock).not.toHaveBeenCalled()
  })

  it.each(['ctrlKey', 'metaKey'])('confirms a provider change once with %s+Enter', async (modifier) => {
    renderSection()
    fireEvent.click(screen.getByRole('button', { name: /Ollama \(Local\)/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Confirm' }), { key: 'Enter', [modifier]: true })
    await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalledTimes(1))
    expect(readApiResultOrThrowMock.mock.calls[0][0]).toBe('/api/search/embeddings')
  })
})

describe('VectorSearchSection Ollama base URL', () => {
  beforeEach(() => {
    readApiResultOrThrowMock.mockReset()
    readApiResultOrThrowMock.mockResolvedValue(null)
    flashMock.mockReset()
    scopedHeadersMock.mockClear()
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: jest.fn(() => new Promise(() => undefined)),
    })
  })

  const savedEmbeddingConfigs = () =>
    readApiResultOrThrowMock.mock.calls
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { embeddingConfig?: Record<string, unknown> })
      .map((body) => body.embeddingConfig)
      .filter(Boolean)

  it('preserves the saved custom model and dimensions when only its URL is changed', async () => {
    renderSection({
      ...embeddingSettings,
      embeddingConfig: {
        providerId: 'ollama', model: 'tenant-custom-model', dimension: 3072, outputDimensionality: 1536,
        baseUrl: 'https://provider.example/old', updatedAt: '2026-07-26T12:00:00.000Z',
      },
    })
    fireEvent.click(screen.getByRole('button', { name: /Ollama \(Local\)/ }))
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://provider.example/new' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(savedEmbeddingConfigs()).toHaveLength(1))
    expect(savedEmbeddingConfigs()[0]).toMatchObject({
      providerId: 'ollama', model: 'tenant-custom-model', dimension: 3072, outputDimensionality: 1536,
      baseUrl: 'https://provider.example/new',
    })
    expect(scopedHeadersMock).toHaveBeenCalledWith(
      { 'x-om-ext-optimistic-lock-expected-updated-at': '2026-07-26T12:00:00.000Z' },
      expect.any(Function),
    )
  })

  it('retains the draft version across background refreshes and surfaces a stale save with explicit refresh recovery', async () => {
    dismissRecordConflict()
    const saved = {
      ...embeddingSettings,
      embeddingConfig: {
        providerId: 'ollama' as const, model: 'tenant-custom-model', dimension: 1536,
        baseUrl: 'https://provider.example/original', updatedAt: '2026-07-26T12:00:00.000Z',
      },
    }
    const refresh = jest.fn().mockResolvedValue(undefined)
    const section = (settings: typeof saved) => (
      <I18nProvider locale="en" dict={{}}>
        <VectorSearchSection
          embeddingSettings={settings}
          embeddingLoading={false}
          vectorStoreConfig={vectorStoreConfig}
          vectorStoreConfigLoading={false}
          vectorReindexLock={null}
          onEmbeddingSettingsUpdate={jest.fn()}
          onRefreshEmbeddings={refresh}
        />
      </I18nProvider>
    )
    const { rerender } = render(section(saved))
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'https://provider.example/draft' } })
    rerender(section({
      ...saved,
      embeddingConfig: { ...saved.embeddingConfig, baseUrl: 'https://provider.example/newer', updatedAt: '2026-07-26T12:01:00.000Z' },
    }))
    readApiResultOrThrowMock.mockRejectedValueOnce(Object.assign(new Error('[internal] Version conflict'), {
      status: 409,
      body: {
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: '2026-07-26T12:01:00.000Z', expectedUpdatedAt: saved.embeddingConfig.updatedAt,
      },
    }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(getRecordConflictForTest()?.currentUpdatedAt).toBe('2026-07-26T12:01:00.000Z'))
    expect(scopedHeadersMock).toHaveBeenCalledWith(
      { 'x-om-ext-optimistic-lock-expected-updated-at': saved.embeddingConfig.updatedAt }, expect.any(Function),
    )
    expect(screen.getByLabelText('Base URL')).toHaveProperty('value', 'https://provider.example/draft')
    expect(flashMock).not.toHaveBeenCalled()
    act(() => getRecordConflictForTest()?.onRefresh?.())
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Base URL')).toHaveProperty('value', 'https://provider.example/newer')
    dismissRecordConflict()
  })

  it('shows a base URL field only for the Ollama provider', () => {
    renderSection()

    expect(screen.queryByLabelText('Base URL')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Ollama \(Local\)/ }))

    const input = screen.getByLabelText('Base URL')
    expect(input).toHaveProperty('value', '')
    expect(screen.getByText('Leave empty to use the OLLAMA_BASE_URL environment variable.')).toBeTruthy()
  })

  it('sends the typed base URL with the Ollama embedding config', async () => {
    renderSection({ ...embeddingSettings, embeddingConfig: null })

    fireEvent.click(screen.getByRole('button', { name: /Ollama \(Local\)/ }))
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: ' http://ollama.internal:11434 ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))

    await waitFor(() => expect(savedEmbeddingConfigs()).toHaveLength(1))
    expect(savedEmbeddingConfigs()[0]).toMatchObject({
      providerId: 'ollama',
      model: 'nomic-embed-text',
      baseUrl: 'http://ollama.internal:11434',
    })
  })

  it('pre-fills a saved base URL and keeps it when another setting is applied', async () => {
    renderSection({
      ...embeddingSettings,
      embeddingConfig: {
        providerId: 'ollama',
        model: 'nomic-embed-text',
        dimension: 768,
        baseUrl: 'http://ollama.internal:11434',
        updatedAt: '2026-07-26T12:00:00.000Z',
      },
    })

    fireEvent.click(screen.getByRole('button', { name: /Ollama \(Local\)/ }))
    expect(screen.getByLabelText('Base URL')).toHaveProperty('value', 'http://ollama.internal:11434')
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'http://ollama-2.internal:11434' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(savedEmbeddingConfigs()).toHaveLength(1))
    expect(savedEmbeddingConfigs()[0]).toMatchObject({ providerId: 'ollama', baseUrl: 'http://ollama-2.internal:11434' })
  })

  it('omits the base URL when the field is cleared', async () => {
    renderSection({
      ...embeddingSettings,
      embeddingConfig: {
        providerId: 'ollama',
        model: 'nomic-embed-text',
        dimension: 768,
        baseUrl: 'http://ollama.internal:11434',
        updatedAt: '2026-07-26T12:00:00.000Z',
      },
    })

    fireEvent.click(screen.getByRole('button', { name: /Ollama \(Local\)/ }))
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(savedEmbeddingConfigs()).toHaveLength(1))
    expect(savedEmbeddingConfigs()[0]).not.toHaveProperty('baseUrl')
  })

  it('shows the server message when the base URL is rejected', async () => {
    readApiResultOrThrowMock.mockRejectedValue(new Error('Ollama base URL is not allowed.'))
    renderSection({ ...embeddingSettings, embeddingConfig: null })

    fireEvent.click(screen.getByRole('button', { name: /Ollama \(Local\)/ }))
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'http://10.0.0.5:11434' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Ollama base URL is not allowed.', 'error'))
    expect(flashMock).not.toHaveBeenCalledWith('Embedding provider saved', 'success')
    expect(screen.getByLabelText('Base URL')).toHaveProperty('value', 'http://10.0.0.5:11434')
  })

  it('falls back to a generic message when the rejection carries none', async () => {
    readApiResultOrThrowMock.mockRejectedValue(new Error(''))
    renderSection({ ...embeddingSettings, embeddingConfig: null })

    fireEvent.click(screen.getByRole('button', { name: /Ollama \(Local\)/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }))

    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Failed to save settings', 'error'))
  })
})

describe('VectorSearchSection store availability', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: jest.fn(() => new Promise(() => undefined)),
    })
  })

  it('warns that the vector store is unavailable and surfaces the driver reason', () => {
    renderSection(embeddingSettings, {
      ...vectorStoreConfig,
      drivers: [
        {
          ...vectorStoreConfig.drivers[0],
          available: false,
          unavailableReason: 'extension "vector" is not available on this PostgreSQL server',
        },
      ],
    })

    expect(screen.getByText('Vector store is not available')).toBeTruthy()
    expect(screen.getByText(/extension "vector" is not available/)).toBeTruthy()
  })

  it('keeps the banner hidden while the store is reachable', () => {
    renderSection(embeddingSettings, {
      ...vectorStoreConfig,
      drivers: [{ ...vectorStoreConfig.drivers[0], available: true, unavailableReason: null }],
    })

    expect(screen.queryByText('Vector store is not available')).toBeNull()
  })
})

describe('VectorSearchSection Polish provider availability', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: jest.fn(() => new Promise(() => undefined)),
    })
  })

  it.each([
    ['openai', 'Set OPENAI_API_KEY to enable OpenAI', 'Ustaw OPENAI_API_KEY, aby włączyć OpenAI'],
    ['ollama', 'Ollama not reachable at http://localhost:11434', 'Ollama jest niedostępna pod adresem http://localhost:11434'],
    ['ollama', 'Ollama not reachable at http://localhost:11434 (timed out)', 'Ollama nie odpowiedziała pod adresem http://localhost:11434 (przekroczono limit czasu)'],
    ['ollama', 'Ollama responded 503 at http://localhost:11434', 'Ollama zwróciła status 503 pod adresem http://localhost:11434'],
  ] as const)('preserves server-localized %s probe messages without changing provider availability', (providerId, reason, translatedReason) => {
    render(
      <I18nProvider locale="pl" dict={polishTranslations}>
        <VectorSearchSection
          embeddingSettings={{
            ...embeddingSettings,
            embeddingConfig: null,
            configuredProviders: [],
            providerAvailability: [{ providerId, available: false, reason: translatedReason }],
          }}
          embeddingLoading={false}
          vectorStoreConfig={vectorStoreConfig}
          vectorStoreConfigLoading={false}
          vectorReindexLock={null}
          onEmbeddingSettingsUpdate={jest.fn()}
          onRefreshEmbeddings={jest.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>,
    )

    expect(screen.getByText(translatedReason)).toBeTruthy()
    expect(screen.queryByText(reason)).toBeNull()
    expect(screen.getByText(translatedReason).closest('button')).toHaveProperty('disabled', true)
  })
})

describe('VectorSearchSection active vector store provider diagnostics', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: jest.fn(() => new Promise(() => undefined)),
    })
  })

  const qdrantStoreConfig: NonNullable<VectorSearchSectionProps['vectorStoreConfig']> = {
    currentDriver: 'qdrant',
    configured: true,
    activeStore: {
      id: 'open-mercato/qdrant',
      label: 'Qdrant',
      status: 'ready',
      reasonCode: null,
      capabilities: {
        indexDocFilter: false,
        accessTerms: false,
        list: true,
        count: true,
        purge: true,
        removeOrphans: true,
        tableDimension: true,
        deleteForPrivacy: true,
      },
    },
    drivers: [
      {
        id: 'pgvector',
        name: 'PostgreSQL (pgvector)',
        configured: true,
        implemented: true,
        available: true,
        unavailableReason: null,
        envVars: [{ name: 'DATABASE_URL', set: true, hint: 'PostgreSQL connection string' }],
      },
      {
        id: 'qdrant',
        name: 'Qdrant',
        configured: true,
        implemented: true,
        available: true,
        unavailableReason: null,
        envVars: [
          { name: 'QDRANT_URL', set: true, hint: 'Qdrant server URL' },
          { name: 'QDRANT_API_KEY', set: false, hint: 'Optional API key' },
        ],
      },
    ],
  }

  it('renders the active Qdrant store summary, status badge, env presence, and destination in Index Management', () => {
    renderSection(embeddingSettings, qdrantStoreConfig)

    const card = screen.getByTestId('active-vector-store-card')
    expect(card.textContent).toContain('Qdrant')
    expect(card.textContent).toContain('open-mercato/qdrant')
    expect(screen.getByText('Ready')).toBeTruthy()
    expect(screen.getAllByText('Set').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Not set').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('tab', { name: 'Index Management' }))
    expect(screen.getByTestId('vector-reindex-destination').textContent).toContain('Destination: Qdrant')
  })

  it('renders checking and auth_failed unavailable states with provider-appropriate guidance', () => {
    const { rerender } = render(
      <I18nProvider locale="en" dict={{}}>
        <VectorSearchSection
          embeddingSettings={embeddingSettings}
          embeddingLoading={false}
          vectorStoreConfig={{
            ...qdrantStoreConfig,
            activeStore: { ...qdrantStoreConfig.activeStore!, status: 'checking', reasonCode: null },
          }}
          vectorStoreConfigLoading={false}
          vectorReindexLock={null}
          onEmbeddingSettingsUpdate={jest.fn()}
          onRefreshEmbeddings={jest.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>,
    )
    expect(screen.getByText('Checking')).toBeTruthy()

    rerender(
      <I18nProvider locale="en" dict={{}}>
        <VectorSearchSection
          embeddingSettings={embeddingSettings}
          embeddingLoading={false}
          vectorStoreConfig={{
            ...qdrantStoreConfig,
            activeStore: { ...qdrantStoreConfig.activeStore!, status: 'unavailable', reasonCode: 'auth_failed' },
          }}
          vectorStoreConfigLoading={false}
          vectorReindexLock={null}
          onEmbeddingSettingsUpdate={jest.fn()}
          onRefreshEmbeddings={jest.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>,
    )
    expect(screen.getByText('Unavailable')).toBeTruthy()
    expect(screen.getByText(/Authentication with the configured vector store failed/)).toBeTruthy()
  })

  it('disables Full Reindex and shows an alert when the active store does not support purge', () => {
    renderSection(embeddingSettings, {
      ...qdrantStoreConfig,
      activeStore: {
        ...qdrantStoreConfig.activeStore!,
        capabilities: { ...qdrantStoreConfig.activeStore!.capabilities, purge: false },
      },
    })

    fireEvent.click(screen.getByRole('tab', { name: 'Index Management' }))
    expect(screen.getByText(/Full rebuild with purge is not supported/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Full Reindex' })).toHaveProperty('disabled', true)
  })
})
