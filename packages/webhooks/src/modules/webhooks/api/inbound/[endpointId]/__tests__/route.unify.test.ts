import { buildWebhookHeaders, verifyWebhookSignature, type WebhookSourceConfig } from '@open-mercato/shared/lib/webhooks'
import type { InboundDispatchJob } from '../../../../lib/inbound-dispatch'

const enqueueInboundDispatch = jest.fn(async (_job: InboundDispatchJob, _options?: { startLocalWorker?: boolean }) => 'job-1')
const ensureLocalInboundQueueWorkerStarted = jest.fn(async () => undefined)
const emitWebhooksEvent = jest.fn(async (..._args: unknown[]) => undefined)
const findWithDecryption = jest.fn()
const credentialsResolve = jest.fn(async (_integrationId: string, _scope: { tenantId: string; organizationId: string }) => ({ webhookSigningSecret: 'whsec' }))

const flush = jest.fn(async () => undefined)
type MockRecord = Record<string, unknown>
type MockEntityManager = {
  fork: () => MockEntityManager
  create: (entity: unknown, data: MockRecord) => MockRecord
  persist: (entity: MockRecord) => void
  flush: () => Promise<void>
  findOne: (entity: unknown, where: MockRecord) => Promise<MockRecord | null>
  transactional: <Result>(operation: (transaction: MockEntityManager) => Promise<Result>) => Promise<Result>
}

const records: MockRecord[] = []
let transactionOpen = false
const persist = jest.fn((entity: MockRecord) => {
  if (entity.endpointId && records.some((record) => (
    record.endpointId === entity.endpointId && record.messageId === entity.messageId
    && (record.tenantId ?? null) === (entity.tenantId ?? null)
    && (record.organizationId ?? null) === (entity.organizationId ?? null)
  ))) {
    throw { code: '23505' }
  }
  records.push(entity)
})
const em: MockEntityManager = {
  fork: () => em,
  create: (_entity: unknown, data: Record<string, unknown>) => ({ id: 'ing-1', ...data }),
  persist,
  flush,
  findOne: async (_entity, where) => (
    records.find((record) => Object.entries(where).every(([key, value]) => record[key] === value)) ?? null
  ),
  transactional: async (operation) => {
    const snapshot = structuredClone(records)
    transactionOpen = true
    try {
      const result = await operation(em)
      await flush()
      return result
    } catch (error) {
      records.splice(0, records.length, ...snapshot)
      throw error
    } finally {
      transactionOpen = false
    }
  },
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'integrationCredentialsService') return { resolve: credentialsResolve }
      throw new Error(`[internal] no mock for ${name}`)
    },
  }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
const mockIsWebhookIntegrationEnabled = jest.fn(async () => true)
const mockIsIntegrationIdEnabled = jest.fn(async () => true)

jest.mock('../../../../lib/integration-state', () => ({
  isWebhookIntegrationEnabled: (...args: unknown[]) => mockIsWebhookIntegrationEnabled(...args),
  isIntegrationIdEnabled: (...args: unknown[]) => mockIsIntegrationIdEnabled(...args),
  WEBHOOK_INTEGRATION_DISABLED_MESSAGE: 'Custom Webhooks integration is disabled',
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
  findOneWithDecryption: (manager: MockEntityManager, entity: unknown, where: MockRecord, _opts?: unknown, _scope?: unknown) =>
    manager.findOne(entity, where),
}))
const reportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
}))
jest.mock('../../../../events', () => ({
  emitWebhooksEvent: (...args: unknown[]) => emitWebhooksEvent(...args),
}))
jest.mock('../../../../lib/queue', () => ({
  enqueueInboundDispatch: (job: InboundDispatchJob, options?: { startLocalWorker?: boolean }) => enqueueInboundDispatch(job, options),
  ensureLocalInboundQueueWorkerStarted: () => ensureLocalInboundQueueWorkerStarted(),
}))

import { POST, openApi } from '../route'
import { clearWebhookSources, registerWebhookSource } from '../../../../lib/inbound-registry'

function makeSource(overrides: Partial<WebhookSourceConfig> = {}): WebhookSourceConfig {
  return {
    key: 'stripe',
    label: 'Stripe',
    verifier: async () => true,
    eventTypeExtractor: (body) => String((body as { type?: string }).type ?? ''),
    messageIdExtractor: (body) => String((body as { id?: string }).id ?? ''),
    ...overrides,
  }
}

