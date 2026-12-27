/** @jest-environment jsdom */

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import {
  FulltextSearchSection,
  type FulltextSearchSectionProps,
} from '../FulltextSearchSection'
import polishTranslations from '../../../../i18n/pl.json'

jest.mock('@open-mercato/ui/backend/injection/useAppEvent', () => ({
  useAppEvent: jest.fn(),
}))

const flashMock = jest.fn()

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => flashMock(...args),
}))

const fulltextConfig: NonNullable<FulltextSearchSectionProps['fulltextConfig']> = {
  driver: 'meilisearch',
  configured: true,
  envVars: {
    MEILISEARCH_HOST: { set: true, hint: '' },
    MEILISEARCH_API_KEY: { set: true, hint: '' },
  },
  optionalEnvVars: {
    MEILISEARCH_INDEX_PREFIX: { set: false, hint: '' },
    SEARCH_EXCLUDE_ENCRYPTED_FIELDS: { set: false, hint: '' },
  },
}

function textResponse(text: string, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  } as Response)
}

function jsonResponse(body: unknown, status = 200) {
  return textResponse(JSON.stringify(body), status)
}

function mockFetch(reindexBody: unknown) {
  const fetchMock = jest.fn((url: string, _init?: RequestInit) => {
    if (url === '/api/search/reindex') return jsonResponse(reindexBody)
    return jsonResponse({ logs: [], errors: [] })
  })
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fetchMock })
  return fetchMock
}

async function runFullReindex() {
  const onRefresh = jest.fn().mockResolvedValue(undefined)
  render(
    <I18nProvider locale="en" dict={{}}>
      <FulltextSearchSection
        fulltextConfig={fulltextConfig}
        fulltextConfigLoading={false}
        fulltextStats={null}
        fulltextReindexLock={null}
        loading={false}
        onStatsUpdate={jest.fn()}
        onRefresh={onRefresh}
      />
    </I18nProvider>,
  )
  fireEvent.click(screen.getByRole('tab', { name: 'Index Management' }))
  fireEvent.click(screen.getByRole('button', { name: 'Full Reindex' }))
  const confirmButtons = screen.getAllByRole('button', { name: 'Full Reindex' })
  fireEvent.click(confirmButtons[confirmButtons.length - 1])
  await waitFor(() => expect(flashMock).toHaveBeenCalled())
  return { onRefresh }
}

