import type {
  QueueDriverCapabilities,
  QueueDriverConsumerOptions,
  QueueDriverDefinition,
  QueueDriverRuntime,
  QueuePreparedRoute,
  QueueProviderRegistration,
} from '../driver'

const queueName = 'example-todos-bulk-complete'
const packageName = '@partner/example-queue'
const originalEnv = process.env
const hostKey = Symbol.for('@open-mercato/queue/driver-runtime/v1')
const timeoutMs = 2000

function select(queues: Record<string, unknown> = { [queueName]: { source: 'work' } }): void {
  process.env.QUEUE_STRATEGY = `npm:${packageName}`
  process.env.QUEUE_ROUTES = JSON.stringify({ baseline: 'local', queues })
}

function fixture(capabilityOverrides: Partial<QueueDriverCapabilities> = {}) {
  const capabilities = {
    maxPayloadBytes: 400, maxDelayMs: 0, leaseRenewal: false, abandonment: false,
    deadLetter: 'best-effort', statusMetrics: ['ready', 'delayed'],
    ...capabilityOverrides,
  } satisfies QueueDriverCapabilities
  const dispatch: { options?: QueueDriverConsumerOptions } = {}
  const publish = jest.fn<QueueDriverRuntime['publish']>().mockResolvedValue(undefined)
  const stopped = Promise.withResolvers<void>()
  const close = jest.fn(async () => stopped.resolve())
  const startConsumer = jest.fn<QueueDriverRuntime['startConsumer']>(async (_route, options) => {
    dispatch.options = options
    return { close, stopped: stopped.promise }
  })
  const status = jest.fn<NonNullable<QueueDriverRuntime['status']>>().mockResolvedValue({ ready: 0, unknown: 3 })
  const redrive = jest.fn<NonNullable<QueueDriverRuntime['redrive']>>().mockResolvedValue(1)
  const createDriver = jest.fn<QueueDriverDefinition['createDriver']>(() => ({ publish, startConsumer, status, redrive, close }))
  const prepareRoute = jest.fn<QueueDriverDefinition['prepareRoute']>(({ settings }) => {
    const config = settings as { source: string; dlq?: string }
    return {
      sourceIdentity: config.source,
      deadLetterIdentity: capabilities.deadLetter === 'none' ? undefined : config.dlq ?? `${config.source}-dlq`,
      settings,
      capabilities,
    }
  })
  const definition: QueueDriverDefinition = { contractVersion: 1, edition: 'oss', packageVersion: '1.0.0', prepareRoute, createDriver }
  const load = jest.fn(async () => definition)
  const registration: QueueProviderRegistration = {
    packageMetadata: {
      name: packageName, version: '1.0.0', openMercato: { queueDriver: { contractVersion: 1, edition: 'oss' } },
    },
    load,
  }
  return { registration, definition, createDriver, load, publish, startConsumer, status, redrive, dispatch, close }
}

function stockFixture() {
  const secretIdentity = 'backend-resource-sensitive-test'
  const createQueue = jest.fn()
  const probe = jest.fn()
  const resourceIdentity = jest.fn(async (name: string) => `${secretIdentity}:${name}`)
  const load = jest.fn(async () => ({
    contractVersion: 1, edition: 'oss', strategy: 'local', packageVersion: '0.11.0', createQueue, probe, resourceIdentity,
  }))
  const settings = jest.fn(() => ({ baseDir: '/queue' }))
  const packageMetadata = {
    name: '@open-mercato/queue-provider-local', version: '0.11.0',
    openMercato: { queueDriver: { contractVersion: 1, edition: 'oss' } },
  }
  return {
    registration: { packageMetadata, strategy: 'local', settings, load } satisfies QueueProviderRegistration,
    load, settings, resourceIdentity, secretIdentity,
  }
}

let host: typeof import('../driver-runtime')
beforeEach(async () => {
  jest.resetModules()
  Reflect.deleteProperty(globalThis, hostKey)
  process.env = { ...originalEnv }
  delete process.env.QUEUE_STRATEGY
  delete process.env.QUEUE_ROUTES
  delete process.env.OM_ENABLE_ENTERPRISE_MODULES
  host = await import('../driver-runtime')
})

afterAll(() => {
  process.env = originalEnv
  Reflect.deleteProperty(globalThis, hostKey)
})

test('retains defaults and treats npms and their route map as explicit opt-ins', () => {
  expect(host.resolveQueueSelection({})).toEqual({ mode: 'stock', baseline: 'local' })
  expect(host.resolveQueueSelection({ QUEUE_STRATEGY: 'obsolete' })).toEqual({ mode: 'stock', baseline: 'local' })
  expect(host.resolveQueueSelection({ QUEUE_STRATEGY: 'async' })).toEqual({ mode: 'stock', baseline: 'async' })
  for (const env of [
    { QUEUE_STRATEGY: 'npm:bad/name', QUEUE_ROUTES: '{}' },
    { QUEUE_STRATEGY: `npm:${packageName}` },
    { QUEUE_STRATEGY: `npm:${packageName}`, QUEUE_ROUTES: '{"baseline":"local","queues":{}}' },
    { QUEUE_STRATEGY: 'local', QUEUE_ROUTES: '{}' },
  ]) {
    expect(() => host.resolveQueueSelection(env)).toThrow(expect.objectContaining({ code: 'invalid_configuration' }))
  }
})