function postTo(
  endpointId: string,
  body = '{"type":"payment_intent.succeeded","id":"evt_1"}',
  headers: Record<string, string> = {},
) {
  const request = new Request(`http://localhost/api/webhooks/inbound/${endpointId}`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...headers },
  })
  return POST(request, { params: Promise.resolve({ endpointId }) })
}

function signedSourceWebhook() {
  const body = '{"type":"payment_intent.succeeded","id":"evt_1"}'
  const secret = `whsec_${Buffer.from('inbound-receipt-test-secret').toString('base64')}`
  const headers = buildWebhookHeaders('evt_1', Math.floor(Date.now() / 1000), body, secret)
  const verifier = jest.fn(async (request: Parameters<WebhookSourceConfig['verifier']>[0]) => (
    verifyWebhookSignature(
      request.headers['webhook-id'],
      request.headers['webhook-timestamp'],
      request.body,
      request.headers['webhook-signature'],
      [secret],
    ).valid
  ))
  registerWebhookSource(makeSource({ verifier }))
  return { verifier, post: () => postTo('stripe', body, headers) }
}

beforeEach(() => {
  clearWebhookSources()
  records.length = 0
  transactionOpen = false
  enqueueInboundDispatch.mockReset()
  enqueueInboundDispatch.mockResolvedValue('job-1')
  ensureLocalInboundQueueWorkerStarted.mockReset()
  ensureLocalInboundQueueWorkerStarted.mockResolvedValue(undefined)
  emitWebhooksEvent.mockReset()
  emitWebhooksEvent.mockResolvedValue(undefined)
  persist.mockClear()
  flush.mockReset()
  flush.mockResolvedValue(undefined)
  findWithDecryption.mockReset()
  findWithDecryption.mockResolvedValue([{ organizationId: 'o1', tenantId: 't1', sourceKey: 'stripe', isActive: true }])
  credentialsResolve.mockReset()
  credentialsResolve.mockResolvedValue({ webhookSigningSecret: 'whsec' })
  mockIsWebhookIntegrationEnabled.mockReset()
  mockIsWebhookIntegrationEnabled.mockResolvedValue(true)
  mockIsIntegrationIdEnabled.mockReset()
  mockIsIntegrationIdEnabled.mockResolvedValue(true)
})

it('returns 404 when neither a source nor an adapter matches the segment', async () => {
  const res = await postTo('totally-unknown')
  expect(res.status).toBe(404)
})

it('accepts a valid source webhook: records ingestion, enqueues dispatch, emits received', async () => {
  registerWebhookSource(makeSource({ verifier: async () => true }))
  const res = await postTo('stripe')
  expect(res.status).toBe(200)
  await expect(res.json()).resolves.toEqual({ ok: true })
  expect(enqueueInboundDispatch).toHaveBeenCalledWith(
    expect.objectContaining({ ingestionId: expect.any(String), sourceKey: 'stripe', eventType: 'payment_intent.succeeded', tenantId: 't1', organizationId: 'o1' }),
    { startLocalWorker: false, jobId: 'webhook-receipt-ing-1-dispatch', timeoutMs: expect.any(Number) },
  )
  expect(emitWebhooksEvent).toHaveBeenCalledWith(
    'webhooks.inbound.received',
    expect.objectContaining({
      endpointId: 'stripe',
      sourceKey: 'stripe',
      ingestionId: expect.any(String),
      eventType: 'payment_intent.succeeded',
    }),
    { persistent: true, tenantId: 't1', organizationId: 'o1', enqueue: { jobId: expect.stringMatching(/^webhook-receipt-.+-received_event$/), timeoutMs: expect.any(Number) } },
  )
  // WHK-10: source deliveries must not publish raw decrypted payload onto the persistent event queue
  expect((emitWebhooksEvent.mock.calls[0]?.[1] as Record<string, unknown>)).not.toHaveProperty('payload')
})