describe('FulltextSearchSection full reindex result', () => {
  beforeEach(() => {
    flashMock.mockReset()
  })

  it('flashes the localized route error instead of success when the reindex is not ok', async () => {
    mockFetch({
      ok: false,
      error: 'Reindex did not complete. Check the search activity log for details.',
      action: 'reindex',
      entityId: null,
      useQueue: true,
      result: {
        entitiesProcessed: 0,
        recordsIndexed: 0,
        jobsEnqueued: 0,
        errors: [{ entityId: 'all', error: 'Fulltext driver "algolia" cannot clear documents per entity (implement purge or listDocumentIds)' }],
      },
    })

    const { onRefresh } = await runFullReindex()

    expect(flashMock).toHaveBeenCalledTimes(1)
    expect(flashMock).toHaveBeenCalledWith('Reindex did not complete. Check the search activity log for details.', 'error')
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('falls back to the localized reindex error when ok is false without a message', async () => {
    mockFetch({ ok: false, action: 'reindex', entityId: null, result: { entitiesProcessed: 0, recordsIndexed: 0 } })

    await runFullReindex()

    expect(flashMock).toHaveBeenCalledWith('Failed to reindex', 'error')
  })

  it('flashes the localized reindex error when the server answers with a non-JSON failure', async () => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      value: jest.fn((url: string) => url === '/api/search/reindex'
        ? textResponse('<html>Internal Server Error</html>', 500)
        : jsonResponse({ logs: [], errors: [] })),
    })

    const { onRefresh } = await runFullReindex()

    expect(flashMock).toHaveBeenCalledWith('Failed to reindex', 'error')
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('flashes success when the reindex is ok', async () => {
    const fetchMock = mockFetch({ ok: true, action: 'reindex', entityId: null, result: { entitiesProcessed: 1, recordsIndexed: 3 } })

    const { onRefresh } = await runFullReindex()

    expect(flashMock).toHaveBeenCalledWith('Operation completed successfully: 3 documents indexed', 'success')
    expect(onRefresh).toHaveBeenCalled()
    const activityRequest = fetchMock.mock.calls.find(([url]) => url === '/api/query_index/status')
    expect(new Headers(activityRequest?.[1]?.headers).get('x-om-forbidden-redirect')).toBe('0')
  })

  it('flashes a localized queued-start toast instead of completed when jobs are enqueued (#9074)', async () => {
    mockFetch({
      ok: true,
      action: 'reindex',
      entityId: null,
      useQueue: true,
      result: { entitiesProcessed: 10, recordsIndexed: 677, jobsEnqueued: 12 },
    })

    render(
      <I18nProvider locale="pl" dict={polishTranslations}>
        <FulltextSearchSection
          fulltextConfig={fulltextConfig}
          fulltextConfigLoading={false}
          fulltextStats={null}
          fulltextReindexLock={null}
          loading={false}
          onStatsUpdate={jest.fn()}
          onRefresh={jest.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>,
    )

    fireEvent.click(screen.getByRole('tab', { name: polishTranslations['search.settings.tabs.indexManagement'] }))
    fireEvent.click(screen.getByRole('button', { name: polishTranslations['search.settings.fullReindexLabel'] }))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toBeTruthy()
    const confirmButtons = screen.getAllByRole('button', { name: polishTranslations['search.settings.fullReindexLabel'] })
    fireEvent.click(confirmButtons[confirmButtons.length - 1])

    await waitFor(() => expect(flashMock).toHaveBeenCalled())
    expect(flashMock).toHaveBeenCalledWith('Reindeksacja uruchomiona (zakolejkowano zadań: 12)', 'success')
    expect(flashMock.mock.calls[0]?.[0]).not.toContain('documents indexed')
  })

  it('renders the confirmation as an accessible dialog and closes on Escape (#9074)', async () => {
    mockFetch({ ok: true, action: 'reindex', entityId: null, result: { entitiesProcessed: 0, recordsIndexed: 0 } })

    render(
      <I18nProvider locale="en" dict={{}}>
        <FulltextSearchSection
          fulltextConfig={fulltextConfig}
          fulltextConfigLoading={false}
          fulltextStats={null}
          fulltextReindexLock={null}
          loading={false}
          onStatsUpdate={jest.fn()}
          onRefresh={jest.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Index Management' }))
    fireEvent.click(screen.getByRole('button', { name: 'Full Reindex' }))

    expect(screen.getByRole('dialog', { name: 'Full Reindex' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('confirms the reindex dialog on Cmd/Ctrl+Enter (#9074)', async () => {
    mockFetch({
      ok: true,
      action: 'reindex',
      entityId: null,
      useQueue: true,
      result: { entitiesProcessed: 1, recordsIndexed: 0, jobsEnqueued: 3 },
    })

    render(
      <I18nProvider locale="en" dict={{}}>
        <FulltextSearchSection
          fulltextConfig={fulltextConfig}
          fulltextConfigLoading={false}
          fulltextStats={null}
          fulltextReindexLock={null}
          loading={false}
          onStatsUpdate={jest.fn()}
          onRefresh={jest.fn().mockResolvedValue(undefined)}
        />
      </I18nProvider>,
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Index Management' }))
    fireEvent.click(screen.getByRole('button', { name: 'Full Reindex' }))

    const dialog = screen.getByRole('dialog', { name: 'Full Reindex' })
    fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(flashMock).toHaveBeenCalledWith('Reindex started (3 jobs queued)', 'success'))
  })
})

it('renders Polish environment help even when the API returns English hints', () => {
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: jest.fn(() => new Promise(() => undefined)),
  })
  render(
    <I18nProvider locale="pl" dict={polishTranslations}>
      <FulltextSearchSection
        fulltextConfig={{
          driver: null,
          configured: false,
          envVars: {
            MEILISEARCH_HOST: { set: false, hint: 'The URL of your Meilisearch server' },
            MEILISEARCH_API_KEY: { set: false, hint: 'API key for authentication with Meilisearch' },
          },
          optionalEnvVars: {
            MEILISEARCH_INDEX_PREFIX: { set: false, hint: 'Prefix for index names', default: 'om' },
            SEARCH_EXCLUDE_ENCRYPTED_FIELDS: { set: false, hint: 'Exclude encrypted fields', default: true },
          },
        }}
        fulltextConfigLoading={false}
        fulltextStats={null}
        fulltextReindexLock={null}
        loading={false}
        onStatsUpdate={jest.fn()}
        onRefresh={jest.fn().mockResolvedValue(undefined)}
      />
    </I18nProvider>,
  )

  for (const key of ['host', 'apiKey', 'indexPrefix', 'excludeEncrypted']) {
    expect(screen.getByText(polishTranslations[`search.settings.fulltext.hints.${key}` as keyof typeof polishTranslations])).toBeTruthy()
  }
  expect(screen.queryByText('API key for authentication with Meilisearch')).toBeNull()
})

it('renders non-stock provider capabilities and explains unavailable state on Index Management', async () => {
  const fetchMock = jest.fn(() => jsonResponse({ logs: [], errors: [] }))
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: fetchMock,
  })
  render(
    <I18nProvider locale="en" dict={{}}>
      <FulltextSearchSection
        fulltextConfig={{
          ...fulltextConfig,
          driver: 'open-mercato/azure-ai-search',
          activeDriver: {
            id: 'open-mercato/azure-ai-search',
            label: 'Azure AI Search',
            status: 'unavailable',
            reasonCode: 'timeout',
            capabilities: {
              supportsClearIndex: true,
              supportsRecreateIndex: false,
              supportsPurge: true,
              supportsIndexStats: false,
            },
          },
          selection: { source: 'explicit' },
          drivers: [{
            id: 'open-mercato/azure-ai-search',
            settings: [
              { name: 'OM_SEARCH_AZURE_ENDPOINT', set: true },
              { name: 'OM_SEARCH_AZURE_AUTH', set: true },
            ],
          }],
        }}
        fulltextConfigLoading={false}
        fulltextStats={null}
        fulltextReindexLock={null}
        loading={false}
        onStatsUpdate={jest.fn()}
        onRefresh={jest.fn().mockResolvedValue(undefined)}
      />
    </I18nProvider>,
  )

  await waitFor(() => expect(fetchMock).toHaveBeenCalled())
  expect(screen.getByText(/Azure AI Search/)).toBeTruthy()
  expect(screen.getByText('explicit')).toBeTruthy()
  expect(screen.getByText('OM_SEARCH_AZURE_ENDPOINT')).toBeTruthy()
  expect(screen.queryByText('MEILISEARCH_HOST')).toBeNull()

  fireEvent.click(screen.getByRole('tab', { name: 'Index Management' }))
  expect(screen.getByText('Provider unavailable')).toBeTruthy()
  expect(screen.getByText('timeout')).toBeTruthy()
  expect(screen.queryByText(/No index found/)).toBeNull()
  expect((screen.getByRole('button', { name: 'Clear Index' }) as HTMLButtonElement).disabled).toBe(true)
  expect((screen.getByRole('button', { name: 'Full Reindex' }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.queryByRole('button', { name: 'Recreate Index' })).toBeNull()
})

it('hides Full Reindex when the provider supports no maintenance operations', async () => {
  const fetchMock = jest.fn(() => jsonResponse({ logs: [], errors: [] }))
  Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fetchMock })
  render(
    <I18nProvider locale="en" dict={{}}>
      <FulltextSearchSection
        fulltextConfig={{
          ...fulltextConfig,
          driver: 'example/readonly',
          activeDriver: {
            id: 'example/readonly',
            label: 'Readonly Search',
            status: 'ready',
            reasonCode: null,
            capabilities: {
              supportsClearIndex: false,
              supportsRecreateIndex: false,
              supportsPurge: false,
              supportsIndexStats: false,
            },
          },
          selection: { source: 'explicit' },
          drivers: [{ id: 'example/readonly', settings: [] }],
        }}
        fulltextConfigLoading={false}
        fulltextStats={null}
        fulltextReindexLock={null}
        loading={false}
        onStatsUpdate={jest.fn()}
        onRefresh={jest.fn().mockResolvedValue(undefined)}
      />
    </I18nProvider>,
  )

  await waitFor(() => expect(fetchMock).toHaveBeenCalled())
  fireEvent.click(screen.getByRole('tab', { name: 'Index Management' }))
  expect(screen.queryByRole('button', { name: 'Full Reindex' })).toBeNull()
  expect(screen.queryByText(/No index found/)).toBeNull()
})
