import type { EntityManager } from '@mikro-orm/postgresql'
import type { WebhookHandlerContext, WebhookHandlerPayload } from '@open-mercato/shared/lib/webhooks'

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()
const emitWebhooksEvent = jest.fn(async () => undefined)
const enqueueInboundDispatch = jest.fn(async () => 'recheck-job-1')
const reportError = jest.fn()
const loggerWarn = jest.fn()
const loggerError = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))
jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: (...args: unknown[]) => loggerWarn(...args),
    error: (...args: unknown[]) => loggerError(...args),
    child: () => mocked,
  }
  return { createLogger: () => mocked }
})
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
}))
jest.mock('../../events', () => ({
  emitWebhooksEvent: (...args: unknown[]) => emitWebhooksEvent(...args),
}))
jest.mock('../queue', () => ({
  enqueueInboundDispatch: (...args: unknown[]) => enqueueInboundDispatch(...args),
}))

import {
  buildInboundReclaimJobId,
  buildInboundRecheckJobId,
  DEFAULT_INBOUND_DISPATCH_LEASE_MS,
  INBOUND_DISPATCH_LEASE_ENV_VAR,
  MAX_INBOUND_DISPATCH_LEASE_MS,
  maybeReclaimStaleInboundIngestions,
  processInboundDispatchJob,
  reclaimStaleInboundIngestions,
  resetInboundDispatchReclaimThrottle,
  resolveInboundDispatchLeaseMs,
  type InboundDispatchJob,
} from '../inbound-dispatch'
import {
  clearWebhookHandlers,
  registerWebhookHandler,
} from '../inbound-registry'

type IngestionRow = {
  id: string
  sourceKey: string
  eventType: string
  status: string
  payload: Record<string, unknown>
  headers: Record<string, string> | null
  handlerCount: number
  handlerResults: unknown
  processedAt: Date | null
  durationMs: number | null
  errorMessage: string | null
  claimToken: string | null
  claimExpiresAt: Date | null
  tenantId: string
  organizationId: string
  updatedAt: Date
}

function makeIngestion(overrides: Partial<IngestionRow> = {}): IngestionRow {
  return {
    id: 'ing-1',
    sourceKey: 'stripe',
    eventType: 'payment_intent.succeeded',
    status: 'received',
    payload: { id: 'evt_1', type: 'payment_intent.succeeded' },
    headers: { 'stripe-signature': 'sig' },
    handlerCount: 0,
    handlerResults: null,
    processedAt: null,
    durationMs: null,
    errorMessage: null,
    claimToken: null,
    claimExpiresAt: null,
    tenantId: 't1',
    organizationId: 'o1',
    updatedAt: new Date('2026-12-22T12:00:00.000Z'),
    ...overrides,
  }
}

const job: InboundDispatchJob = {
  ingestionId: 'ing-1',
  sourceKey: 'stripe',
  eventType: 'payment_intent.succeeded',
  tenantId: 't1',
  organizationId: 'o1',
}

function makeEm(overrides: Partial<{
  nativeUpdate: jest.Mock
  findOne: jest.Mock
  find: jest.Mock
  flush: jest.Mock
}> = {}) {
  return {
    nativeUpdate: overrides.nativeUpdate ?? jest.fn(async () => 1),
    findOne: overrides.findOne ?? jest.fn(async () => null),
    find: overrides.find ?? jest.fn(async () => []),
    flush: overrides.flush ?? jest.fn(async () => undefined),
  }
}

const ctx: WebhookHandlerContext = { resolve: <T,>() => undefined as T }

beforeEach(() => {
  clearWebhookHandlers()
  resetInboundDispatchReclaimThrottle()
  findOneWithDecryption.mockReset()
  findWithDecryption.mockReset()
  emitWebhooksEvent.mockClear()
  enqueueInboundDispatch.mockClear()
  reportError.mockClear()
  loggerWarn.mockClear()
  loggerError.mockClear()
})