it('rejects a stale source webhook before signature verification or persistence', async () => {
  const verifier = jest.fn(async () => true)
  registerWebhookSource(makeSource({ verifier }))

  const res = await postTo('stripe', undefined, { 'webhook-timestamp': '1' })

  expect(res.status).toBe(400)
  await expect(res.json()).resolves.toEqual({ error: 'Webhook timestamp is outside the allowed replay window' })
  expect(verifier).not.toHaveBeenCalled()
  expect(findWithDecryption).not.toHaveBeenCalled()
  expect(persist).not.toHaveBeenCalled()
  expect(flush).not.toHaveBeenCalled()
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
  expect(emitWebhooksEvent).not.toHaveBeenCalled()
})

describe('source replay window', () => {
  const nowSeconds = 1_800_000_000

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(nowSeconds * 1000)
    jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_WEBHOOKS_INBOUND_TIMESTAMP_TOLERANCE_SECONDS: '10',
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each([
    ['Unix seconds', nowSeconds - 20],
    ['decimal Unix seconds', String(nowSeconds)],
    ['a zoned ISO timestamp', new Date(nowSeconds * 1000).toISOString()],
    ['a date', new Date((nowSeconds + 20) * 1000)],
  ])('admits %s after verification and uses the source override', async (_format, timestamp) => {
    const verifier = jest.fn(async () => true)
    const timestampExtractor = jest.fn(() => timestamp)
    registerWebhookSource(makeSource({ verifier, timestampExtractor, toleranceSeconds: 20 }))

    const response = await postTo('stripe', undefined, { 'webhook-timestamp': 'custom-format' })

    expect(response.status).toBe(200)
    expect(verifier.mock.invocationCallOrder[0]).toBeLessThan(timestampExtractor.mock.invocationCallOrder[0]!)
    expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
    expect(emitWebhooksEvent).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['expired', nowSeconds - 11],
    ['too far ahead', nowSeconds + 11],
    ['missing', undefined],
    ['unqualified date', '2027-01-15T08:00:00'],
    ['non-date text', 'invalid'],
    ['fractional', nowSeconds + 0.1],
    ['invalid date', new Date(Number.NaN)],
  ])('rejects a %s timestamp before recording a delivery', async (_reason, timestamp) => {
    registerWebhookSource(makeSource({ timestampExtractor: () => timestamp }))

    const response = await postTo('stripe')

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'Webhook timestamp is outside the allowed replay window' })
    expect(persist).not.toHaveBeenCalled()
    expect(enqueueInboundDispatch).not.toHaveBeenCalled()
    expect(emitWebhooksEvent).not.toHaveBeenCalled()
  })

  it('uses the existing receiver tolerance when the source has no override', async () => {
    registerWebhookSource(makeSource({ timestampExtractor: () => nowSeconds - 10 }))

    expect((await postTo('stripe')).status).toBe(200)
    expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
  })

  it('rejects an invalid source tolerance before recording a delivery', async () => {
    registerWebhookSource(makeSource({ timestampExtractor: () => nowSeconds, toleranceSeconds: -1 }))

    expect((await postTo('stripe')).status).toBe(400)
    expect(persist).not.toHaveBeenCalled()
  })

  it('rejects a failed timestamp extractor before recording a delivery', async () => {
    registerWebhookSource(makeSource({
      timestampExtractor: () => { throw new Error('[internal] Invalid timestamp format') },
    }))

    expect((await postTo('stripe')).status).toBe(400)
    expect(persist).not.toHaveBeenCalled()
  })

  it('keeps signature failures separate from freshness failures', async () => {
    const timestampExtractor = jest.fn(() => nowSeconds)
    registerWebhookSource(makeSource({ verifier: async () => false, timestampExtractor }))

    expect((await postTo('stripe')).status).toBe(401)
    expect(timestampExtractor).not.toHaveBeenCalled()
    expect(persist).not.toHaveBeenCalled()
  })

  it('deduplicates authenticated deliveries without a source message ID', async () => {
    registerWebhookSource(makeSource({
      timestampExtractor: () => nowSeconds,
      messageIdExtractor: undefined,
    }))

    const first = await postTo('stripe')
    const second = await postTo('stripe')

    await expect(first.json()).resolves.toEqual({ ok: true })
    await expect(second.json()).resolves.toEqual({ ok: true, duplicate: true })
    expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
  })
})