test('loads only the chosen stock provider once and preserves lazy registration across copies', async () => {
  const stock = stockFixture()
  const other = fixture()
  const manifest = jest.fn(async () => ({ queueProviders: [other.registration, stock.registration] }))
  host.setQueueProviderManifestLoader(manifest)
  const alternate = jest.fn()
  jest.resetModules()
  const copy = await import('../driver-runtime')
  copy.setQueueProviderManifestLoader(alternate)
  await Promise.all([host.ensureQueueProvidersInitialized(), copy.ensureQueueProvidersInitialized()])
  expect(manifest).toHaveBeenCalledTimes(1)
  expect(stock.load).toHaveBeenCalledTimes(1)
  expect(stock.settings).toHaveBeenCalledTimes(1)
  expect(other.load).not.toHaveBeenCalled()
  expect(alternate).not.toHaveBeenCalled()
  expect(copy.getRegisteredStockQueueProvider('local')?.settings).toEqual({ baseDir: '/queue' })
  expect(host.getRegisteredStockQueueProvider('local')).toBe(copy.getRegisteredStockQueueProvider('local'))
})

test('checks declared Enterprise edition before loading provider code', async () => {
  select()
  const runtime = fixture()
  const enterprise = {
    ...runtime.registration,
    packageMetadata: {
      name: packageName, version: '1.0.0', openMercato: { queueDriver: { contractVersion: 1, edition: 'enterprise' } },
    },
  }
  await expect(host.initializeQueueProviders([enterprise])).rejects.toMatchObject({ code: 'enterprise_required' })
  expect(runtime.load).not.toHaveBeenCalled()
})

test('rejects mutually aliased resources before constructing a client', async () => {
  select({ [queueName]: { source: 'first', dlq: 'alias' }, 'partner-work': { source: 'alias' } })
  const runtime = fixture()
  await expect(host.initializeQueueProviders([runtime.registration], { qualifications: { 'partner-work': {} } }))
    .rejects.toMatchObject({ code: 'invalid_route' })
  expect(runtime.createDriver).not.toHaveBeenCalled()
})

test('refuses reserved recovery and events queues before evaluating the selected provider', async () => {
  const reserved = 'example-todos-bulk-dispatch'
  select({ [reserved]: { source: 'invalid-recovery' } })
  const runtime = fixture()
  await expect(host.initializeQueueProviders([runtime.registration], { qualifications: { [reserved]: {} } }))
    .rejects.toMatchObject({ code: 'invalid_route' })
  expect(runtime.load).not.toHaveBeenCalled()
})

test('requires a matching runtime version and rejects mismatches before startup', async () => {
  select()
  const runtime = fixture()
  runtime.definition.packageVersion = '9.0.0'
  await expect(host.initializeQueueProviders([runtime.registration])).rejects.toMatchObject({ code: 'incompatible_driver' })
  expect(runtime.createDriver).not.toHaveBeenCalled()
})

test('refuses a best-effort provider for a queue requiring guaranteed dead-letter transfer', async () => {
  select({ 'partner-work': { source: 'work' } })
  const runtime = fixture()
  await expect(host.initializeQueueProviders([runtime.registration], { qualifications: { 'partner-work': { deadLetter: 'guaranteed' } } }))
    .rejects.toMatchObject({ code: 'incompatible_route' })
  expect(runtime.createDriver).not.toHaveBeenCalled()
})

