import { z } from 'zod'
import { runDeferredShutdownHooks } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import { createContainer } from 'awilix'
import {
  defineFulltextProvider,
  FulltextProviderError,
  initializeFulltextProviders,
  prepareFulltextProvider,
  prepareLegacyFulltextProvider,
  registerFulltextProviderLifecycle,
  resolveFulltextProvider,
  setFulltextProviderManifestLoader,
  type FulltextProviderRegistration,
} from '../fulltext/provider'
import { FullTextSearchStrategy } from '../strategies/fulltext.strategy'

const id = 'example/provider'
const capabilities = {
  supportsPurge: true,
  supportsClearIndex: false,
  supportsRecreateIndex: false,
  supportsListDocumentIds: false,
  supportsListDocumentIdsPage: true,
  supportsGetDocuments: false,
  supportsIndexStats: false,
  supportsEntityCounts: false,
  tenancyModes: ['per-tenant-index'] as const,
}

function fixture(edition: 'oss' | 'enterprise' = 'oss') {
  const close = jest.fn()
  const driver = {
    id,
    ensureReady: jest.fn(),
    isHealthy: jest.fn().mockResolvedValue(true),
    search: jest.fn(),
    index: jest.fn(),
    delete: jest.fn(),
    listDocumentIdsPage: jest.fn()
      .mockResolvedValueOnce({ ids: ['one'], nextCursor: 'second' })
      .mockResolvedValueOnce({ ids: [], nextCursor: 'third' })
      .mockResolvedValueOnce({ ids: ['two'], nextCursor: null }),
  }
  const definition = defineFulltextProvider({
    contractVersion: 1,
    packageVersion: '1.0.0',
    id,
    edition,
    label: 'Example',
    fields: ['EXAMPLE_API_KEY'],
    capabilities,
    settingsSchema: z.strictObject({ apiKey: z.string().min(1) }),
    create: () => driver,
    close,
  })
  const registration = {
    packageMetadata: { version: '1.0.0', openMercato: { fulltextDriver: { contractVersion: 1, id, edition } } },
    load: jest.fn().mockResolvedValue(definition),
    settings: jest.fn().mockReturnValue({ apiKey: 'secret' }),
  } satisfies FulltextProviderRegistration
  return { close, driver, registration }
}

test('rejects Enterprise metadata before loading code or reading settings', async () => {
  const { registration } = fixture('enterprise')
  await expect(resolveFulltextProvider([registration], { FULLTEXT_DRIVER: id })).rejects.toMatchObject({
    code: 'enterprise_required',
  })
  expect(registration.load).not.toHaveBeenCalled()
  expect(registration.settings).not.toHaveBeenCalled()
})

test('fails closed for unknown selection and duplicate registrations', async () => {
  const { registration } = fixture()
  await expect(resolveFulltextProvider([], { FULLTEXT_DRIVER: id, MEILISEARCH_HOST: 'http://localhost' }))
    .rejects.toMatchObject({ code: 'not_registered' })
  await expect(resolveFulltextProvider([registration, registration], { FULLTEXT_DRIVER: id }))
    .rejects.toMatchObject({ code: 'contract_mismatch' })
})

test('keeps implementation errors out of bootstrap diagnostics', async () => {
  const { registration } = fixture()
  registration.load.mockRejectedValue(new Error('Bearer private-token'))
  await expect(resolveFulltextProvider([registration], { FULLTEXT_DRIVER: id })).rejects.toEqual(
    new FulltextProviderError('unavailable', { retryable: true }),
  )
})

test('shares a health probe and disposes the selected driver with the container', async () => {
  const { registration, driver, close } = fixture()
  const active = await resolveFulltextProvider([registration], { FULLTEXT_DRIVER: id })
  if (!active) throw new Error('Expected a registered provider')
  const container = createContainer()
  registerFulltextProviderLifecycle(container, active)
  await Promise.all([active.probe(), active.probe()])
  expect(driver.isHealthy).toHaveBeenCalledTimes(1)
  await container.dispose()
  expect(close).toHaveBeenCalledWith(driver)
})

test('legacy DI shares one adapter and closes it at process shutdown', async () => {
  const { registration, close, driver } = fixture()
  const original = process.env.FULLTEXT_DRIVER
  process.env.FULLTEXT_DRIVER = id
  setFulltextProviderManifestLoader(async () => ({ fulltextProviders: [registration] }))
  try {
    const [first, second] = await Promise.all([prepareLegacyFulltextProvider(), prepareLegacyFulltextProvider()])
    expect(first?.driver).toBe(driver)
    expect(first).toBe(second)
    expect(registration.load).toHaveBeenCalledTimes(1)
    await runDeferredShutdownHooks()
    expect(close).toHaveBeenCalledWith(driver)
  } finally {
    setFulltextProviderManifestLoader(async () => ({ fulltextProviders: [] }))
    if (original === undefined) delete process.env.FULLTEXT_DRIVER
    else process.env.FULLTEXT_DRIVER = original
  }
})

test('purges only IDs from the scoped cursor stream, including pages without matching IDs', async () => {
  const { driver } = fixture()
  const strategy = new FullTextSearchStrategy(driver, undefined, capabilities)
  await strategy.purge('demo:item', 'tenant', 'org')
  expect(driver.listDocumentIdsPage.mock.calls.map((call) => call[2])).toEqual([
    { cursor: null, limit: 1000, organizationId: 'org' },
    { cursor: 'second', limit: 1000, organizationId: 'org' },
    { cursor: 'third', limit: 1000, organizationId: 'org' },
  ])
  expect(driver.delete.mock.calls).toEqual([['one', 'tenant'], ['two', 'tenant']])
})

test('ignores whitespace-only MEILISEARCH_HOST when FULLTEXT_DRIVER is unset', async () => {
  await expect(resolveFulltextProvider([], { MEILISEARCH_HOST: '   ' })).resolves.toBeNull()
})

test('initializeFulltextProviders validates registrations and hands off a single instance to prepareFulltextProvider', async () => {
  const { registration, driver, close } = fixture()
  await expect(initializeFulltextProviders([registration, registration], {})).rejects.toMatchObject({
    code: 'contract_mismatch',
  })

  const original = process.env.FULLTEXT_DRIVER
  process.env.FULLTEXT_DRIVER = id
  try {
    const initialized = await initializeFulltextProviders([registration])
    const adopted = await prepareFulltextProvider()
    expect(initialized?.driver).toBe(driver)
    expect(adopted).toBe(initialized)
    expect(registration.load).toHaveBeenCalledTimes(1)
    if (adopted) await adopted.definition.close?.(adopted.driver)
    expect(close).toHaveBeenCalledWith(driver)
  } finally {
    setFulltextProviderManifestLoader(async () => ({ fulltextProviders: [] }))
    if (original === undefined) delete process.env.FULLTEXT_DRIVER
    else process.env.FULLTEXT_DRIVER = original
  }
})