it('rejects an oversized source webhook before verification or persistence', async () => {
  const verifier = jest.fn(async () => true)
  registerWebhookSource(makeSource({ verifier }))
  const request = new Request('http://localhost/api/webhooks/inbound/stripe', {
    method: 'POST',
    body: '{}',
    headers: {
      'content-length': String(1024 * 1024 + 1),
      'content-type': 'application/json',
    },
  })

  const response = await POST(request, { params: Promise.resolve({ endpointId: 'stripe' }) })

  expect(response.status).toBe(413)
  expect(verifier).not.toHaveBeenCalled()
  expect(findWithDecryption).not.toHaveBeenCalled()
  expect(persist).not.toHaveBeenCalled()
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
})

it('rejects with 401 when no candidate scope verifies', async () => {
  registerWebhookSource(makeSource({ verifier: async () => false }))
  const res = await postTo('stripe')
  expect(res.status).toBe(401)
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
})

it('returns duplicate for a historical receipt whose dispatch was already complete', async () => {
  registerWebhookSource(makeSource())
  ensureLocalInboundQueueWorkerStarted.mockRejectedValueOnce(new Error('[internal] Worker unavailable'))
  records.push({
    endpointId: 'stripe',
    messageId: 'evt_1',
    providerKey: 'stripe',
    tenantId: 't1',
    organizationId: 'o1',
    ingestionId: null,
    dispatchQueued: true,
    receivedEventPublished: true,
  })
  const res = await postTo('stripe')
  expect(res.status).toBe(200)
  await expect(res.json()).resolves.toEqual({ ok: true, duplicate: true })
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
  expect(emitWebhooksEvent).not.toHaveBeenCalled()
  expect(ensureLocalInboundQueueWorkerStarted).not.toHaveBeenCalled()
})

it('retries dispatch for the same signed source message after enqueue failure', async () => {
  const signed = signedSourceWebhook()
  enqueueInboundDispatch.mockRejectedValueOnce(new Error('[internal] Dispatch queue unavailable'))

  await expect(signed.post()).rejects.toThrow('Dispatch queue unavailable')

  expect(emitWebhooksEvent).not.toHaveBeenCalled()
  expect(records).toHaveLength(2)
  const pendingReceipt = structuredClone(records.find((record) => record.endpointId === 'stripe'))
  const ingestionId = enqueueInboundDispatch.mock.calls[0][0].ingestionId
  const response = await signed.post()

  await expect(response.json()).resolves.toEqual({ ok: true })
  expect(pendingReceipt).toEqual(expect.objectContaining({ dispatchQueued: false, receivedEventPublished: false }))
  expect(enqueueInboundDispatch).toHaveBeenCalledTimes(2)
  expect(enqueueInboundDispatch.mock.calls[1][0]).toEqual(expect.objectContaining({ ingestionId }))
  expect(emitWebhooksEvent).toHaveBeenCalledTimes(1)
  expect(signed.verifier).toHaveBeenCalledTimes(2)
  expect(records).toHaveLength(2)

  const duplicate = await signed.post()
  await expect(duplicate.json()).resolves.toEqual({ ok: true, duplicate: true })
  expect(enqueueInboundDispatch).toHaveBeenCalledTimes(2)
  expect(emitWebhooksEvent).toHaveBeenCalledTimes(1)
})

it('retries source publication without reenqueuing a dispatch that already succeeded', async () => {
  const signed = signedSourceWebhook()
  emitWebhooksEvent.mockRejectedValueOnce(new Error('[internal] Event queue unavailable'))

  await expect(signed.post()).rejects.toThrow('Event queue unavailable')

  const pendingReceipt = structuredClone(records.find((record) => record.endpointId === 'stripe'))
  const response = await signed.post()

  await expect(response.json()).resolves.toEqual({ ok: true })
  expect(pendingReceipt).toEqual(expect.objectContaining({ dispatchQueued: true, receivedEventPublished: false }))
  expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
  expect(emitWebhooksEvent).toHaveBeenCalledTimes(2)
  expect(emitWebhooksEvent.mock.calls[1]).toEqual([
    ...emitWebhooksEvent.mock.calls[0].slice(0, 2),
    { persistent: true, tenantId: 't1', organizationId: 'o1', enqueue: { jobId: 'webhook-receipt-ing-1-received_event', timeoutMs: expect.any(Number) } },
  ])
  expect(signed.verifier).toHaveBeenCalledTimes(2)
  expect(records).toHaveLength(2)

  const duplicate = await signed.post()
  await expect(duplicate.json()).resolves.toEqual({ ok: true, duplicate: true })
  expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
  expect(emitWebhooksEvent).toHaveBeenCalledTimes(2)
})