test('reuses a single configuration and dispatches validated envelopes with bounded concurrency', async () => {
  select()
  const runtime = fixture()
  await Promise.all([host.initializeQueueProviders([runtime.registration]), host.initializeQueueProviders([runtime.registration])])
  expect(runtime.createDriver).toHaveBeenCalledTimes(1)
  const queue = host.createExternalQueueProducer<{ tenant: string; org: string }>(queueName)
  await expect(queue.enqueue({ tenant: 'test-tenant', org: 'test-org' }, { jobId: 'test-id' })).resolves.toBe('test-id')
  const [route, raw, options] = runtime.publish.mock.calls[0]
  expect((route as QueuePreparedRoute).sourceIdentity).toBe('work')
  expect(options.delayMs).toBe(0)
  expect(JSON.parse(raw)).toMatchObject({ id: 'test-id', queueName, version: 1 })
  const inProgress = Promise.withResolvers<void>()
  const handler = jest.fn(() => inProgress.promise)
  const consumer = await host.startExternalQueueWorker(queueName, handler, { concurrency: 1 })
  if (!consumer || !runtime.dispatch.options) throw new Error('[internal] Expected consumer fixture')
  const { deliver } = runtime.dispatch.options
  try {
    await expect(deliver('{broken', 1)).resolves.toBe('quarantine')
    await expect(deliver(raw.replace(queueName, 'foreign-queue'), 1)).resolves.toBe('quarantine')
    await expect(deliver(raw, 0)).resolves.toBe('quarantine')
    const active = deliver(raw, 2)
    await expect(deliver(raw, 2)).resolves.toBe('retry')
    inProgress.resolve()
    await expect(active).resolves.toBe('ack')
    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ id: 'test-id', payload: { tenant: 'test-tenant', org: 'test-org' } }), {
      queueName, jobId: 'test-id', attemptNumber: 2,
    })
    await expect(host.resolveExternalQueue('events')).resolves.toBeNull()
    await expect(host.getExternalQueueStatus(queueName)).resolves.toMatchObject({ metrics: { ready: 0, delayed: null } })
    await expect(host.redriveExternalQueue(queueName, 2)).resolves.toBe(1)
    const predicate = runtime.redrive.mock.calls[0][1].isRecoverable
    expect(predicate(raw)).toBe(true)
    expect(predicate(raw.replace(queueName, 'foreign-queue'))).toBe(false)
    process.env.QUEUE_STRATEGY = 'local'
    delete process.env.QUEUE_ROUTES
    await expect(host.resolveExternalQueue('events')).rejects.toMatchObject({ code: 'invalid_configuration' })
  } finally {
    await consumer.close({ signal: AbortSignal.timeout(timeoutMs) })
  }
})

test('rejects over-limit enqueue before publishing and redacts provider-controlled failures', async () => {
  select()
  const runtime = fixture({ maxPayloadBytes: 140 })
  await host.initializeQueueProviders([runtime.registration])
  const queue = host.createExternalQueueProducer(queueName)
  await expect(queue.enqueue('short', { delayMs: 1 })).rejects.toMatchObject({ code: 'unsupported_delay' })
  await expect(queue.enqueue('large'.repeat(100))).rejects.toMatchObject({ code: 'payload_too_large' })
  expect(runtime.publish).not.toHaveBeenCalled()
  const secret = 'broker-sensitive-test'
  runtime.publish.mockRejectedValueOnce(new Error(secret))
  await expect(queue.enqueue('short', { jobId: 'test-id' })).rejects.toMatchObject({
    code: 'publish_uncertain', message: expect.not.stringContaining(secret),
  })
})

it('fingerprints redacted stock recovery and npm bindings deterministically', async () => {
  select()
  const runtime = fixture()
  const stock = stockFixture()
  await host.initializeQueueProviders([runtime.registration, stock.registration])
  const first = await host.describeQueueRouting(['unlisted-queue'])
  const second = await host.describeQueueRouting(['unlisted-queue', queueName])
  expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/)
  expect(first).toEqual(second)
  expect(first.routes).toEqual(expect.arrayContaining([
    expect.objectContaining({ queueName, transport: packageName }),
    expect.objectContaining({ queueName: 'example-todos-bulk-dispatch', transport: '@open-mercato/queue-provider-local' }),
    expect.objectContaining({ queueName: 'unlisted-queue', transport: '@open-mercato/queue-provider-local' }),
  ]))
  expect(JSON.stringify(first)).not.toContain(stock.secretIdentity)
  expect(JSON.stringify(first)).not.toContain('\"/queue\"')
})

it('requires matching evidence from each producer and a ready worker before cutover', async () => {
  select()
  const runtime = fixture()
  const stock = stockFixture()
  await host.initializeQueueProviders([runtime.registration, stock.registration])
  const { fingerprint } = await host.describeQueueRouting()
  const producer = { id: 'web-1', role: 'producer' } as const
  const worker = { id: 'worker-1', role: 'worker' } as const
  const expectedProcesses = [producer, worker]
  const producerReport = { ...producer, fingerprint }
  const workerReport = { ...worker, fingerprint, ready: true }
  const check = (reports: Parameters<typeof host.assertQueueCutoverReady>[0]['reports']) =>
    host.assertQueueCutoverReady({ fingerprint, expectedProcesses, reports })
  expect(() => check([producerReport, workerReport])).not.toThrow()
  expect(() => check([producerReport])).toThrow(expect.objectContaining({ code: 'not_ready' }))
  expect(() => check([producerReport, { ...workerReport, ready: false }])).toThrow(expect.objectContaining({ code: 'not_ready' }))
  expect(() => check([producerReport, producerReport])).toThrow(expect.objectContaining({ code: 'not_ready' }))
  stock.resourceIdentity.mockImplementation(async (name) => name === 'example-todos-bulk-dispatch'
    ? 'different-recovery-storage'
    : `${stock.secretIdentity}:${name}`)
  const changed = await host.describeQueueRouting()
  expect(changed.fingerprint).not.toBe(fingerprint)
  expect(() => check([producerReport, { ...workerReport, fingerprint: changed.fingerprint }]))
    .toThrow(expect.objectContaining({ code: 'not_ready' }))
})