it('claims with scoped CAS, runs all matching handlers, and finalizes under the claim token', async () => {
  const ingestion = makeIngestion()
  const em = makeEm()
  const now = new Date('2026-12-22T12:00:00.000Z')
  findOneWithDecryption.mockResolvedValue(ingestion)
  const calls: string[] = []
  registerWebhookHandler({
    meta: { source: 'stripe', event: 'payment_intent.*', id: 'payments:a' },
    handler: async () => ({ default: async () => { calls.push('a') } }),
  })
  registerWebhookHandler({
    meta: { source: 'stripe', event: '*', id: 'audit:b' },
    handler: async () => ({ default: async () => { calls.push('b') } }),
  })

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx, { now: () => now })

  expect(calls.sort()).toEqual(['a', 'b'])
  expect(ingestion.status).toBe('processed')
  expect(ingestion.handlerCount).toBe(2)
  expect(ingestion.claimToken).toBeNull()
  expect(ingestion.claimExpiresAt).toBeNull()

  // 1st call: CAS claim; 2nd call: mid-loop checkpoint after handler 1; 3rd call: fenced completion
  expect(em.nativeUpdate).toHaveBeenCalledTimes(3)
  const [, claimWhere, claimData] = em.nativeUpdate.mock.calls[0] as [unknown, Record<string, unknown>, Record<string, unknown>]
  expect(claimWhere).toMatchObject({
    id: 'ing-1',
    tenantId: 't1',
    organizationId: 'o1',
  })
  expect(claimWhere.$or).toEqual([
    { status: 'received' },
    { status: 'failed' },
    { status: 'processing', claimExpiresAt: { $lte: now } },
    {
      status: 'processing',
      claimExpiresAt: null,
      updatedAt: { $lte: new Date(now.getTime() - DEFAULT_INBOUND_DISPATCH_LEASE_MS) },
    },
  ])
  expect(claimData).toMatchObject({
    status: 'processing',
    claimToken: expect.any(String),
    claimExpiresAt: new Date(now.getTime() + DEFAULT_INBOUND_DISPATCH_LEASE_MS),
    updatedAt: now,
  })
  const claimToken = claimData.claimToken as string

  expect(findOneWithDecryption).toHaveBeenCalledWith(
    em,
    expect.anything(),
    {
      id: 'ing-1',
      tenantId: 't1',
      organizationId: 'o1',
      claimToken,
    },
    { refresh: true },
    { tenantId: 't1', organizationId: 'o1' },
  )

  const [, finalWhere, finalData] = em.nativeUpdate.mock.calls[2] as [unknown, Record<string, unknown>, Record<string, unknown>]
  expect(finalWhere).toEqual({
    id: 'ing-1',
    tenantId: 't1',
    organizationId: 'o1',
    status: 'processing',
    claimToken,
  })
  expect(finalData).toMatchObject({
    status: 'processed',
    handlerCount: 2,
    errorMessage: null,
    claimToken: null,
    claimExpiresAt: null,
  })

  expect(emitWebhooksEvent).toHaveBeenCalledWith(
    'webhooks.inbound.processed',
    expect.objectContaining({ ingestionId: 'ing-1', handlerCount: 2, failedCount: 0 }),
  )
})

it('isolates a failing handler, marks failed, reports telemetry, and still runs the others', async () => {
  const ingestion = makeIngestion()
  const em = makeEm()
  findOneWithDecryption.mockResolvedValue(ingestion)
  const calls: string[] = []
  registerWebhookHandler({
    meta: { source: 'stripe', event: 'payment_intent.succeeded', id: 'payments:boom' },
    handler: async () => ({ default: async () => { throw new Error('handler exploded') } }),
  })
  registerWebhookHandler({
    meta: { source: 'stripe', event: '*', id: 'audit:ok' },
    handler: async () => ({ default: async () => { calls.push('ok') } }),
  })

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx)

  expect(calls).toEqual(['ok'])
  expect(ingestion.status).toBe('failed')
  expect(ingestion.errorMessage).toBe('1/2 handlers failed')
  expect(reportError).toHaveBeenCalledWith(
    expect.any(Error),
    expect.objectContaining({
      module: 'webhooks',
      code: 'webhooks.inbound_handler_failed',
      attributes: expect.objectContaining({ ingestionId: 'ing-1', handlerId: 'payments:boom' }),
    }),
  )
  expect(emitWebhooksEvent).toHaveBeenCalledWith(
    'webhooks.inbound.handler_failed',
    expect.objectContaining({ handlerId: 'payments:boom', errorMessage: 'handler exploded' }),
  )
})

