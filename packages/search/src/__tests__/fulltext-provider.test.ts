import { z } from 'zod'
import { runDeferredShutdownHooks } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import { createContainer } from 'awilix'
import {
  defineFulltextProvider,
  FulltextProviderError,
  isFulltextProviderError,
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
    packageMetadata: { name: 'example-provider', version: '1.0.0', openMercato: { fulltextDriver: { contractVersion: 1, id, edition } } },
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

test('rejects reserved open-mercato/ namespace from third-party packages', async () => {
  const { registration } = fixture()
  const spoofed: FulltextProviderRegistration = {
    ...registration,
    packageMetadata: {
      name: 'third-party-search',
      version: '1.0.0',
      openMercato: { fulltextDriver: { contractVersion: 1, id: 'open-mercato/algolia', edition: 'oss' } },
    },
  }
  await expect(resolveFulltextProvider([spoofed], { FULLTEXT_DRIVER: 'open-mercato/algolia' })).rejects.toMatchObject({
    code: 'contract_mismatch',
  })
})

test('resolves declared legacyAliases and rejects alias collisions', async () => {
  const { registration, driver } = fixture()
  const aliased: FulltextProviderRegistration = {
    ...registration,
    packageMetadata: {
      ...registration.packageMetadata,
      openMercato: {
        fulltextDriver: { contractVersion: 1, id, edition: 'oss', legacyAliases: ['legacy-example'] },
      },
    },
  }
  const active = await resolveFulltextProvider([aliased], { FULLTEXT_DRIVER: 'legacy-example' })
  expect(active?.driver).toBe(driver)
  expect(active?.source).toBe('explicit')

  const colliding: FulltextProviderRegistration = {
    ...registration,
    packageMetadata: {
      name: 'other-provider',
      version: '1.0.0',
      openMercato: {
        fulltextDriver: { contractVersion: 1, id: 'other/provider', edition: 'oss', legacyAliases: ['legacy-example'] },
      },
    },
  }
  await expect(resolveFulltextProvider([aliased, colliding], { FULLTEXT_DRIVER: 'legacy-example' })).rejects.toMatchObject({
    code: 'contract_mismatch',
  })
})

test('rejects capability-to-method mismatch and invalid MEILISEARCH_REQUEST_TIMEOUT_MS values', async () => {
  const { registration } = fixture()
  const brokenCapabilities = { ...capabilities, supportsClearIndex: true }
  const brokenDef = defineFulltextProvider({
    contractVersion: 1,
    packageVersion: '1.0.0',
    id,
    edition: 'oss',
    label: 'Example',
    fields: ['EXAMPLE_API_KEY'],
    capabilities: brokenCapabilities,
    settingsSchema: z.strictObject({ apiKey: z.string().min(1) }),
    create: () => fixture().driver,
  })
  await expect(
    resolveFulltextProvider([{ ...registration, load: jest.fn().mockResolvedValue(brokenDef) }], { FULLTEXT_DRIVER: id }),
  ).rejects.toMatchObject({ code: 'contract_mismatch' })

  for (const badTimeout of ['0', '-5', 'abc', '10ms']) {
    await expect(
      resolveFulltextProvider([], { MEILISEARCH_HOST: 'http://localhost:7700', MEILISEARCH_REQUEST_TIMEOUT_MS: badTimeout }),
    ).rejects.toMatchObject({ code: 'invalid_settings' })
    await expect(
      resolveFulltextProvider([], { MEILISEARCH_HOST: 'http://localhost:7700', MEILISEARCH_TASK_TIMEOUT_MS: badTimeout }),
    ).rejects.toMatchObject({ code: 'invalid_settings' })
  }

  const validTaskTimeout = await resolveFulltextProvider([], {
    MEILISEARCH_HOST: 'http://localhost:7700',
    MEILISEARCH_REQUEST_TIMEOUT_MS: '15000',
    MEILISEARCH_TASK_TIMEOUT_MS: '600000',
  })
  expect(validTaskTimeout?.definition.id).toBe('open-mercato/meilisearch')
  expect(validTaskTimeout?.definition.fields).toContain('MEILISEARCH_TASK_TIMEOUT_MS')
})

test('isFulltextProviderError identifies branded and cross-realm errors', () => {
  expect(isFulltextProviderError(new FulltextProviderError('auth_failed', { retryable: false }))).toBe(true)
  expect(isFulltextProviderError({ name: 'FulltextProviderError', code: 'timeout', retryable: true })).toBe(true)
  expect(isFulltextProviderError(new Error('other'))).toBe(false)
})

test('FullTextSearchStrategy.bulkIndex resolves encryption maps once per unique entityId and rejects unsupported maintenance ops', async () => {
  const { driver } = fixture()
  const bulkIndex = jest.fn().mockResolvedValue(undefined)
  const encryptionMapResolver = jest.fn().mockResolvedValue([])
  const strategy = new FullTextSearchStrategy(
    { ...driver, bulkIndex },
    { encryptionMapResolver },
    capabilities,
  )
  await strategy.bulkIndex([
    { entityId: 'customers:person', recordId: '1', tenantId: 't1', organizationId: 'o1', fields: { name: 'A' } },
    { entityId: 'customers:person', recordId: '2', tenantId: 't1', organizationId: 'o1', fields: { name: 'B' } },
    { entityId: 'sales:order', recordId: '3', tenantId: 't1', organizationId: 'o1', fields: { name: 'C' } },
  ])
  expect(encryptionMapResolver).toHaveBeenCalledTimes(2)
  await expect(strategy.clearIndex('t1')).rejects.toMatchObject({ code: 'unsupported_operation' })
  await expect(strategy.recreateIndex('t1')).rejects.toMatchObject({ code: 'unsupported_operation' })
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

test('rejects reserved open-mercato/ namespace from third-party packages', async () => {
  const { registration } = fixture()
  const spoofed: FulltextProviderRegistration = {
    ...registration,
    packageMetadata: {
      name: 'third-party-search',
      version: '1.0.0',
      openMercato: { fulltextDriver: { contractVersion: 1, id: 'open-mercato/algolia', edition: 'oss' } },
    },
  }
  await expect(resolveFulltextProvider([spoofed], { FULLTEXT_DRIVER: 'open-mercato/algolia' })).rejects.toMatchObject({
    code: 'contract_mismatch',
  })
})

test('resolves declared legacyAliases and rejects alias collisions', async () => {
  const { registration, driver } = fixture()
  const aliased: FulltextProviderRegistration = {
    ...registration,
    packageMetadata: {
      ...registration.packageMetadata,
      openMercato: {
        fulltextDriver: { contractVersion: 1, id, edition: 'oss', legacyAliases: ['legacy-example'] },
      },
    },
  }
  const active = await resolveFulltextProvider([aliased], { FULLTEXT_DRIVER: 'legacy-example' })
  expect(active?.driver).toBe(driver)
  expect(active?.source).toBe('explicit')

  const colliding: FulltextProviderRegistration = {
    ...registration,
    packageMetadata: {
      name: 'other-provider',
      version: '1.0.0',
      openMercato: {
        fulltextDriver: { contractVersion: 1, id: 'other/provider', edition: 'oss', legacyAliases: ['legacy-example'] },
      },
    },
  }
  await expect(resolveFulltextProvider([aliased, colliding], { FULLTEXT_DRIVER: 'legacy-example' })).rejects.toMatchObject({
    code: 'contract_mismatch',
  })
})

test('rejects capability-to-method mismatch and invalid MEILISEARCH_REQUEST_TIMEOUT_MS values', async () => {
  const { registration } = fixture()
  const brokenCapabilities = { ...capabilities, supportsClearIndex: true }
  const brokenDef = defineFulltextProvider({
    contractVersion: 1,
    packageVersion: '1.0.0',
    id,
    edition: 'oss',
    label: 'Example',
    fields: ['EXAMPLE_API_KEY'],
    capabilities: brokenCapabilities,
    settingsSchema: z.strictObject({ apiKey: z.string().min(1) }),
    create: () => fixture().driver,
  })
  await expect(
    resolveFulltextProvider([{ ...registration, load: jest.fn().mockResolvedValue(brokenDef) }], { FULLTEXT_DRIVER: id }),
  ).rejects.toMatchObject({ code: 'contract_mismatch' })

  for (const badTimeout of ['0', '-5', 'abc', '10ms']) {
    await expect(
      resolveFulltextProvider([], { MEILISEARCH_HOST: 'http://localhost:7700', MEILISEARCH_REQUEST_TIMEOUT_MS: badTimeout }),
    ).rejects.toMatchObject({ code: 'invalid_settings' })
    await expect(
      resolveFulltextProvider([], { MEILISEARCH_HOST: 'http://localhost:7700', MEILISEARCH_TASK_TIMEOUT_MS: badTimeout }),
    ).rejects.toMatchObject({ code: 'invalid_settings' })
  }

  const validTaskTimeout = await resolveFulltextProvider([], {
    MEILISEARCH_HOST: 'http://localhost:7700',
    MEILISEARCH_REQUEST_TIMEOUT_MS: '15000',
    MEILISEARCH_TASK_TIMEOUT_MS: '600000',
  })
  expect(validTaskTimeout?.definition.id).toBe('open-mercato/meilisearch')
  expect(validTaskTimeout?.definition.fields).toContain('MEILISEARCH_TASK_TIMEOUT_MS')
})

test('isFulltextProviderError identifies branded and cross-realm errors', () => {
  expect(isFulltextProviderError(new FulltextProviderError('auth_failed', { retryable: false }))).toBe(true)
  expect(isFulltextProviderError({ name: 'FulltextProviderError', code: 'timeout', retryable: true })).toBe(true)
  expect(isFulltextProviderError(new Error('other'))).toBe(false)
})

test('FullTextSearchStrategy.bulkIndex resolves encryption maps once per unique entityId and rejects unsupported maintenance ops', async () => {
  const { driver } = fixture()
  const bulkIndex = jest.fn().mockResolvedValue(undefined)
  const encryptionMapResolver = jest.fn().mockResolvedValue([])
  const strategy = new FullTextSearchStrategy(
    { ...driver, bulkIndex },
    { encryptionMapResolver },
    capabilities,
  )
  await strategy.bulkIndex([
    { entityId: 'customers:person', recordId: '1', tenantId: 't1', organizationId: 'o1', fields: { name: 'A' } },
    { entityId: 'customers:person', recordId: '2', tenantId: 't1', organizationId: 'o1', fields: { name: 'B' } },
    { entityId: 'sales:order', recordId: '3', tenantId: 't1', organizationId: 'o1', fields: { name: 'C' } },
  ])
  expect(encryptionMapResolver).toHaveBeenCalledTimes(2)
  await expect(strategy.clearIndex('t1')).rejects.toMatchObject({ code: 'unsupported_operation' })
  await expect(strategy.recreateIndex('t1')).rejects.toMatchObject({ code: 'unsupported_operation' })
})

test('FullTextSearchStrategy strips deprecated badge from pre-upgrade indexed presenters', async () => {
  const { driver } = fixture()
  const legacyPresenter = {
    title: 'Legacy company',
    subtitle: 'Acme Corp',
    icon: 'building',
    badge: 'Company',
  } as unknown as NonNullable<Awaited<ReturnType<typeof driver.search>>[number]['presenter']>
  const search = jest.fn().mockResolvedValue([
    {
      entityId: 'customers:customer_company_profile',
      recordId: 'rec-1',
      score: 0.95,
      organizationId: 'o1',
      presenter: legacyPresenter,
      url: '/backend/customers/companies/rec-1',
    },
  ])
  const strategy = new FullTextSearchStrategy({ ...driver, search }, undefined, capabilities)
  const results = await strategy.search('Acme', { tenantId: 't1', organizationId: 'o1' })

  expect(results[0]?.presenter).toEqual({
    title: 'Legacy company',
    subtitle: 'Acme Corp',
    icon: 'building',
  })
  expect(Object.prototype.hasOwnProperty.call(results[0]?.presenter ?? {}, 'badge')).toBe(false)
})
