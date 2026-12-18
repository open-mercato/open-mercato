/**
 * Real-PostgreSQL race harness for the payment gateway status writers: the status poller
 * worker, the inbound webhook job and manual capture / cancel completion, each on its own
 * forked entity manager, racing on one `gateway_transactions` row. Deterministic cases gate the
 * provider call to force an interleaving; the jittered cases repeat each pairing and fail on any
 * lost update (status, metadata) or duplicate / stale status event.
 *
 * OM_PG_INTEGRATION=1 provisions a disposable PostgreSQL container in the core CI job.
 * Ordinary unit runs skip this suite. For a manual run, supply an empty throwaway loopback
 * database named with a race/test segment via OM_PAYMENT_GATEWAYS_RACE_DATABASE_URL:
 *
 *   docker run -d --rm --name om-pgw-race -e POSTGRES_PASSWORD=race -e POSTGRES_USER=race \
 *     -e POSTGRES_DB=race -p 55473:5432 postgres:16-alpine
 *   OM_PAYMENT_GATEWAYS_RACE_DATABASE_URL=postgres://race:race@127.0.0.1:55473/race \
 *     OM_PAYMENT_GATEWAYS_RACE_ROUNDS=200 OM_PAYMENT_GATEWAYS_RACE_PARALLEL=20 \
 *     yarn workspace @open-mercato/core jest gateway-service.status-race.pg
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { markQueueJobOrigin } from '@open-mercato/shared/lib/queue/dispatchOrigin'
import {
  registerGatewayAdapter,
  type GatewayAdapter,
  type UnifiedPaymentStatus,
} from '@open-mercato/shared/modules/payment_gateways/types'
import {
  GatewayPaymentOperation,
  GatewaySessionInitialization,
  GatewayTransaction,
  WebhookProcessedEvent,
} from '../../data/entities'
import { createPaymentGatewayService } from '../gateway-service'
import { processPaymentGatewayWebhookJob } from '../webhook-processor'
import handleStatusPoll from '../../workers/status-poller'
import handleWebhookJob from '../../workers/webhook-processor'

const MANUAL_DATABASE_URL = process.env.OM_PAYMENT_GATEWAYS_RACE_DATABASE_URL ?? ''
const ROUNDS = Number(process.env.OM_PAYMENT_GATEWAYS_RACE_ROUNDS ?? '50')
const PARALLEL = Number(process.env.OM_PAYMENT_GATEWAYS_RACE_PARALLEL ?? '10')
const POOL_MAX = Number(process.env.OM_PAYMENT_GATEWAYS_RACE_POOL_MAX ?? '10')
const PROVIDER_KEY = 'race-provider'
const TENANT_ID = '00000000-0000-4000-8000-0000000000aa'

const describeWithDatabase = process.env.OM_PG_INTEGRATION === '1' || MANUAL_DATABASE_URL ? describe : describe.skip

type ProviderSession = {
  pollStatus: UnifiedPaymentStatus
  pollGate: Promise<void> | null
  onPollStarted: (() => void) | null
  maxDelayMs: number
  captureAmount: number | null
  captureGate: Promise<void> | null
  onCaptureStarted: (() => void) | null
  onCaptureReturned: (() => void) | null
  captureKeys: string[]
  refundKeys: string[]
}

type EmittedEvent = { id: string; transactionId: string }

const sessions = new Map<string, ProviderSession>()
const emitted: EmittedEvent[] = []

function delay(maxMs: number): Promise<void> {
  if (maxMs <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * maxMs)))
}

function readSession(sessionId: string): ProviderSession {
  const session = sessions.get(sessionId)
  if (!session) throw new Error(`[internal] unknown race session ${sessionId}`)
  return session
}

const raceAdapter: GatewayAdapter = {
  providerKey: PROVIDER_KEY,
  async createSession() {
    throw new Error('[internal] not used')
  },
  async capture(input) {
    const session = readSession(input.sessionId)
    session.captureKeys.push(input.idempotencyKey ?? '')
    session.onCaptureStarted?.()
    if (session.captureGate) await session.captureGate
    await delay(session.maxDelayMs)
    session.onCaptureReturned?.()
    return {
      status: 'captured',
      capturedAmount: session.captureAmount ?? input.amount ?? 100,
      providerData: { captureMarker: input.sessionId },
    }
  },
  async refund(input) {
    const session = readSession(input.sessionId)
    session.refundKeys.push(input.idempotencyKey ?? '')
    await delay(session.maxDelayMs)
    return { status: 'refunded', refundId: `re_${input.sessionId}`, refundedAmount: input.amount ?? 0 }
  },
  async cancel(input) {
    await delay(readSession(input.sessionId).maxDelayMs)
    return { status: 'cancelled' }
  },
  async getStatus(input) {
    const session = readSession(input.sessionId)
    session.onPollStarted?.()
    if (session.pollGate) await session.pollGate
    await delay(session.maxDelayMs)
    return {
      status: session.pollStatus,
      amount: 100,
      amountReceived: 0,
      currencyCode: 'USD',
      providerData: { pollMarker: true },
    }
  },
  async verifyWebhook() {
    throw new Error('[internal] not used')
  },
  mapStatus(providerStatus) {
    return providerStatus as UnifiedPaymentStatus
  },
}

const integrationCredentialsService = { resolve: async () => ({}) }
const integrationLogService = {
  write: async () => undefined,
  scoped: () => ({ info: async () => undefined, warn: async () => undefined, error: async () => undefined }),
}

let orm: MikroORM
let postgres: StartedTestContainer | undefined

function validateManualDatabaseUrl(value: string): string {
  const url = new URL(value)
  const database = url.pathname.slice(1)
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || url.search
    || !/^[a-z][a-z0-9_-]*$/i.test(database)
    || !/(?:^|[_-])(?:race|test)(?:[_-]|$)/i.test(database)
  ) {
    throw new Error('[internal] race database must be an empty throwaway loopback PostgreSQL database with a race/test name and no URL query')
  }
  return value
}

function buildService(em: EntityManager) {
  return createPaymentGatewayService({
    em,
    integrationCredentialsService: integrationCredentialsService as never,
    integrationLogService: integrationLogService as never,
  })
}

async function runPoller(organizationId: string): Promise<void> {
  const em = orm.em.fork() as unknown as EntityManager
  const service = buildService(em)
  await handleStatusPoll(
    { id: randomUUID(), payload: { scope: { organizationId, tenantId: TENANT_ID, providerKey: PROVIDER_KEY } } } as never,
    {
      resolve: <T,>(name: string): T => {
        if (name === 'paymentGatewayService') return service as T
        if (name === 'integrationLogService') return integrationLogService as T
        throw new Error(`[internal] unexpected resolve ${name}`)
      },
    } as never,
  )
}

async function deliverWebhook(
  transaction: { id: string; organizationId: string },
  status: UnifiedPaymentStatus,
  marker: string,
  idempotencyKey: string = randomUUID(),
): Promise<void> {
  const em = orm.em.fork() as unknown as EntityManager
  const service = buildService(em)
  await processPaymentGatewayWebhookJob(
    { em, paymentGatewayService: service, integrationLogService: integrationLogService as never },
    markQueueJobOrigin({
      providerKey: PROVIDER_KEY,
      transactionId: transaction.id,
      scope: { organizationId: transaction.organizationId, tenantId: TENANT_ID },
      event: {
        eventType: `race.${status}`,
        eventId: idempotencyKey,
        idempotencyKey,
        timestamp: new Date(),
        data: { status, [marker]: true },
      },
    }, 'inbound-webhook'),
  )
}

type PaymentGatewayServiceUnderTest = ReturnType<typeof buildService>

async function deliverWebhookVia(
  mode: 'sync' | 'async',
  transaction: { id: string; organizationId: string },
  status: UnifiedPaymentStatus,
  idempotencyKey: string,
  overrides: {
    mutateEm?: (em: EntityManager) => void
    mutateService?: (service: PaymentGatewayServiceUnderTest) => PaymentGatewayServiceUnderTest
  } = {},
): Promise<void> {
  const em = orm.em.fork() as unknown as EntityManager
  overrides.mutateEm?.(em)
  const realService = buildService(orm.em.fork() as unknown as EntityManager)
  const service = overrides.mutateService ? overrides.mutateService(realService) : realService
  const payload = markQueueJobOrigin({
    providerKey: PROVIDER_KEY,
    transactionId: transaction.id,
    scope: { organizationId: transaction.organizationId, tenantId: TENANT_ID },
    event: {
      eventType: `race.${status}`,
      eventId: idempotencyKey,
      idempotencyKey,
      timestamp: new Date(),
      data: { status },
    },
  }, 'inbound-webhook')
  if (mode === 'sync') {
    await processPaymentGatewayWebhookJob(
      { em, paymentGatewayService: service, integrationLogService: integrationLogService as never },
      payload,
    )
    return
  }
  await handleWebhookJob(
    { id: randomUUID(), payload, createdAt: new Date().toISOString() } as never,
    {
      resolve: <T,>(name: string): T => {
        if (name === 'em') return em as T
        if (name === 'paymentGatewayService') return service as T
        if (name === 'integrationLogService') return integrationLogService as T
        throw new Error(`[internal] unexpected resolve ${name}`)
      },
    } as never,
  )
}

async function countWebhookClaims(organizationId: string, idempotencyKey: string): Promise<number> {
  return orm.em.fork().count(WebhookProcessedEvent, { organizationId, idempotencyKey, providerKey: PROVIDER_KEY })
}

async function manualCapture(transaction: { id: string; organizationId: string }): Promise<void> {
  const service = buildService(orm.em.fork() as unknown as EntityManager)
  await service.capturePayment(transaction.id, undefined, { organizationId: transaction.organizationId, tenantId: TENANT_ID })
}

async function captureWithOperation(
  transaction: { id: string; organizationId: string },
  operationId: string,
  em: EntityManager = orm.em.fork() as unknown as EntityManager,
) {
  const service = buildService(em)
  return service.capturePayment(transaction.id, undefined, { organizationId: transaction.organizationId, tenantId: TENANT_ID }, operationId)
}

function failNextCompletion(em: EntityManager, session: ProviderSession): void {
  const original = em.transactional.bind(em)
  let providerReturned = false
  let failed = false
  session.onCaptureReturned = () => { providerReturned = true }
  em.transactional = (async (...args: Parameters<EntityManager['transactional']>) => {
    if (providerReturned && !failed) {
      failed = true
      throw new Error('[internal] simulated completion outage')
    }
    return original(...args)
  }) as EntityManager['transactional']
}

async function readOperations(transactionId: string): Promise<GatewayPaymentOperation[]> {
  return orm.em.fork().find(GatewayPaymentOperation, { transactionId })
}

async function manualCancel(transaction: { id: string; organizationId: string }): Promise<void> {
  const service = buildService(orm.em.fork() as unknown as EntityManager)
  await service.cancelPayment(transaction.id, undefined, { organizationId: transaction.organizationId, tenantId: TENANT_ID })
}

async function seedTransaction(status: UnifiedPaymentStatus, session: Partial<ProviderSession>) {
  const em = orm.em.fork()
  const organizationId = randomUUID()
  const providerSessionId = `sess_${randomUUID()}`
  sessions.set(providerSessionId, {
    pollStatus: 'captured',
    pollGate: null,
    onPollStarted: null,
    maxDelayMs: 0,
    captureAmount: null,
    captureGate: null,
    onCaptureStarted: null,
    onCaptureReturned: null,
    captureKeys: [],
    refundKeys: [],
    ...session,
  })
  const transaction = em.create(GatewayTransaction, {
    paymentId: randomUUID(),
    providerKey: PROVIDER_KEY,
    providerSessionId,
    unifiedStatus: status,
    amount: '100',
    capturedAmount: status === 'captured' ? '100' : '0',
    currencyCode: 'USD',
    gatewayMetadata: {},
    organizationId,
    tenantId: TENANT_ID,
    deletedAt: null,
  })
  await em.persist(transaction).flush()
  return { id: transaction.id, organizationId, providerSessionId }
}

async function readTransaction(id: string): Promise<GatewayTransaction> {
  const em = orm.em.fork()
  const row = await em.findOneOrFail(GatewayTransaction, { id })
  return row
}

function eventsFor(transactionId: string): string[] {
  return emitted.filter((event) => event.transactionId === transactionId).map((event) => event.id.replace('payment_gateways.payment.', ''))
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

describeWithDatabase('payment gateway status poll vs concurrent writers (real Postgres)', () => {
  beforeAll(async () => {
    let clientUrl: string
    if (MANUAL_DATABASE_URL) {
      clientUrl = validateManualDatabaseUrl(MANUAL_DATABASE_URL)
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({ POSTGRES_DB: 'race', POSTGRES_USER: 'race', POSTGRES_PASSWORD: 'race' })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .withStartupTimeout(60_000)
        .start()
      clientUrl = `postgresql://race:race@${postgres.getHost()}:${postgres.getMappedPort(5432)}/race`
    }
    orm = await MikroORM.init({
      clientUrl,
      entities: [GatewayTransaction, GatewayPaymentOperation, GatewaySessionInitialization, WebhookProcessedEvent],
      metadataProvider: ReflectMetadataProvider,
      allowGlobalContext: true,
      debug: false,
      pool: { min: 0, max: POOL_MAX },
    })
    await orm.schema.create()
    registerGatewayAdapter(raceAdapter)
    setGlobalEventBus({
      emit: async (id: string, payload: unknown) => {
        const transactionId = (payload as { transactionId?: string } | null)?.transactionId
        if (transactionId) emitted.push({ id, transactionId })
      },
    })
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop({ timeout: 10_000 })
    }
  }, 30_000)

  describe.each(['cancelled', 'expired', 'failed'] as const)('terminal %s payment', (initialStatus) => {
    it.each([
      ['refund first', true, 'refunded'],
      ['capture first', false, 'refunded'],
      ['partial refund first', true, 'partially_refunded'],
      ['capture before partial refund', false, 'partially_refunded'],
    ] as const)('settles duplicate deliveries with %s', async (_order, refundFirst, refundStatus) => {
      const transaction = await seedTransaction(initialStatus, {})
      const statuses = refundFirst ? [refundStatus, 'captured'] as const : ['captured', refundStatus] as const

      for (const status of statuses) {
        const idempotencyKey = randomUUID()
        await deliverWebhook(transaction, status, `${status}Webhook`, idempotencyKey)
        await deliverWebhook(transaction, status, `${status}Webhook`, idempotencyKey)
      }

      const row = await readTransaction(transaction.id)
      expect(row).toMatchObject({ unifiedStatus: refundStatus, capturedAmount: '100' })
      expect(row.webhookLog).toHaveLength(2)
      expect(eventsFor(transaction.id)).toEqual(['captured', refundStatus])
    })
  })

  describe('deterministic interleavings', () => {
    it.each(['poll', 'webhook'] as const)('keeps a partial capture refundable after a %s cancellation and replay', async (source) => {
      const transaction = await seedTransaction('partially_captured', { pollStatus: 'cancelled' })
      const scope = { organizationId: transaction.organizationId, tenantId: TENANT_ID }
      await orm.em.fork().nativeUpdate(GatewayTransaction, { id: transaction.id, ...scope }, { capturedAmount: '40' })
      const service = buildService(orm.em.fork() as unknown as EntityManager)
      const cancellationId = randomUUID()

      for (let delivery = 0; delivery < 2; delivery += 1) {
        if (source === 'poll') {
          await expect(service.getPaymentStatus(transaction.id, scope)).resolves.toMatchObject({ status: 'partially_captured' })
        } else {
          await deliverWebhook(transaction, 'cancelled', 'cancelWebhookMarker', cancellationId)
        }
      }

      const afterCancellation = await readTransaction(transaction.id)
      expect(afterCancellation).toMatchObject({ unifiedStatus: 'partially_captured', capturedAmount: '40' })
      expect(eventsFor(transaction.id)).toEqual([])
      if (source === 'webhook') {
        expect(afterCancellation.webhookLog).toHaveLength(1)
        expect(afterCancellation.gatewayMetadata).toEqual(expect.objectContaining({ cancelWebhookMarker: true }))
      }

      const operationId = randomUUID()
      const refunded = await service.refundPayment(transaction.id, '40', undefined, scope, operationId)
      const replay = await buildService(orm.em.fork() as unknown as EntityManager)
        .refundPayment(transaction.id, '40', undefined, scope, operationId)

      expect(refunded).toMatchObject({ status: 'refunded', refundedAmount: 40 })
      expect(replay).toEqual(refunded)
      expect(readSession(transaction.providerSessionId).refundKeys).toHaveLength(1)
      expect(await readTransaction(transaction.id)).toMatchObject({ unifiedStatus: 'refunded', capturedAmount: '40' })
      expect(eventsFor(transaction.id)).toEqual(['refunded'])
      expect((await readOperations(transaction.id)).map((operation) => [operation.operationId, operation.status, operation.attemptCount]))
        .toEqual([[operationId, 'succeeded', 1]])
    })

    it('poll that read authorized does not overwrite a partial refund committed by webhooks', async () => {
      const gate = deferred()
      const started = deferred()
      const txn = await seedTransaction('authorized', { pollStatus: 'captured', pollGate: gate.promise, onPollStarted: started.resolve })
      const poll = runPoller(txn.organizationId)
      await started.promise
      await deliverWebhook(txn, 'captured', 'captureWebhookMarker')
      await deliverWebhook(txn, 'partially_refunded', 'refundWebhookMarker')
      gate.resolve()
      await poll
      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('partially_refunded')
      expect(row.gatewayMetadata).toEqual(expect.objectContaining({ refundWebhookMarker: true }))
      expect(eventsFor(txn.id)).toEqual(['captured', 'partially_refunded'])
    })

    it('poll that read authorized does not overwrite a full refund committed by webhooks', async () => {
      const gate = deferred()
      const started = deferred()
      const txn = await seedTransaction('authorized', { pollStatus: 'captured', pollGate: gate.promise, onPollStarted: started.resolve })
      const poll = runPoller(txn.organizationId)
      await started.promise
      await deliverWebhook(txn, 'captured', 'captureWebhookMarker')
      await deliverWebhook(txn, 'refunded', 'refundWebhookMarker')
      gate.resolve()
      await poll
      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('refunded')
      expect(eventsFor(txn.id)).toEqual(['captured', 'refunded'])
    })

    it('poll and a manual capture of the same authorization emit captured once', async () => {
      const gate = deferred()
      const started = deferred()
      const txn = await seedTransaction('authorized', { pollStatus: 'captured', pollGate: gate.promise, onPollStarted: started.resolve })
      const poll = runPoller(txn.organizationId)
      await started.promise
      await manualCapture(txn)
      gate.resolve()
      await poll
      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('captured')
      expect(row.capturedAmount).toBe('100')
      expect(eventsFor(txn.id)).toEqual(['captured'])
    })

    it('two polls of the same authorization emit captured once', async () => {
      const gate = deferred()
      let startedCount = 0
      const bothStarted = deferred()
      const txn = await seedTransaction('authorized', {
        pollStatus: 'captured',
        pollGate: gate.promise,
        onPollStarted: () => {
          startedCount += 1
          if (startedCount === 2) bothStarted.resolve()
        },
      })
      const polls = Promise.all([runPoller(txn.organizationId), runPoller(txn.organizationId)])
      await bothStarted.promise
      gate.resolve()
      await polls
      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('captured')
      expect(eventsFor(txn.id)).toEqual(['captured'])
    })

    it('poll that read authorized does not re-announce a cancellation already committed', async () => {
      const gate = deferred()
      const started = deferred()
      const txn = await seedTransaction('authorized', { pollStatus: 'cancelled', pollGate: gate.promise, onPollStarted: started.resolve })
      const poll = runPoller(txn.organizationId)
      await started.promise
      await manualCancel(txn)
      gate.resolve()
      await poll
      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('cancelled')
      expect(eventsFor(txn.id)).toEqual(['cancelled'])
    })

    it('manual capture settles the ledger to what the provider actually captured', async () => {
      const txn = await seedTransaction('authorized', { captureAmount: 90 })
      await manualCapture(txn)
      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('captured')
      expect(row.capturedAmount).toBe('90')
      expect(eventsFor(txn.id)).toEqual(['captured'])
    })

    it('manual capture stays refundable when cancellation arrives during the reserved capture', async () => {
      const gate = deferred()
      const started = deferred()
      const txn = await seedTransaction('authorized', { captureGate: gate.promise, onCaptureStarted: started.resolve })
      const capture = manualCapture(txn)
      await started.promise
      await deliverWebhook(txn, 'cancelled', 'cancelWebhookMarker')
      gate.resolve()
      await capture
      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('captured')
      expect(row.capturedAmount).toBe('100')
      expect(row.gatewayMetadata).toEqual(expect.objectContaining({ cancelWebhookMarker: true }))
      expect(eventsFor(txn.id)).toEqual(['captured'])
      const operations = await orm.em.fork().find(GatewayPaymentOperation, { transactionId: txn.id })
      expect(operations.map((operation) => operation.status)).toEqual(['succeeded'])
    })

    it('replays a capture completed across a concurrent cancellation from a fresh entity manager', async () => {
      const gate = deferred()
      const started = deferred()
      const txn = await seedTransaction('authorized', {
        captureAmount: 100,
        captureGate: gate.promise,
        onCaptureStarted: started.resolve,
      })
      const capture = captureWithOperation(txn, 'capture-across-cancel')
      await started.promise
      await deliverWebhook(txn, 'cancelled', 'cancelWebhookMarker')
      gate.resolve()
      const first = await capture
      const replay = await captureWithOperation(txn, 'capture-across-cancel')
      expect(first).toMatchObject({ status: 'captured', capturedAmount: 100 })
      expect(replay).toEqual(first)
      expect(readSession(txn.providerSessionId).captureKeys).toHaveLength(1)
      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('captured')
      expect(row.capturedAmount).toBe('100')
      expect(eventsFor(txn.id)).toEqual(['captured'])
      const operations = await readOperations(txn.id)
      expect(operations.map((operation) => [operation.operationId, operation.status, operation.attemptCount]))
        .toEqual([['capture-across-cancel', 'succeeded', 1]])
    })

    it('persists reconciliation with the captured amount when a failure status was committed during capture', async () => {
      const gate = deferred()
      const started = deferred()
      const txn = await seedTransaction('authorized', { captureGate: gate.promise, onCaptureStarted: started.resolve })
      const operationId = randomUUID()
      const capture = captureWithOperation(txn, operationId)
      try {
        await started.promise
        await deliverWebhook(txn, 'failed', 'failureWebhookMarker')
      } finally {
        gate.resolve()
      }

      const first = await capture
      expect(first).toMatchObject({ status: 'captured', capturedAmountExact: '100' })
      expect(first).not.toHaveProperty('__reconciliationRequired')
      expect(first).not.toHaveProperty('__paymentReconciliation')
      const replay = await captureWithOperation(txn, operationId)
      expect(replay).toEqual(first)
      expect(replay).not.toHaveProperty('__paymentReconciliation')
      expect(readSession(txn.providerSessionId).captureKeys).toHaveLength(1)
      expect(await readTransaction(txn.id)).toMatchObject({ unifiedStatus: 'failed', capturedAmount: '100' })
      expect(await readOperations(txn.id)).toEqual([
        expect.objectContaining({
          operationId,
          status: 'succeeded',
          result: {
            ...first,
            __settledTransactionStatus: 'failed',
            __reconciliationRequired: true,
            __paymentReconciliation: {
              version: 1,
              status: 'required',
              detectedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
              observedStatus: 'failed',
              resolution: null,
            },
          },
        }),
      ])
      expect(eventsFor(txn.id)).toEqual(['failed'])
    })

    it('retries a capture whose completion failed with one provider effect and a consistent ledger', async () => {
      const txn = await seedTransaction('authorized', {})
      const session = readSession(txn.providerSessionId)
      const failingEm = orm.em.fork() as unknown as EntityManager
      failNextCompletion(failingEm, session)
      await expect(captureWithOperation(txn, 'capture-completion-retry', failingEm))
        .rejects.toThrow('simulated completion outage')
      const afterFailure = await readTransaction(txn.id)
      expect(afterFailure.unifiedStatus).toBe('authorized')
      expect(afterFailure.capturedAmount).toBe('100')
      expect((await readOperations(txn.id)).map((operation) => [operation.status, operation.reservedAmount]))
        .toEqual([['failed', '100']])

      const retried = await captureWithOperation(txn, 'capture-completion-retry')
      const replay = await captureWithOperation(txn, 'capture-completion-retry')
      expect(retried).toMatchObject({ status: 'captured', capturedAmount: 100 })
      expect(replay).toEqual(retried)
      expect(session.captureKeys).toHaveLength(2)
      expect(new Set(session.captureKeys).size).toBe(1)
      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('captured')
      expect(row.capturedAmount).toBe('100')
      expect(eventsFor(txn.id)).toEqual(['captured'])
      expect((await readOperations(txn.id)).map((operation) => [operation.status, operation.attemptCount]))
        .toEqual([['succeeded', 2]])
    })

    it('keeps a failed capture reservation refundable across cancellation and retry', async () => {
      const txn = await seedTransaction('authorized', {})
      const session = readSession(txn.providerSessionId)
      const failingEm = orm.em.fork() as unknown as EntityManager
      failNextCompletion(failingEm, session)
      await expect(captureWithOperation(txn, 'capture-retry-after-cancel', failingEm))
        .rejects.toThrow('simulated completion outage')
      await deliverWebhook(txn, 'cancelled', 'cancelWebhookMarker')

      const retried = await captureWithOperation(txn, 'capture-retry-after-cancel')
      const replay = await captureWithOperation(txn, 'capture-retry-after-cancel')
      expect(retried).toMatchObject({ status: 'captured', capturedAmount: 100 })
      expect(replay).toEqual(retried)
      expect(new Set(session.captureKeys).size).toBe(1)
      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('captured')
      expect(row.capturedAmount).toBe('100')
      expect(row.gatewayMetadata).toEqual(expect.objectContaining({ cancelWebhookMarker: true }))
      expect(eventsFor(txn.id)).toEqual(['captured'])
      expect((await readOperations(txn.id)).map((operation) => [operation.status, operation.attemptCount]))
        .toEqual([['succeeded', 2]])
    })
  })

  describe.each(['sync', 'async'] as const)('webhook redelivery after an interrupted %s delivery', (mode) => {
    it('captures once when the process dies before the status update commits', async () => {
      const txn = await seedTransaction('pending', {})
      const idempotencyKey = randomUUID()
      const reachedStatusUpdate = deferred()

      void deliverWebhookVia(mode, txn, 'captured', idempotencyKey, {
        mutateService: (service) => ({
          ...service,
          syncTransactionStatus: () => {
            reachedStatusUpdate.resolve()
            return new Promise<never>(() => undefined)
          },
        }),
      })
      await reachedStatusUpdate.promise

      await deliverWebhookVia(mode, txn, 'captured', idempotencyKey)
      await deliverWebhookVia(mode, txn, 'captured', idempotencyKey)

      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('captured')
      expect(row.webhookLog).toHaveLength(1)
      expect(eventsFor(txn.id)).toEqual(['captured'])
      expect(await countWebhookClaims(txn.organizationId, idempotencyKey)).toBe(1)
    })

    it('captures once when the status update and the claim cleanup both fail', async () => {
      const txn = await seedTransaction('pending', {})
      const idempotencyKey = randomUUID()

      await expect(deliverWebhookVia(mode, txn, 'captured', idempotencyKey, {
        mutateEm: (em) => {
          em.remove = () => {
            throw new Error('[internal] simulated lost connection')
          }
        },
        mutateService: (service) => ({
          ...service,
          syncTransactionStatus: async () => {
            throw new Error('[internal] simulated status update outage')
          },
        }),
      })).rejects.toThrow()

      await deliverWebhookVia(mode, txn, 'captured', idempotencyKey)
      await deliverWebhookVia(mode, txn, 'captured', idempotencyKey)

      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('captured')
      expect(row.webhookLog).toHaveLength(1)
      expect(eventsFor(txn.id)).toEqual(['captured'])
      expect(await countWebhookClaims(txn.organizationId, idempotencyKey)).toBe(1)
    })

    it('applies concurrent deliveries of one event once', async () => {
      const txn = await seedTransaction('pending', {})
      const idempotencyKey = randomUUID()

      await Promise.all(Array.from({ length: 5 }, () => deliverWebhookVia(mode, txn, 'captured', idempotencyKey)))

      const row = await readTransaction(txn.id)
      expect(row.unifiedStatus).toBe('captured')
      expect(row.webhookLog).toHaveLength(1)
      expect(eventsFor(txn.id)).toEqual(['captured'])
      expect(await countWebhookClaims(txn.organizationId, idempotencyKey)).toBe(1)
    })

    it('applies one event key once across two transactions of the same organization', async () => {
      const first = await seedTransaction('pending', {})
      const second = await seedTransaction('pending', {})
      await orm.em.fork().nativeUpdate(GatewayTransaction, { id: second.id }, { organizationId: first.organizationId })
      const sibling = { id: second.id, organizationId: first.organizationId }
      const idempotencyKey = randomUUID()

      await Promise.all([
        deliverWebhookVia(mode, first, 'captured', idempotencyKey),
        deliverWebhookVia(mode, sibling, 'captured', idempotencyKey),
      ])

      const statuses = [(await readTransaction(first.id)).unifiedStatus, (await readTransaction(second.id)).unifiedStatus]
      expect(statuses.sort()).toEqual(['captured', 'pending'])
      expect([...eventsFor(first.id), ...eventsFor(second.id)]).toEqual(['captured'])
      expect(await countWebhookClaims(first.organizationId, idempotencyKey)).toBe(1)
    })
  })

  describe('jittered races', () => {
    type Category = {
      name: string
      initial: UnifiedPaymentStatus
      pollStatus: UnifiedPaymentStatus
      writers: (txn: { id: string; organizationId: string }) => Array<() => Promise<void>>
      expectedStatus: UnifiedPaymentStatus
      expectedEvents: string[]
      requiredMetadata?: string
    }

    const sequential = (...steps: Array<() => Promise<void>>) => async () => {
      for (const step of steps) {
        await delay(5)
        await step()
      }
    }

    const categories: Category[] = [
      {
        name: 'poll vs partial refund',
        initial: 'authorized',
        pollStatus: 'captured',
        writers: (txn) => [sequential(
          () => deliverWebhook(txn, 'captured', 'captureWebhookMarker'),
          () => deliverWebhook(txn, 'partially_refunded', 'refundWebhookMarker'),
        )],
        expectedStatus: 'partially_refunded',
        expectedEvents: ['captured', 'partially_refunded'],
        requiredMetadata: 'refundWebhookMarker',
      },
      {
        name: 'poll vs full refund',
        initial: 'authorized',
        pollStatus: 'captured',
        writers: (txn) => [sequential(
          () => deliverWebhook(txn, 'captured', 'captureWebhookMarker'),
          () => deliverWebhook(txn, 'refunded', 'refundWebhookMarker'),
        )],
        expectedStatus: 'refunded',
        expectedEvents: ['captured', 'refunded'],
        requiredMetadata: 'refundWebhookMarker',
      },
      {
        name: 'poll vs capture',
        initial: 'authorized',
        pollStatus: 'captured',
        writers: (txn) => [() => manualCapture(txn)],
        expectedStatus: 'captured',
        expectedEvents: ['captured'],
      },
      {
        name: 'poll vs poll',
        initial: 'authorized',
        pollStatus: 'captured',
        writers: (txn) => [() => runPoller(txn.organizationId)],
        expectedStatus: 'captured',
        expectedEvents: ['captured'],
      },
      {
        name: 'poll vs cancel',
        initial: 'authorized',
        pollStatus: 'cancelled',
        writers: (txn) => [() => manualCancel(txn)],
        expectedStatus: 'cancelled',
        expectedEvents: ['cancelled'],
      },
    ]

    type RoundOutcome = { problems: string[]; kinds: string[] }

    async function runRound(category: Category): Promise<RoundOutcome> {
      const txn = await seedTransaction(category.initial, { pollStatus: category.pollStatus, maxDelayMs: 12 })
      const actors = [() => runPoller(txn.organizationId), ...category.writers(txn)]
      const results = await Promise.allSettled(actors.map(async (actor) => {
        await delay(10)
        await actor()
      }))
      const row = await readTransaction(txn.id)
      const events = eventsFor(txn.id)
      const problems: string[] = []
      const kinds: string[] = []
      for (const result of results) {
        if (result.status === 'rejected') {
          const message = result.reason instanceof Error ? result.reason.message : String(result.reason)
          if (!/Cannot (capture|cancel) a payment in status|not a valid transition|already fully captured|changed while the capture amount/.test(message)) {
            problems.push(`error: ${message}`)
            kinds.push('unexpected error')
          }
        }
      }
      if (row.unifiedStatus !== category.expectedStatus) {
        problems.push(`status ${row.unifiedStatus}`)
        kinds.push('status lost update')
      }
      if (JSON.stringify(events) !== JSON.stringify(category.expectedEvents)) {
        problems.push(`events ${events.join(',')}`)
        kinds.push('duplicate or stale event')
      }
      if (category.requiredMetadata && row.gatewayMetadata?.[category.requiredMetadata] !== true) {
        problems.push(`metadata lost ${category.requiredMetadata}`)
        kinds.push('metadata lost update')
      }
      if (['captured', 'refunded', 'partially_refunded'].includes(row.unifiedStatus) && row.capturedAmount !== '100') {
        problems.push(`capturedAmount ${row.capturedAmount}`)
        kinds.push('captured amount drift')
      }
      return { problems, kinds }
    }

    type Summary = { category: string; rounds: number; violations: number; kinds: Record<string, number>; examples: string[] }
    const summary: Summary[] = []

    function record(name: string, outcomes: RoundOutcome[]): string[] {
      const violations: string[] = []
      const kinds: Record<string, number> = {}
      outcomes.forEach((outcome, round) => {
        if (outcome.problems.length === 0) return
        violations.push(`round ${round}: ${outcome.problems.join('; ')}`)
        for (const kind of new Set(outcome.kinds)) kinds[kind] = (kinds[kind] ?? 0) + 1
      })
      summary.push({ category: name, rounds: outcomes.length, violations: violations.length, kinds, examples: violations.slice(0, 3) })
      return violations
    }

    afterAll(() => {
      process.stdout.write(`RACE_SUMMARY ${JSON.stringify(summary)}\n`)
    })

    for (const category of categories) {
      it(`${category.name}: ${ROUNDS} rounds without a lost update or duplicate event`, async () => {
        const outcomes: RoundOutcome[] = []
        for (let round = 0; round < ROUNDS; round += 1) outcomes.push(await runRound(category))
        expect(record(category.name, outcomes)).toEqual([])
      }, 600_000)
    }

    it(`all categories on distinct transactions, ${PARALLEL} rounds at a time (pool ${POOL_MAX})`, async () => {
      const outcomes: RoundOutcome[] = []
      const total = ROUNDS
      for (let offset = 0; offset < total; offset += PARALLEL) {
        const batch = Array.from({ length: Math.min(PARALLEL, total - offset) }, (_, index) => categories[(offset + index) % categories.length])
        outcomes.push(...await Promise.all(batch.map((category) => runRound(category))))
      }
      expect(record('parallel distinct transactions', outcomes)).toEqual([])
    }, 600_000)
  })
})