it.each(['processed', 'duplicate'])('is idempotent when the ingestion is already %s', async (status) => {
  const em = makeEm({
    nativeUpdate: jest.fn(async () => 0),
  })
  findOneWithDecryption.mockResolvedValueOnce(makeIngestion({ status }))
  const handler = jest.fn(async () => ({ default: async () => undefined }))
  registerWebhookHandler({ meta: { source: 'stripe', event: '*', id: 'x' }, handler })

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx)

  expect(handler).not.toHaveBeenCalled()
  expect(em.findOne).not.toHaveBeenCalled()
  expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
  expect(findOneWithDecryption).toHaveBeenCalledWith(
    em,
    expect.anything(),
    { id: 'ing-1', tenantId: 't1', organizationId: 'o1' },
    { fields: ['id', 'status', 'claimExpiresAt', 'updatedAt'], refresh: true },
    { tenantId: 't1', organizationId: 'o1' },
  )
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
  expect(emitWebhooksEvent).not.toHaveBeenCalled()
})

it('returns early when the ingestion is missing in the verified scope', async () => {
  const em = makeEm({
    nativeUpdate: jest.fn(async () => 0),
  })
  findOneWithDecryption.mockResolvedValueOnce(null)

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx)

  expect(em.findOne).not.toHaveBeenCalled()
  expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
  expect(emitWebhooksEvent).not.toHaveBeenCalled()
})

it('does not double-dispatch an active unexpired processing lease and schedules one deduplicated recheck', async () => {
  const now = new Date('2026-12-22T12:00:00.000Z')
  const expiresAt = new Date(now.getTime() + 45_000)
  const em = makeEm({
    nativeUpdate: jest.fn(async () => 0),
  })
  findOneWithDecryption.mockResolvedValueOnce(makeIngestion({
    status: 'processing',
    claimToken: 'other-worker-token',
    claimExpiresAt: expiresAt,
  }))
  const handler = jest.fn(async () => ({ default: async () => undefined }))
  registerWebhookHandler({ meta: { source: 'stripe', event: '*', id: 'x' }, handler })

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx, { now: () => now })

  expect(handler).not.toHaveBeenCalled()
  expect(em.findOne).not.toHaveBeenCalled()
  expect(findOneWithDecryption).toHaveBeenCalledTimes(1)
  expect(emitWebhooksEvent).not.toHaveBeenCalled()
  expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
  expect(enqueueInboundDispatch).toHaveBeenCalledWith(job, {
    startLocalWorker: false,
    delayMs: 46_000,
    jobId: buildInboundRecheckJobId('ing-1', expiresAt.getTime()),
  })
})

it('honors a fresh legacy processing row without claimExpiresAt and schedules a recheck from updatedAt', async () => {
  const now = new Date('2026-12-22T12:00:30.000Z')
  const updatedAt = new Date('2026-12-22T12:00:00.000Z')
  const leaseMs = 60_000
  const em = makeEm({
    nativeUpdate: jest.fn(async () => 0),
  })
  findOneWithDecryption.mockResolvedValueOnce(makeIngestion({
    status: 'processing',
    claimToken: null,
    claimExpiresAt: null,
    updatedAt,
  }))
  const handler = jest.fn(async () => ({ default: async () => undefined }))
  registerWebhookHandler({ meta: { source: 'stripe', event: '*', id: 'x' }, handler })

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx, { leaseMs, now: () => now })

  expect(handler).not.toHaveBeenCalled()
  expect(em.findOne).not.toHaveBeenCalled()
  expect(enqueueInboundDispatch).toHaveBeenCalledWith(job, {
    startLocalWorker: false,
    delayMs: 31_000,
    jobId: buildInboundRecheckJobId('ing-1', updatedAt.getTime() + leaseMs),
  })
})