it('starts the local worker after the queued checkpoint commits and retries startup without reenqueuing', async () => {
  const signed = signedSourceWebhook()
  ensureLocalInboundQueueWorkerStarted.mockImplementationOnce(async () => {
    expect(transactionOpen).toBe(false)
    expect(records.find((record) => record.endpointId === 'stripe')).toEqual(expect.objectContaining({
      dispatchQueued: true,
      receivedEventPublished: false,
    }))
    throw new Error('[internal] Worker startup unavailable')
  })

  await expect(signed.post()).rejects.toThrow('Worker startup unavailable')

  expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
  expect(emitWebhooksEvent).not.toHaveBeenCalled()
  const response = await signed.post()

  await expect(response.json()).resolves.toEqual({ ok: true })
  expect(ensureLocalInboundQueueWorkerStarted).toHaveBeenCalledTimes(2)
  expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
  expect(emitWebhooksEvent).toHaveBeenCalledTimes(1)
  expect(records).toHaveLength(2)
})

it('rolls back receipt and ingestion together if initial persistence fails', async () => {
  const signed = signedSourceWebhook()
  flush.mockRejectedValueOnce(new Error('[internal] Intake transaction failed'))

  await expect(signed.post()).rejects.toThrow('Intake transaction failed')

  expect(records).toHaveLength(0)
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
  expect(emitWebhooksEvent).not.toHaveBeenCalled()

  const response = await signed.post()
  await expect(response.json()).resolves.toEqual({ ok: true })
  expect(records).toHaveLength(2)
  expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
})

it('accepts the same source message in another scope without completing its pending receipt', async () => {
  const signed = signedSourceWebhook()
  records.push({
    endpointId: 'stripe',
    messageId: 'evt_1',
    providerKey: 'stripe',
    tenantId: 'another-tenant',
    organizationId: 'another-org',
    ingestionId: 'another-ingestion',
    dispatchQueued: false,
    receivedEventPublished: false,
  })

  const response = await signed.post()
  await expect(response.json()).resolves.toEqual({ ok: true })

  expect(records).toHaveLength(3)
  expect(records[0]).toEqual(expect.objectContaining({ tenantId: 'another-tenant', dispatchQueued: false }))
  expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
  expect(emitWebhooksEvent).toHaveBeenCalledTimes(1)
  const duplicate = await signed.post()
  await expect(duplicate.json()).resolves.toEqual({ ok: true, duplicate: true })
  expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
  expect(emitWebhooksEvent).toHaveBeenCalledTimes(1)
})



it('does not retain a receipt transaction while enqueueing source dispatch (#7979)', async () => {
  const signed = signedSourceWebhook()
  enqueueInboundDispatch.mockImplementationOnce(async () => {
    expect(transactionOpen).toBe(false)
    return 'job-1'
  })

  await expect(signed.post()).resolves.toMatchObject({ status: 200 })
})

it('does not retain a receipt transaction while publishing the received event (#7979)', async () => {
  const signed = signedSourceWebhook()
  emitWebhooksEvent.mockImplementationOnce(async () => {
    expect(transactionOpen).toBe(false)
  })

  await expect(signed.post()).resolves.toMatchObject({ status: 200 })
})

it('persists the scope selected by each source delivery own credentials', async () => {
  const scopes = [
    { tenantId: 'tenant-1', organizationId: 'org-1' },
    { tenantId: 'tenant-1', organizationId: 'org-2' },
    { tenantId: 'tenant-2', organizationId: 'org-1' },
  ]
  findWithDecryption.mockResolvedValue(scopes.map((scope) => ({ ...scope, sourceKey: 'stripe', isActive: true })))
  credentialsResolve.mockImplementation(async (_integrationId: string, scope: { tenantId: string; organizationId: string }) => ({
    webhookSigningSecret: `${scope.tenantId}:${scope.organizationId}`,
  }))
  registerWebhookSource(makeSource({
    verifier: async (request, credentials) => request.headers['x-test-signature'] === credentials.webhookSigningSecret,
  }))

  for (const scope of scopes) {
    const response = await postTo('stripe', undefined, {
      'x-test-signature': `${scope.tenantId}:${scope.organizationId}`,
    })
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ endpointId: 'stripe', messageId: 'evt_1', ...scope }))
    expect(enqueueInboundDispatch).toHaveBeenLastCalledWith(
      expect.objectContaining(scope),
      expect.objectContaining({ startLocalWorker: false, jobId: expect.any(String), timeoutMs: expect.any(Number) }),
    )
  }
  expect(enqueueInboundDispatch).toHaveBeenCalledTimes(scopes.length)
})

