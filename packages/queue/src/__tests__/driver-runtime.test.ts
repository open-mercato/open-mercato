import type {
  QueueDriverCapabilities,
  QueueDriverConsumerOptions,
  QueueDriverDefinition,
  QueueDriverRuntime,
  QueuePreparedRoute,
  QueueProviderRegistration,
} from '../driver'
import type { TelemetryMetricPoint, TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), child: jest.fn() }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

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

function defaultProviderFixture() {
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

test('attributes the envelope to its tenant and lets jobs enqueued by the handler inherit it', async () => {
  select()
  const runtime = fixture()
  await host.initializeQueueProviders([runtime.registration])
  const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const queue = host.createExternalQueueProducer<Record<string, unknown>>(queueName)
  await queue.enqueue({ tenantId }, { jobId: 'parent' })
  const parentRaw = runtime.publish.mock.calls[0][1]
  expect(JSON.parse(parentRaw).metadata).toEqual({ _tenant: tenantId })
  const handler = jest.fn(async () => { await queue.enqueue({ followUp: true }, { jobId: 'child' }) })
  const consumer = await host.startExternalQueueWorker(queueName, handler, { concurrency: 1 })
  if (!consumer || !runtime.dispatch.options) throw new Error('[internal] Expected consumer fixture')
  try {
    await expect(runtime.dispatch.options.deliver(parentRaw, 1)).resolves.toBe('ack')
    expect(JSON.parse(runtime.publish.mock.calls[1][1])).toMatchObject({ id: 'child', metadata: { _tenant: tenantId } })
    await queue.enqueue({ runId: 'outside' }, { jobId: 'detached' })
    expect(JSON.parse(runtime.publish.mock.calls[2][1]).metadata).toBeUndefined()
  } finally {
    await consumer.close({ signal: AbortSignal.timeout(timeoutMs) })
  }
})

test('retains defaults and treats npms and their route map as explicit opt-ins', () => {
  expect(host.resolveQueueSelection({})).toEqual({ mode: 'baseline', baseline: 'local' })
  expect(host.resolveQueueSelection({ QUEUE_STRATEGY: 'obsolete' })).toEqual({ mode: 'baseline', baseline: 'local' })
  expect(host.resolveQueueSelection({ QUEUE_STRATEGY: 'async' })).toEqual({ mode: 'baseline', baseline: 'async' })
  for (const env of [
    { QUEUE_STRATEGY: 'npm:bad/name', QUEUE_ROUTES: '{}' },
    { QUEUE_STRATEGY: `npm:${packageName}` },
    { QUEUE_STRATEGY: `npm:${packageName}`, QUEUE_ROUTES: '{"baseline":"local","queues":{}}' },
    { QUEUE_STRATEGY: 'local', QUEUE_ROUTES: '{}' },
  ]) {
    expect(() => host.resolveQueueSelection(env)).toThrow(expect.objectContaining({ code: 'invalid_configuration' }))
  }
})

test('loads only the chosen default provider once and preserves lazy registration across copies', async () => {
  const defaultProvider = defaultProviderFixture()
  const other = fixture()
  const manifest = jest.fn(async () => ({ queueProviders: [other.registration, defaultProvider.registration] }))
  host.setQueueProviderManifestLoader(manifest)
  const alternate = jest.fn()
  jest.resetModules()
  const copy = await import('../driver-runtime')
  copy.setQueueProviderManifestLoader(alternate)
  await Promise.all([host.ensureQueueProvidersInitialized(), copy.ensureQueueProvidersInitialized()])
  expect(manifest).toHaveBeenCalledTimes(1)
  expect(defaultProvider.load).toHaveBeenCalledTimes(1)
  expect(defaultProvider.settings).toHaveBeenCalledTimes(1)
  expect(other.load).not.toHaveBeenCalled()
  expect(alternate).not.toHaveBeenCalled()
  expect(copy.getRegisteredDefaultQueueProvider('local')?.settings).toEqual({ baseDir: '/queue' })
  expect(host.getRegisteredDefaultQueueProvider('local')).toBe(copy.getRegisteredDefaultQueueProvider('local'))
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

test('refuses reserved recovery queues before evaluating the selected provider', async () => {
  const reserved = 'example-todos-bulk-dispatch'
  select({ [reserved]: { source: 'invalid-recovery' } })
  const runtime = fixture()
  await expect(host.initializeQueueProviders([runtime.registration], { qualifications: { [reserved]: {} } }))
    .rejects.toMatchObject({ code: 'invalid_route' })
  expect(runtime.load).not.toHaveBeenCalled()
})

test('qualifies events with guaranteed dead-letter requirement and rejects best-effort providers', async () => {
  select({ events: { source: 'events-work', dlq: 'events-dlq' } })
  const bestEffort = fixture()
  await expect(host.initializeQueueProviders([bestEffort.registration])).rejects.toMatchObject({
    code: 'incompatible_route',
  })
  expect(bestEffort.createDriver).not.toHaveBeenCalled()

  jest.resetModules()
  Reflect.deleteProperty(globalThis, hostKey)
  host = await import('../driver-runtime')
  const guaranteed = fixture({
    deadLetter: 'guaranteed',
    deadLetterRetentionMs: 604_800_000,
    statusMetrics: ['ready', 'deadLetterReady'],
  })
  await expect(host.initializeQueueProviders([guaranteed.registration])).resolves.toBeUndefined()
  await expect(host.resolveExternalQueue('events')).resolves.toMatchObject({
    queueName: 'events',
    packageName,
    capabilities: { deadLetter: 'guaranteed' },
  })
  const routing = await host.describeQueueRouting()
  expect(routing.routes.find((route) => route.queueName === 'events')).toMatchObject({
    queueName: 'events',
    transport: packageName,
  })
})

test('qualifies scheduler-execution with guaranteed dead-letter while keeping other scheduler-* queues reserved', async () => {
  select({ 'scheduler-test': { source: 'sched-test', dlq: 'sched-test-dlq' } })
  const blocked = fixture({ deadLetter: 'guaranteed', deadLetterRetentionMs: 604_800_000 })
  await expect(host.initializeQueueProviders([blocked.registration], { qualifications: { 'scheduler-test': {} } }))
    .rejects.toMatchObject({ code: 'invalid_route' })
  expect(blocked.load).not.toHaveBeenCalled()

  jest.resetModules()
  Reflect.deleteProperty(globalThis, hostKey)
  host = await import('../driver-runtime')
  select({ 'scheduler-custom': { source: 'sched-custom', dlq: 'sched-custom-dlq' } })
  const blockedPrefix = fixture({ deadLetter: 'guaranteed', deadLetterRetentionMs: 604_800_000 })
  await expect(host.initializeQueueProviders([blockedPrefix.registration], { qualifications: { 'scheduler-custom': {} } }))
    .rejects.toMatchObject({ code: 'invalid_route' })
  expect(blockedPrefix.load).not.toHaveBeenCalled()

  jest.resetModules()
  Reflect.deleteProperty(globalThis, hostKey)
  host = await import('../driver-runtime')
  select({ 'scheduler-execution': { source: 'sched-exec-work', dlq: 'sched-exec-dlt' } })
  const bestEffort = fixture()
  await expect(host.initializeQueueProviders([bestEffort.registration])).rejects.toMatchObject({
    code: 'incompatible_route',
  })

  jest.resetModules()
  Reflect.deleteProperty(globalThis, hostKey)
  host = await import('../driver-runtime')
  select({ 'scheduler-execution': { source: 'sched-exec-work', dlq: 'sched-exec-dlt' } })
  const guaranteed = fixture({
    deadLetter: 'guaranteed',
    deadLetterRetentionMs: 604_800_000,
    statusMetrics: ['ready', 'deadLetterReady'],
  })
  await expect(host.initializeQueueProviders([guaranteed.registration])).resolves.toBeUndefined()
  await expect(host.resolveExternalQueue('scheduler-execution')).resolves.toMatchObject({
    queueName: 'scheduler-execution',
    packageName,
    capabilities: { deadLetter: 'guaranteed' },
  })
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

test('logs one line per delivery outcome and reports the handler error without logging payloads', async () => {
  select()
  const runtime = fixture()
  await host.initializeQueueProviders([runtime.registration])
  const { createLogger } = await import('@open-mercato/shared/lib/logger')
  const logger = jest.mocked(createLogger('queue'))
  const { registerTelemetryRuntime } = await import('@open-mercato/shared/lib/telemetry/runtime')
  const reportError = jest.fn<TelemetryRuntime['reportError']>()
  const unregister = registerTelemetryRuntime({
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHttpDuration: () => undefined,
    reportError,
    shutdown: async () => undefined,
  })
  const secret = 'payload-sensitive-test'
  const queue = host.createExternalQueueProducer(queueName)
  await queue.enqueue({ secret }, { jobId: 'test-id' })
  const raw = runtime.publish.mock.calls[0][1]
  const inProgress = Promise.withResolvers<void>()
  const handler = jest.fn(() => inProgress.promise)
  const consumer = await host.startExternalQueueWorker(queueName, handler, { concurrency: 1 })
  if (!consumer || !runtime.dispatch.options) throw new Error('[internal] Expected consumer fixture')
  const { deliver } = runtime.dispatch.options
  const context = { queueName, packageName }
  try {
    await expect(deliver(`{${secret}`, 1)).resolves.toBe('quarantine')
    expect(logger.warn).toHaveBeenLastCalledWith('Job quarantined', {
      ...context, jobId: undefined, attemptNumber: 1, disposition: 'quarantine',
    })
    await expect(deliver(raw, 0)).resolves.toBe('quarantine')
    expect(logger.warn).toHaveBeenLastCalledWith('Job quarantined', {
      ...context, jobId: 'test-id', attemptNumber: 0, disposition: 'quarantine',
    })
    expect(logger.warn).toHaveBeenCalledTimes(2)

    const active = deliver(raw, 1)
    await expect(deliver(raw, 1)).resolves.toBe('retry')
    expect(logger.debug.mock.calls).toEqual([
      ['Job delivery refused', { ...context, jobId: 'test-id', attemptNumber: 1, disposition: 'retry' }],
    ])
    inProgress.resolve()
    await expect(active).resolves.toBe('ack')
    expect(logger.info.mock.calls).toEqual([
      ['Job completed', { ...context, jobId: 'test-id', attemptNumber: 1, disposition: 'ack' }],
    ])
    expect(logger.error).not.toHaveBeenCalled()
    expect(reportError).not.toHaveBeenCalled()

    const attached = 'attached-sensitive-test'
    class HandlerFailure extends Error {
      readonly parameters = [attached]
    }
    const cause = Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED', detail: attached })
    const failure = new HandlerFailure('handler failed', { cause })
    handler.mockRejectedValueOnce(failure)
    await expect(deliver(raw, 2)).resolves.toBe('retry')
    expect(logger.error.mock.calls).toEqual([
      ['Job failed', { ...context, jobId: 'test-id', attemptNumber: 2, disposition: 'retry', err: expect.any(Error) }],
    ])
    const logged = logger.error.mock.calls[0][1]?.err as Error
    expect(logged).toMatchObject({
      name: 'HandlerFailure',
      message: 'handler failed: connect refused',
      stack: `${failure.stack}\ncaused by: ${cause.stack}`,
      code: 'ECONNREFUSED',
    })
    expect(Object.keys(logged)).toEqual(['name', 'code'])
    expect(logged.cause).toBeUndefined()
    expect(reportError.mock.calls).toEqual([
      [failure, { module: 'queue', code: 'queue.external_job_failed', attributes: context }],
    ])
    expect(reportError.mock.calls[0][0]).toBe(failure)

    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(attached)

    const recorded = [logger.debug, logger.info, logger.warn, logger.error, reportError].flatMap((mock) => mock.mock.calls)
    expect(JSON.stringify(recorded)).not.toContain(secret)

    const unformattable: unknown = Object.create(null)
    handler.mockRejectedValueOnce(unformattable)
    reportError.mockImplementationOnce(() => { throw new Error('Telemetry unavailable') })
    await expect(deliver(raw, 3)).resolves.toBe('retry')
    expect(reportError.mock.lastCall?.[0]).toBe(unformattable)
    expect(logger.warn).toHaveBeenLastCalledWith('Job error reporting failed', {
      ...context, jobId: 'test-id', attemptNumber: 3,
    })
  } finally {
    unregister()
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

test('preserves enqueue and delay metadata when tenant attribution exceeds the byte limit', async () => {
  select()
  const jobId = 'test-id'
  const payload = { tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', text: 'ż' }
  const maxPayloadBytes = Buffer.byteLength(JSON.stringify({
    version: 1,
    queueName,
    id: jobId,
    createdAt: new Date().toISOString(),
    payload,
    availableAt: new Date().toISOString(),
  }))
  const runtime = fixture({ maxPayloadBytes, maxDelayMs: 1000 })
  await host.initializeQueueProviders([runtime.registration])

  await expect(host.createExternalQueueProducer(queueName).enqueue(payload, { jobId, delayMs: 100 })).resolves.toBe(jobId)

  const published = runtime.publish.mock.calls[0][1]
  expect(Buffer.byteLength(published)).toBe(maxPayloadBytes)
  expect(JSON.parse(published)).toMatchObject({ payload, availableAt: expect.any(String) })
  expect(JSON.parse(published).metadata).toBeUndefined()
})

test.each(['error', 'deadline'] as const)('reports redrive partial progress after a batch %s', async (failure) => {
  select()
  const runtime = fixture()
  await host.initializeQueueProviders([runtime.registration], { timeoutMs: 200 })
  const envelope = (id: string) => JSON.stringify({
    version: 1, queueName, id, createdAt: new Date().toISOString(), payload: 'private-test-payload',
  })
  const pending = Promise.withResolvers<number>()
  const started = Promise.withResolvers<void>()
  let acceptLate: (() => void) | undefined
  runtime.redrive.mockImplementationOnce(async (_route, { observeDelivery }) => {
    const first = observeDelivery?.(envelope('first-job'))
    first?.publishing('source')
    first?.accepted()
    first?.requestRemoval()
    first?.removalRequestCompleted()
    const invalid = observeDelivery?.('invalid')
    invalid?.publishing('quarantine')
    invalid?.accepted()
    invalid?.requestRemoval()
    const second = observeDelivery?.(envelope('second-job'))
    second?.publishing('source')
    acceptLate = () => second?.accepted()
    observeDelivery?.(envelope('pending-job'))
    started.resolve()
    if (failure === 'error') throw new Error('private-test-payload')
    return pending.promise
  })
  const result = host.redriveExternalQueue(queueName, 4).catch((error: unknown) => error)
  await started.promise
  const error = await result
  acceptLate?.()
  pending.resolve(2)
  expect(error).toMatchObject({
    code: failure === 'error' ? 'publish_uncertain' : 'timeout',
    progress: {
      observed: 4, acceptedTransfers: 1, acceptedQuarantineTransfers: 1,
      removalRequested: 2, removalRequestsCompleted: 1, uncertainPublications: 1,
      observedWithoutCompletedRemovalRequest: 3,
      deliveries: [
        { jobId: 'first-job', publication: 'accepted', removalRequest: 'completed' },
        { destination: 'quarantine', publication: 'accepted', removalRequest: 'outcome_unknown' },
        { jobId: 'second-job', publication: 'uncertain', removalRequest: 'not_requested' },
        { jobId: 'pending-job', publication: 'not_attempted', removalRequest: 'not_requested' },
      ],
    },
  })
  expect(JSON.stringify(error)).not.toContain('private-test-payload')
})

test('fences redrive removal after the elapsed deadline even if its timer has not run', async () => {
  select()
  const runtime = fixture()
  await host.initializeQueueProviders([runtime.registration], { timeoutMs: 200 })
  const elapsed = jest.spyOn(performance, 'now').mockReturnValue(0)
  runtime.redrive.mockImplementationOnce(async (_route, { observeDelivery }) => {
    const delivery = observeDelivery?.(JSON.stringify({
      version: 1, queueName, id: 'timeout-job', createdAt: new Date().toISOString(), payload: '',
    }))
    delivery?.publishing('source')
    elapsed.mockReturnValue(201)
    delivery?.accepted()
    delivery?.requestRemoval()
    return 1
  })
  try {
    await expect(host.redriveExternalQueue(queueName, 1)).rejects.toMatchObject({
      code: 'timeout',
      progress: {
        acceptedTransfers: 1, removalRequested: 0,
        deliveries: [{ jobId: 'timeout-job', publication: 'accepted', removalRequest: 'not_requested' }],
      },
    })
  } finally {
    elapsed.mockRestore()
  }
})

test.each([
  ['Azure', 49_152, 86_399_000],
  ['SQS', 256 * 1024, 900_000],
] as const)('%s records post-eligibility wait and preserves full-size envelopes', async (_provider, maxPayloadBytes, maxDelayMs) => {
  select()
  const runtime = fixture({ maxPayloadBytes, maxDelayMs, delayGranularityMs: 1000 })
  await host.initializeQueueProviders([runtime.registration])
  const { registerTelemetryRuntime } = await import('@open-mercato/shared/lib/telemetry/runtime')
  const recordMetric = jest.fn((_point: TelemetryMetricPoint) => undefined)
  const unregister = registerTelemetryRuntime({
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordMetric,
    recordHttpDuration: () => undefined,
    reportError: () => undefined,
    shutdown: async () => undefined,
  })
  const date = jest.spyOn(Date, 'now')
  const producer = host.createExternalQueueProducer(queueName)
  const consumer = await host.startExternalQueueWorker(queueName, async () => undefined, { concurrency: 1 })
  const start = Date.UTC(2026, 11, 14)
  const jobId = 'timed-job'
  const withTiming = Buffer.byteLength(JSON.stringify({
    version: 1, queueName, id: jobId, createdAt: new Date(start).toISOString(),
    payload: '', availableAt: new Date(start).toISOString(),
  }))
  const timingBytes = Buffer.byteLength(`,"availableAt":"${new Date(start).toISOString()}"`)
  const check = async (delayMs: number, congestionMs: number, size: number, wait: number | undefined) => {
    date.mockReturnValue(start)
    await expect(producer.enqueue('x'.repeat(size), { delayMs, jobId })).resolves.toBe(jobId)
    const encoded = runtime.publish.mock.lastCall?.[1] ?? ''
    expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(maxPayloadBytes)
    const readyAt = start + Math.ceil(delayMs / 1000) * 1000
    expect(JSON.parse(encoded).availableAt).toBe(wait === undefined ? undefined : new Date(readyAt).toISOString())
    date.mockReturnValue(readyAt + congestionMs)
    recordMetric.mockClear()
    await expect(runtime.dispatch.options?.deliver(encoded, 1)).resolves.toBe('ack')
    await expect(runtime.dispatch.options?.deliver(encoded, 2)).resolves.toBe('ack')
    const metrics = recordMetric.mock.calls.map(([point]) => point)
    expect(metrics.filter(({ name }) => name === 'om.queue.wait_time').map(({ value }) => value))
      .toEqual(wait === undefined ? [] : [wait])
    expect(metrics.filter(({ name }) => name === 'om.queue.job.duration')).toHaveLength(2)
  }
  try {
    const timingBoundary = maxPayloadBytes - withTiming
    await check(0, 3000, 0, 3)
    await check(1, 0, 0, 0)
    await check(1000, 3000, 0, 3)
    date.mockReturnValue(start + 1000)
    recordMetric.mockClear()
    await expect(runtime.dispatch.options?.deliver(JSON.stringify({
      version: 1, queueName, id: jobId, payload: '',
      createdAt: new Date(start).toISOString(), availableAt: new Date(start + 1).toISOString(),
    }), 1)).resolves.toBe('ack')
    expect(recordMetric).toHaveBeenCalledWith(expect.objectContaining({ name: 'om.queue.wait_time', value: 0 }))
    await check(maxDelayMs, 0, timingBoundary, 0)
    await check(maxDelayMs, 0, timingBoundary + 1, undefined)
    await check(maxDelayMs, 3000, timingBoundary + timingBytes, undefined)
    await expect(producer.enqueue('x'.repeat(timingBoundary + timingBytes + 1), { delayMs: 1, jobId }))
      .rejects.toMatchObject({ code: 'payload_too_large' })
    await expect(producer.enqueue('', { delayMs: maxDelayMs + 1, jobId }))
      .rejects.toMatchObject({ code: 'unsupported_delay' })
  } finally {
    date.mockRestore()
    unregister()
    await consumer?.close({ signal: AbortSignal.timeout(timeoutMs) })
  }
})

it('reports baseline mode while retaining the preview routing fingerprint', async () => {
  const defaultProvider = defaultProviderFixture()
  await host.initializeQueueProviders([defaultProvider.registration])

  const report = await host.describeQueueRouting(['custom-baseline'])

  expect(report.selection).toEqual({ mode: 'baseline', baseline: 'local' })
  expect(report.fingerprint).toBe('e81c2b6b31983287f814f74ed252a69fa70dc3fd394739947faa947baa36af89')
})

it('fingerprints redacted default recovery and npm bindings deterministically', async () => {
  select()
  const runtime = fixture()
  const defaultProvider = defaultProviderFixture()
  await host.initializeQueueProviders([runtime.registration, defaultProvider.registration])
  const first = await host.describeQueueRouting(['unlisted-queue'])
  const second = await host.describeQueueRouting(['unlisted-queue', queueName])
  expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/)
  expect(first).toEqual(second)
  expect(first.routes).toEqual(expect.arrayContaining([
    expect.objectContaining({ queueName, transport: packageName }),
    expect.objectContaining({ queueName: 'example-todos-bulk-dispatch', transport: '@open-mercato/queue-provider-local' }),
    expect.objectContaining({ queueName: 'unlisted-queue', transport: '@open-mercato/queue-provider-local' }),
  ]))
  expect(JSON.stringify(first)).not.toContain(defaultProvider.secretIdentity)
  expect(JSON.stringify(first)).not.toContain('\"/queue\"')
})

it('requires matching evidence from each producer and a ready worker before cutover', async () => {
  select()
  const runtime = fixture()
  const defaultProvider = defaultProviderFixture()
  await host.initializeQueueProviders([runtime.registration, defaultProvider.registration])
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
  defaultProvider.resourceIdentity.mockImplementation(async (name) => name === 'example-todos-bulk-dispatch'
    ? 'different-recovery-storage'
    : `${defaultProvider.secretIdentity}:${name}`)
  const changed = await host.describeQueueRouting()
  expect(changed.fingerprint).not.toBe(fingerprint)
  expect(() => check([producerReport, { ...workerReport, fingerprint: changed.fingerprint }]))
    .toThrow(expect.objectContaining({ code: 'not_ready' }))
})

function alternateDefaultProviderFixture(settingsThunk: () => ReturnType<NonNullable<Extract<QueueProviderRegistration, { strategy: 'async' }>['settings']>>) {
  const getJobCounts = jest.fn(async () => ({ waiting: 2, active: 0, completed: 7, failed: 0 }))
  const enqueue = jest.fn(async () => 'registered-job-id')
  const removeQueuedJobsByScope = jest.fn(async () => ({ removed: 1 }))
  const close = jest.fn(async () => undefined)
  const clear = jest.fn(async () => ({ removed: 2 }))
  const process = jest.fn(async () => ({ processed: 1, failed: 0 }))
  const createQueue = jest.fn(() => ({ getJobCounts, enqueue, removeQueuedJobsByScope, close, clear, process }))
  const descriptor = {
    edition: 'oss', contractVersion: 1, strategy: 'async', packageVersion: '0.11.0',
    createQueue, probe: jest.fn(), resourceIdentity: jest.fn(),
  }
  const load = jest.fn(async () => descriptor)
  const settings = jest.fn(settingsThunk)
  const registration = {
    packageMetadata: {
      name: '@open-mercato/queue-provider-bullmq', version: '0.11.0',
      openMercato: { queueDriver: { contractVersion: 1, edition: 'oss' } },
    },
    strategy: 'async', settings, load,
  } satisfies QueueProviderRegistration
  return { descriptor, registration, settings, load, createQueue, getJobCounts, enqueue, removeQueuedJobsByScope, close }
}

it('uses registered options for an explicitly selected alternate default queue before loading its descriptor', async () => {
  process.env.QUEUE_STRATEGY = 'local'
  delete process.env.QUEUE_REDIS_URL
  delete process.env.REDIS_URL
  const defaultProvider = alternateDefaultProviderFixture(() => ({ connection: { url: 'redis://registered:6379/2' }, attempts: 8, concurrency: 5 }))
  await host.initializeQueueProviders([defaultProvider.registration])
  expect(defaultProvider.settings).not.toHaveBeenCalled()
  expect(defaultProvider.load).not.toHaveBeenCalled()
  const { createQueue, getQueueRedisConnectionOptions } = await import('../factory')
  const handle = createQueue<number>('alternate-explicit', 'async', { concurrency: 3 })
  expect(handle).toMatchObject({ name: 'alternate-explicit', strategy: 'async' })
  expect(defaultProvider.settings).toHaveBeenCalledTimes(1)
  expect(getQueueRedisConnectionOptions()).toEqual({ url: 'redis://registered:6379/2' })
  await handle.close()
  expect(defaultProvider.load).not.toHaveBeenCalled()
  const [jobId, counts] = await Promise.all([handle.enqueue(7), handle.getJobCounts()])
  expect(jobId).toBe('registered-job-id')
  expect(counts).toEqual({ waiting: 2, active: 0, completed: 7, failed: 0 })
  expect(defaultProvider.load).toHaveBeenCalledTimes(1)
  expect(defaultProvider.createQueue).toHaveBeenCalledTimes(1)
  expect(defaultProvider.createQueue).toHaveBeenCalledWith('alternate-explicit', {
    connection: { url: 'redis://registered:6379/2' }, attempts: 8, concurrency: 3,
  })
  await expect(handle.removeQueuedJobsByScope?.({ tenantId: 'tenant-test' })).resolves.toEqual({ removed: 1 })
  expect(defaultProvider.removeQueuedJobsByScope).toHaveBeenCalledWith({ tenantId: 'tenant-test' })
  const overridden = createQueue('alternate-overridden', 'async', { connection: { host: 'override', port: 6380 } })
  expect(defaultProvider.createQueue).toHaveBeenLastCalledWith('alternate-overridden', {
    connection: { host: 'override', port: 6380 }, attempts: 8, concurrency: 5,
  })
  await handle.close()
  await overridden.close()
  expect(defaultProvider.close).toHaveBeenCalledTimes(2)
})

it('preserves introspection on a lazily loaded alternate default queue', async () => {
  process.env.QUEUE_STRATEGY = 'local'
  const defaultProvider = alternateDefaultProviderFixture(() => ({ connection: { host: 'redis' } }))
  const getRecentJobs = jest.fn(async () => [])
  const createFixtureQueue = defaultProvider.createQueue.getMockImplementation()!
  defaultProvider.createQueue.mockImplementationOnce(() => ({ ...createFixtureQueue(), getRecentJobs }))
  await host.initializeQueueProviders([defaultProvider.registration])
  const { createQueue } = await import('../factory')
  const { QueueIntrospectionUnavailableError } = await import('../introspection')
  const handle = createQueue('alternate-introspection', 'async')
  const getInFlightJobsSummary = handle.getInFlightJobsSummary!
  expect(defaultProvider.load).not.toHaveBeenCalled()

  await expect(handle.getRecentJobs?.({ id: 'target', limit: 1 })).resolves.toEqual([])
  expect(getRecentJobs).toHaveBeenCalledWith({ id: 'target', limit: 1 })
  expect(defaultProvider.load).toHaveBeenCalledTimes(1)
  expect(handle.getInFlightJobsSummary).toBeUndefined()
  await expect(getInFlightJobsSummary({ limit: 1 })).rejects.toBeInstanceOf(QueueIntrospectionUnavailableError)
  await handle.close()
})

it('rejects malformed registered options synchronously and never loads that descriptor', async () => {
  const defaultProvider = alternateDefaultProviderFixture(() => ({ connection: { host: 12 } }) as unknown as { connection: { host: string } })
  await host.initializeQueueProviders([defaultProvider.registration])
  const { createQueue } = await import('../factory')
  expect(() => createQueue('alternate-invalid', 'async')).toThrow(expect.objectContaining({ code: 'invalid_configuration' }))
  expect(() => createQueue('alternate-invalid', 'async')).toThrow(expect.objectContaining({ code: 'invalid_configuration' }))
  expect(defaultProvider.settings).toHaveBeenCalledTimes(1)
  expect(defaultProvider.load).not.toHaveBeenCalled()
})

it('preserves immediate Redis validation for an alternate queue using environment defaults', async () => {
  delete process.env.QUEUE_REDIS_URL
  delete process.env.REDIS_URL
  const defaultProvider = alternateDefaultProviderFixture(() => ({}))
  await host.initializeQueueProviders([defaultProvider.registration])
  const { createQueue } = await import('../factory')
  expect(() => createQueue('alternate-without-redis', 'async')).toThrow(/redis/i)
  expect(defaultProvider.load).not.toHaveBeenCalled()
})

it('closes an alternate queue while its descriptor is loading without starting a pending operation', async () => {
  const defaultProvider = alternateDefaultProviderFixture(() => ({ connection: { host: 'redis' } }))
  const loaded = Promise.withResolvers<typeof defaultProvider.descriptor>()
  defaultProvider.load.mockReturnValueOnce(loaded.promise)
  await host.initializeQueueProviders([defaultProvider.registration])
  const { createQueue } = await import('../factory')
  const handle = createQueue('alternate-close', 'async')
  const operation = expect(handle.enqueue({ tenantId: 'tenant-test' })).rejects.toMatchObject({ code: 'unavailable' })
  const closed = handle.close()
  loaded.resolve(defaultProvider.descriptor)
  await Promise.all([closed, operation])
  expect(defaultProvider.enqueue).not.toHaveBeenCalled()
  expect(defaultProvider.close).toHaveBeenCalledTimes(1)
})