it('suppresses recheck enqueue when scheduleRecheck is false and propagates recheck errors otherwise', async () => {
  const now = new Date('2026-12-22T12:00:00.000Z')
  const active = makeIngestion({
    status: 'processing',
    claimExpiresAt: new Date(now.getTime() + 10_000),
  })
  const em = makeEm({
    nativeUpdate: jest.fn(async () => 0),
  })
  findOneWithDecryption.mockResolvedValue(active)

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx, {
    now: () => now,
    scheduleRecheck: false,
  })
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()

  enqueueInboundDispatch.mockRejectedValueOnce(new Error('queue unavailable'))
  await expect(
    processInboundDispatchJob(em as unknown as EntityManager, job, ctx, { now: () => now }),
  ).rejects.toThrow('queue unavailable')
})

it('retries CAS once when a lost claim becomes claimable between UPDATE and SELECT', async () => {
  const ingestion = makeIngestion({ status: 'received' })
  const em = makeEm({
    nativeUpdate: jest.fn()
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(1),
  })
  findOneWithDecryption
    .mockResolvedValueOnce(makeIngestion({ status: 'received' }))
    .mockResolvedValueOnce(ingestion)
  const calls: string[] = []
  registerWebhookHandler({
    meta: { source: 'stripe', event: '*', id: 'a' },
    handler: async () => ({ default: async () => { calls.push('a') } }),
  })

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx)

  expect(calls).toEqual(['a'])
  expect(em.findOne).not.toHaveBeenCalled()
  expect(em.nativeUpdate).toHaveBeenCalledTimes(3)
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
  expect(emitWebhooksEvent).toHaveBeenCalledWith('webhooks.inbound.processed', expect.anything())
})

it('stops running remaining handlers when the claim is lost at a mid-loop checkpoint', async () => {
  const ingestion = makeIngestion()
  const em = makeEm({
    nativeUpdate: jest.fn()
      .mockResolvedValueOnce(1) // claim succeeds
      .mockResolvedValueOnce(0), // checkpoint after handler 1 detects claim stolen
  })
  findOneWithDecryption.mockResolvedValue(ingestion)
  const calls: string[] = []
  registerWebhookHandler({
    meta: { source: 'stripe', event: '*', id: 'first:a' },
    handler: async () => ({ default: async () => { calls.push('a') } }),
  })
  registerWebhookHandler({
    meta: { source: 'stripe', event: '*', id: 'second:b' },
    handler: async () => ({ default: async () => { calls.push('b') } }),
  })

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx)

  expect(calls).toEqual(['a'])
  expect(em.nativeUpdate).toHaveBeenCalledTimes(2)
  expect(emitWebhooksEvent).not.toHaveBeenCalledWith('webhooks.inbound.processed', expect.anything())
})

it('does not emit processed when the fenced final completion update affects 0 rows', async () => {
  const ingestion = makeIngestion()
  const em = makeEm({
    nativeUpdate: jest.fn()
      .mockResolvedValueOnce(1) // claim succeeds
      .mockResolvedValueOnce(0), // finalization fenced out
  })
  findOneWithDecryption.mockResolvedValue(ingestion)
  registerWebhookHandler({
    meta: { source: 'stripe', event: '*', id: 'only:a' },
    handler: async () => ({ default: async () => undefined }),
  })

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx)

  expect(emitWebhooksEvent).not.toHaveBeenCalledWith('webhooks.inbound.processed', expect.anything())
})