class CredentialsUnavailableDouble extends Error {
  readonly code = 'CREDENTIALS_ENCRYPTION_UNAVAILABLE'
  constructor(readonly reason: string) {
    super('[internal] credentials cannot be opened')
  }
}

it('skips a config whose credentials no key opens, reports that tenant and verifies the others (D17)', async () => {
  reportError.mockReset()
  findWithDecryption.mockResolvedValue([
    { tenantId: 'tenant-1', organizationId: 'org-1', sourceKey: 'stripe', isActive: true },
    { tenantId: 'tenant-2', organizationId: 'org-2', sourceKey: 'stripe', isActive: true },
  ])
  credentialsResolve.mockImplementation(async (_integrationId: string, scope: { tenantId: string; organizationId: string }) => {
    if (scope.tenantId === 'tenant-1') throw new CredentialsUnavailableDouble('undecryptable')
    return { webhookSigningSecret: 'tenant-2-secret' }
  })
  const verifier = jest.fn(async (_request: unknown, credentials: Record<string, string>) => (
    credentials.webhookSigningSecret === 'tenant-2-secret'
  ))
  registerWebhookSource(makeSource({ verifier }))

  const response = await postTo('stripe')

  await expect(response.json()).resolves.toEqual({ ok: true })
  expect(verifier).toHaveBeenCalledTimes(1)
  expect(persist).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-2', organizationId: 'org-2' }))
  expect(reportError).toHaveBeenCalledWith(
    expect.any(CredentialsUnavailableDouble),
    expect.objectContaining({
      code: 'webhooks.inbound_credentials_unavailable',
      attributes: expect.objectContaining({ tenantId: 'tenant-1', reason: 'undecryptable' }),
    }),
  )
})

it('treats a config with unopenable credentials as not verified', async () => {
  credentialsResolve.mockRejectedValue(new CredentialsUnavailableDouble('undecryptable'))
  registerWebhookSource(makeSource({ verifier: async () => true }))

  const response = await postTo('stripe')

  expect(response.status).toBe(401)
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
})

it('answers a retryable 503 when no config verifies and one was skipped because its key is unavailable', async () => {
  credentialsResolve.mockRejectedValue(new CredentialsUnavailableDouble('no-dek'))
  registerWebhookSource(makeSource({ verifier: async () => true }))

  const response = await postTo('stripe')

  expect(response.status).toBe(503)
  expect(response.headers.get('Retry-After')).toBe('30')
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
})

it('documents the key-outage meaning of the 503 next to the disabled integration', () => {
  const unavailable = openApi.methods.POST?.errors?.find((entry) => entry.status === 503)

  expect(unavailable?.description).toContain('Webhook integration disabled')
  expect(unavailable?.description).toContain('temporarily unavailable')
  expect(unavailable?.description).toContain('Retry-After')
})

it('blocks source inbound webhooks with 503 when Custom Webhooks integration is disabled (WHK-02)', async () => {
  mockIsWebhookIntegrationEnabled.mockResolvedValueOnce(false)
  registerWebhookSource(makeSource({ verifier: async () => true }))

  const response = await postTo('stripe')

  expect(response.status).toBe(503)
  await expect(response.json()).resolves.toEqual({ error: 'Custom Webhooks integration is disabled' })
  expect(mockIsWebhookIntegrationEnabled).toHaveBeenCalledWith(em, { tenantId: 't1', organizationId: 'o1' })
  expect(persist).not.toHaveBeenCalled()
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
  expect(emitWebhooksEvent).not.toHaveBeenCalled()
})