it('releases its claim under the same token when an unexpected error occurs after claiming', async () => {
  const em = makeEm({
    nativeUpdate: jest.fn(async () => 1),
  })
  findOneWithDecryption.mockRejectedValueOnce(new Error('KMS unreachable'))

  await expect(processInboundDispatchJob(em as unknown as EntityManager, job, ctx)).rejects.toThrow('KMS unreachable')

  expect(em.nativeUpdate).toHaveBeenCalledTimes(2)
  const [, , claimData] = em.nativeUpdate.mock.calls[0] as [unknown, unknown, { claimToken: string }]
  const [, releaseWhere, releaseData] = em.nativeUpdate.mock.calls[1] as [unknown, Record<string, unknown>, Record<string, unknown>]
  expect(releaseWhere).toEqual({
    id: 'ing-1',
    tenantId: 't1',
    organizationId: 'o1',
    status: 'processing',
    claimToken: claimData.claimToken,
  })
  expect(releaseData).toMatchObject({
    status: 'received',
    claimToken: null,
    claimExpiresAt: null,
  })
})

it('reports telemetry and preserves the original error if claim release itself fails', async () => {
  const em = makeEm({
    nativeUpdate: jest.fn()
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error('db down during release')),
  })
  findOneWithDecryption.mockRejectedValueOnce(new Error('primary failure'))

  await expect(processInboundDispatchJob(em as unknown as EntityManager, job, ctx)).rejects.toThrow('primary failure')

  expect(reportError).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'db down during release' }),
    expect.objectContaining({
      module: 'webhooks',
      code: 'webhooks.inbound_dispatch_claim_release_failed',
    }),
  )
})

it('passes the handler the payload and headers from the ingestion, not from the job', async () => {
  const ingestion = makeIngestion({
    payload: { id: 'evt_from_row', type: 'payment_intent.succeeded' },
    headers: { 'stripe-signature': 'sig_from_row' },
  })
  const em = makeEm()
  findOneWithDecryption.mockResolvedValue(ingestion)
  const seen: WebhookHandlerPayload[] = []
  registerWebhookHandler({
    meta: { source: 'stripe', event: '*', id: 'audit:capture' },
    handler: async () => ({ default: async (payload: WebhookHandlerPayload) => { seen.push(payload) } }),
  })

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx)

  expect(seen).toHaveLength(1)
  expect(seen[0].data).toEqual({ id: 'evt_from_row', type: 'payment_intent.succeeded' })
  expect(seen[0].headers).toEqual({ 'stripe-signature': 'sig_from_row' })
})

it('re-runs only the handlers that did not already succeed when retried after a partial failure', async () => {
  const ingestion = makeIngestion({
    status: 'failed',
    handlerCount: 2,
    errorMessage: '1/2 handlers failed',
    handlerResults: [
      { handlerId: 'audit:ok', module: 'audit', status: 'success', durationMs: 3, startedAt: '2026-06-17T00:00:00.000Z' },
      { handlerId: 'payments:boom', module: 'payments', status: 'failed', errorMessage: 'handler exploded', durationMs: 1, startedAt: '2026-06-17T00:00:00.000Z' },
    ],
  })
  const em = makeEm()
  findOneWithDecryption.mockResolvedValue(ingestion)
  const calls: string[] = []
  registerWebhookHandler({
    meta: { source: 'stripe', event: '*', id: 'audit:ok' },
    handler: async () => ({ default: async () => { calls.push('audit:ok') } }),
  })
  registerWebhookHandler({
    meta: { source: 'stripe', event: 'payment_intent.succeeded', id: 'payments:boom' },
    handler: async () => ({ default: async () => { calls.push('payments:boom') } }),
  })

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx)

  expect(calls).toEqual(['payments:boom'])
  expect(ingestion.status).toBe('processed')
  expect(ingestion.errorMessage).toBeNull()
  expect(ingestion.handlerResults).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ handlerId: 'audit:ok', status: 'success' }),
      expect.objectContaining({ handlerId: 'payments:boom', status: 'success' }),
    ]),
  )
})

it('schedules a short fallback recheck when CAS retries are exhausted against a still-claimable row', async () => {
  const now = new Date('2026-12-22T12:00:00.000Z')
  const em = makeEm({
    nativeUpdate: jest.fn(async () => 0),
  })
  findOneWithDecryption.mockResolvedValue(makeIngestion({ status: 'received' }))

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx, { now: () => now })

  expect(em.findOne).not.toHaveBeenCalled()
  expect(em.nativeUpdate).toHaveBeenCalledTimes(2)
  expect(enqueueInboundDispatch).toHaveBeenCalledTimes(1)
  expect(enqueueInboundDispatch).toHaveBeenCalledWith(job, {
    startLocalWorker: false,
    delayMs: 1_000,
    jobId: buildInboundRecheckJobId('ing-1', now.getTime()),
  })

  enqueueInboundDispatch.mockClear()
  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx, {
    now: () => now,
    scheduleRecheck: false,
  })
  expect(enqueueInboundDispatch).not.toHaveBeenCalled()
})

it('caps lease duration and recheck delay within 32-bit timer bounds', async () => {
  const previousEnv = process.env[INBOUND_DISPATCH_LEASE_ENV_VAR]
  try {
    expect(resolveInboundDispatchLeaseMs(Number.MAX_SAFE_INTEGER)).toBe(MAX_INBOUND_DISPATCH_LEASE_MS)
    process.env[INBOUND_DISPATCH_LEASE_ENV_VAR] = '999999999999'
    expect(resolveInboundDispatchLeaseMs()).toBe(MAX_INBOUND_DISPATCH_LEASE_MS)
    process.env[INBOUND_DISPATCH_LEASE_ENV_VAR] = '50'
    expect(resolveInboundDispatchLeaseMs()).toBe(DEFAULT_INBOUND_DISPATCH_LEASE_MS)
  } finally {
    if (previousEnv === undefined) delete process.env[INBOUND_DISPATCH_LEASE_ENV_VAR]
    else process.env[INBOUND_DISPATCH_LEASE_ENV_VAR] = previousEnv
  }

  const now = new Date('2026-12-22T12:00:00.000Z')
  const farFutureExpiry = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000)
  const em = makeEm({
    nativeUpdate: jest.fn(async () => 0),
  })
  findOneWithDecryption.mockResolvedValueOnce(makeIngestion({
    status: 'processing',
    claimToken: 'active-token',
    claimExpiresAt: farFutureExpiry,
  }))

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx, { now: () => now })

  expect(em.findOne).not.toHaveBeenCalled()
  expect(enqueueInboundDispatch).toHaveBeenCalledWith(job, {
    startLocalWorker: false,
    delayMs: MAX_INBOUND_DISPATCH_LEASE_MS,
    jobId: buildInboundRecheckJobId('ing-1', farFutureExpiry.getTime()),
  })
})

it('skips mid-loop checkpoint update when all remaining handlers already succeeded', async () => {
  const ingestion = makeIngestion({
    status: 'failed',
    handlerCount: 2,
    handlerResults: [
      { handlerId: 'payments:first', module: 'payments', status: 'failed', errorMessage: 'boom', durationMs: 1, startedAt: '2026-12-22T12:00:00.000Z' },
      { handlerId: 'audit:second', module: 'audit', status: 'success', durationMs: 1, startedAt: '2026-12-22T12:00:00.000Z' },
    ],
  })
  const em = makeEm()
  findOneWithDecryption.mockResolvedValue(ingestion)
  const calls: string[] = []
  registerWebhookHandler({
    meta: { source: 'stripe', event: '*', id: 'payments:first' },
    handler: async () => ({ default: async () => { calls.push('first') } }),
  })
  registerWebhookHandler({
    meta: { source: 'stripe', event: '*', id: 'audit:second' },
    handler: async () => ({ default: async () => { calls.push('second') } }),
  })

  await processInboundDispatchJob(em as unknown as EntityManager, job, ctx)

  expect(calls).toEqual(['first'])
  // Only CAS claim + final completion (no redundant mid-loop checkpoint before skipped audit:second)
  expect(em.nativeUpdate).toHaveBeenCalledTimes(2)
  expect(ingestion.status).toBe('processed')
})