it('blocks source inbound webhooks with 503 when the config integrationId is disabled (WHK-02)', async () => {
  findWithDecryption.mockResolvedValueOnce([
    { organizationId: 'o1', tenantId: 't1', sourceKey: 'stripe', integrationId: 'gateway_stripe', isActive: true },
  ])
  mockIsIntegrationIdEnabled.mockResolvedValueOnce(false)
  registerWebhookSource(makeSource({ verifier: async () => true }))

  const response = await postTo('stripe')

  expect(response.status).toBe(503)
  expect(mockIsIntegrationIdEnabled).toHaveBeenCalledWith(em, 'gateway_stripe', { tenantId: 't1', organizationId: 'o1' })
  expect(persist).not.toHaveBeenCalled()
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
})

it.each([null, {}, { webhookSigningSecret: '' }, { webhookSigningSecret: '   ' }])(
  'skips configs with missing or empty credentials %j without calling verifier (WHK-04)',
  async (emptyCredentials) => {
    credentialsResolve.mockResolvedValueOnce(emptyCredentials as unknown as { webhookSigningSecret: string })
    const verifier = jest.fn(async () => true)
    registerWebhookSource(makeSource({ verifier }))

    const response = await postTo('stripe')

    expect(response.status).toBe(401)
    expect(verifier).not.toHaveBeenCalled()
    expect(enqueueInboundDispatch).not.toHaveBeenCalled()
  },
)

it('narrows candidate configs using source.scopeExtractor when valid UUIDs are extracted (WHK-04)', async () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const organizationId = '22222222-2222-4222-8222-222222222222'
  findWithDecryption.mockResolvedValueOnce([{ organizationId, tenantId, sourceKey: 'stripe', isActive: true }])
  registerWebhookSource(makeSource({
    scopeExtractor: (_body, headers) => ({
      tenantId: headers['x-tenant-id'],
      organizationId: headers['x-org-id'],
    }),
  }))

  const response = await postTo('stripe', undefined, {
    'x-tenant-id': tenantId,
    'x-org-id': organizationId,
  })

  expect(response.status).toBe(200)
  expect(findWithDecryption).toHaveBeenCalledWith(
    em,
    expect.anything(),
    { sourceKey: 'stripe', isActive: true, tenantId, organizationId },
    { orderBy: { createdAt: 'ASC', id: 'ASC' }, limit: 50, disableIdentityMap: true },
  )
})

it('pages active configurations in stable order until the matching source credentials verify', async () => {
  const createdAt = new Date('2026-01-02T03:04:05.000Z')
  const page = Array.from({ length: 50 }, (_, index) => ({
    id: String(index), tenantId: 't1', organizationId: 'o-' + index, createdAt, sourceKey: 'stripe', isActive: true,
  }))
  findWithDecryption.mockResolvedValueOnce(page).mockResolvedValueOnce([{ ...page[0], organizationId: 'selected' }])
  credentialsResolve.mockImplementation(async (_id, scope) => ({ webhookSigningSecret: scope.organizationId }))
  registerWebhookSource(makeSource({ verifier: async (_request, credentials) => credentials.webhookSigningSecret === 'selected' }))
  const response = await postTo('stripe')
  expect(response.status).toBe(200)
  expect(findWithDecryption).toHaveBeenCalledTimes(2)
  expect(findWithDecryption.mock.calls[1][2]).toMatchObject({
    sourceKey: 'stripe', isActive: true,
    $or: [{ createdAt: { $gt: createdAt } }, { createdAt, id: { $gt: '49' } }],
  })
  expect(persist).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'selected' }))
})

it('rejects malformed non-UUID extracted scope with 401 before querying configs (WHK-04)', async () => {
  registerWebhookSource(makeSource({
    scopeExtractor: () => ({ tenantId: 'not-a-uuid' }),
  }))

  const response = await postTo('stripe')

  expect(response.status).toBe(401)
  expect(findWithDecryption).not.toHaveBeenCalled()
})

it('treats JSON array bodies as empty parsedBody and returns 400 when eventTypeExtractor throws (WHK-21)', async () => {
  const verifier = jest.fn(async (req: Parameters<WebhookSourceConfig['verifier']>[0]) => {
    expect(req.parsedBody).toEqual({})
    return true
  })
  registerWebhookSource(makeSource({
    verifier,
    eventTypeExtractor: () => { throw new Error('missing event type') },
  }))

  const response = await postTo('stripe', '[1, 2, 3]')

  expect(response.status).toBe(400)
  expect(verifier).toHaveBeenCalledTimes(1)
  expect(persist).not.toHaveBeenCalled()
})