describe('reclaimStaleInboundIngestions & maybeReclaimStaleInboundIngestions', () => {
  it('enqueues scoped expired processing rows with deduplicated jobIds and isolates enqueue failures', async () => {
    const now = new Date('2026-12-22T12:10:00.000Z')
    const leaseMs = 60_000
    const row1 = makeIngestion({ id: 'ing-stale-1', status: 'processing' })
    const row2 = makeIngestion({ id: 'ing-stale-2', status: 'processing' })
    const em = makeEm()
    findWithDecryption.mockResolvedValueOnce([row1, row2])
    enqueueInboundDispatch
      .mockRejectedValueOnce(new Error('redis timeout'))
      .mockResolvedValueOnce('reclaim-ok')

    const result = await reclaimStaleInboundIngestions(em as unknown as EntityManager, {
      tenantId: 't1',
      organizationId: 'o1',
      sourceKey: 'stripe',
      limit: 10,
      leaseMs,
      now,
    })

    expect(result).toEqual({ scanned: 2, enqueued: 1, failed: 1 })
    expect(em.find).not.toHaveBeenCalled()
    expect(findWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      expect.objectContaining({
        tenantId: 't1',
        organizationId: 'o1',
        sourceKey: 'stripe',
        status: 'processing',
      }),
      expect.objectContaining({
        fields: ['id', 'sourceKey', 'eventType', 'tenantId', 'organizationId', 'claimExpiresAt', 'updatedAt'],
        orderBy: { updatedAt: 'ASC' },
        limit: 10,
        refresh: true,
      }),
      { tenantId: 't1', organizationId: 'o1' },
    )
    const bucket = Math.floor(now.getTime() / leaseMs)
    expect(enqueueInboundDispatch).toHaveBeenNthCalledWith(
      2,
      {
        ingestionId: 'ing-stale-2',
        sourceKey: 'stripe',
        eventType: 'payment_intent.succeeded',
        tenantId: 't1',
        organizationId: 'o1',
      },
      {
        startLocalWorker: false,
        jobId: buildInboundReclaimJobId('ing-stale-2', bucket),
      },
    )
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'redis timeout' }),
      expect.objectContaining({
        module: 'webhooks',
        code: 'webhooks.inbound_reclaim_enqueue_failed',
      }),
    )
  })

  it('throttles opportunistic reclaim per tenant/org/source scope and swallows sweep errors', async () => {
    const em = makeEm()
    findWithDecryption.mockResolvedValue([])
    const t0 = new Date('2026-12-22T12:00:00.000Z')
    const t1 = new Date('2026-12-22T12:00:30.000Z')
    const t2 = new Date('2026-12-22T12:01:05.000Z')

    await expect(maybeReclaimStaleInboundIngestions(em as unknown as EntityManager, {
      tenantId: 't1',
      organizationId: 'o1',
      sourceKey: 'stripe',
      now: t0,
    })).resolves.toEqual({ scanned: 0, enqueued: 0, failed: 0 })

    // Within throttle window -> skipped
    await expect(maybeReclaimStaleInboundIngestions(em as unknown as EntityManager, {
      tenantId: 't1',
      organizationId: 'o1',
      sourceKey: 'stripe',
      now: t1,
    })).resolves.toBeNull()
    expect(em.find).not.toHaveBeenCalled()
    expect(findWithDecryption).toHaveBeenCalledTimes(1)

    // Different scope is not throttled by t1/o1
    await expect(maybeReclaimStaleInboundIngestions(em as unknown as EntityManager, {
      tenantId: 't2',
      organizationId: 'o2',
      sourceKey: 'stripe',
      now: t1,
    })).resolves.toEqual({ scanned: 0, enqueued: 0, failed: 0 })
    expect(findWithDecryption).toHaveBeenCalledTimes(2)

    // After throttle window, sweep failure is reported and swallowed
    findWithDecryption.mockRejectedValueOnce(new Error('db sweep error'))
    await expect(maybeReclaimStaleInboundIngestions(em as unknown as EntityManager, {
      tenantId: 't1',
      organizationId: 'o1',
      sourceKey: 'stripe',
      now: t2,
    })).resolves.toBeNull()
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'db sweep error' }),
      expect.objectContaining({
        module: 'webhooks',
        code: 'webhooks.inbound_reclaim_sweep_failed',
      }),
    )
  })
})
