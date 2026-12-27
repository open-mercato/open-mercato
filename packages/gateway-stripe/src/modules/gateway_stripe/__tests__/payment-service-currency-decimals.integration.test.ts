/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import Stripe from 'stripe'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import {
  clearGatewayAdapters,
  clearPaymentGatewayDescriptors,
  clearWebhookHandlers,
} from '@open-mercato/shared/modules/payment_gateways/types'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { POST as createSessionRoute } from '@open-mercato/core/modules/payment_gateways/api/sessions/route'
import { POST as capturePaymentRoute } from '@open-mercato/core/modules/payment_gateways/api/capture/route'
import { POST as refundPaymentRoute } from '@open-mercato/core/modules/payment_gateways/api/refund/route'
import { POST as refreshStatusRoute } from '@open-mercato/core/modules/payment_gateways/api/status/route'
import { createPaymentGatewayService } from '@open-mercato/core/modules/payment_gateways/lib/gateway-service'
import { register as registerStripeModule } from '../di'

jest.mock('@open-mercato/queue', () => ({
  ...jest.requireActual('@open-mercato/queue'),
  createRoutedQueueProducer: () => ({ enqueue: jest.fn() }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/payment_gateways/api/guards', () => ({
  resolveUserFeatures: jest.fn(() => [
    'payment_gateways.manage',
    'payment_gateways.capture',
    'payment_gateways.refund',
    'payment_gateways.view',
  ]),
  runPaymentGatewayMutationGuards: jest.fn(async () => ({ ok: true, afterSuccessCallbacks: [] })),
  runPaymentGatewayMutationGuardAfterSuccess: jest.fn(async () => {}),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({
    ok: true,
    runAfterSuccess: jest.fn(async () => {}),
  })),
}))

type Row = Record<string, unknown>

type RecordedStripeRequest = {
  method: string
  path: string
  idempotencyKey: string | null
  stripeVersion: string | null
  rawBody: string
  params: Record<string, string>
}

type ScriptedFault = {
  method: string
  pathPattern: RegExp
  statusCode: number
  errorMessage: string
}

type StoredPaymentIntent = {
  id: string
  object: 'payment_intent'
  amount: number
  amount_received: number
  currency: string
  capture_method: string
  status: string
  client_secret: string
  latest_charge: string | null
  metadata: Record<string, string>
}

type StoredCharge = {
  id: string
  object: 'charge'
  payment_intent: string
  amount: number
  amount_captured: number
  amount_refunded: number
  currency: string
  captured: boolean
  refunded: boolean
  status: 'succeeded'
}

type StoredRefund = {
  id: string
  object: 'refund'
  payment_intent: string
  charge: string
  amount: number
  currency: string
  status: 'succeeded'
  reason: string | null
}

class ControlledStripeResponse extends Stripe.HttpClientResponse {
  private readonly rawJson: string

  constructor(statusCode: number, headers: Record<string, string>, payload: unknown) {
    super(statusCode, headers)
    this.rawJson = JSON.stringify(payload)
  }

  getRawResponse(): unknown {
    return { statusCode: this.getStatusCode(), headers: this.getHeaders(), body: this.rawJson }
  }

  toStream(streamCompleteCallback: () => void): Readable {
    const stream = Readable.from([this.rawJson])
    stream.once('end', () => streamCompleteCallback())
    return stream
  }

  async toJSON(): Promise<unknown> {
    return JSON.parse(this.rawJson)
  }
}

function readHeader(headers: Record<string, unknown>, name: string): string | null {
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return typeof value === 'string' ? value : Array.isArray(value) ? String(value[0]) : null
    }
  }
  return null
}

function parseFormParams(rawBody: string): Record<string, string> {
  const params: Record<string, string> = {}
  const parsed = new URLSearchParams(rawBody)
  parsed.forEach((value, key) => {
    params[key] = value
  })
  return params
}

function createControlledStripeTransport() {
  const requests: RecordedStripeRequest[] = []
  const paymentIntents = new Map<string, StoredPaymentIntent>()
  const charges = new Map<string, StoredCharge>()
  const refunds = new Map<string, StoredRefund>()
  const idempotencyCache = new Map<string, { rawBody: string; statusCode: number; payload: unknown }>()
  const faults: ScriptedFault[] = []
  const mutationCounts = {
    createPaymentIntent: 0,
    capturePaymentIntent: 0,
    createRefund: 0,
  }
  let piSeq = 0
  let chSeq = 0
  let reSeq = 0

  function makeResponse(
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ): ControlledStripeResponse {
    return new ControlledStripeResponse(
      statusCode,
      { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
      payload,
    )
  }

  async function handleRequest(
    host: string,
    path: string,
    rawMethod: string,
    headers: Record<string, unknown>,
    requestData: string,
  ): Promise<ControlledStripeResponse> {
    if (host !== 'api.stripe.com') {
      throw new Error(`Unexpected outbound host in controlled Stripe transport test: ${host}`)
    }
    const method = rawMethod.toUpperCase()
    const rawBody = typeof requestData === 'string' ? requestData : ''
    const idempotencyKey = readHeader(headers, 'idempotency-key')
    const stripeVersion = readHeader(headers, 'stripe-version')
    const params = parseFormParams(rawBody)

    requests.push({ method, path, idempotencyKey, stripeVersion, rawBody, params })

    // Scripted transport fault injection (disables Stripe SDK automatic backoff retries via header).
    const faultIndex = faults.findIndex((fault) => fault.method === method && fault.pathPattern.test(path))
    if (faultIndex >= 0) {
      const [fault] = faults.splice(faultIndex, 1)
      return makeResponse(
        fault.statusCode,
        { error: { type: 'api_error', message: fault.errorMessage } },
        { 'stripe-should-retry': 'false' },
      )
    }

    // Stripe Idempotency-Key enforcement for mutating POST requests.
    const idempotencyCacheKey = method === 'POST' && idempotencyKey
      ? `${method}:${path}:${idempotencyKey}`
      : null
    if (idempotencyCacheKey && idempotencyCache.has(idempotencyCacheKey)) {
      const cached = idempotencyCache.get(idempotencyCacheKey)!
      if (cached.rawBody !== rawBody) {
        return makeResponse(400, {
          error: {
            type: 'idempotency_error',
            message: 'Keys for idempotent requests can only be used with the same parameters they were first used with.',
          },
        })
      }
      return makeResponse(cached.statusCode, cached.payload)
    }

    const respondAndCache = (statusCode: number, payload: unknown) => {
      if (idempotencyCacheKey) {
        idempotencyCache.set(idempotencyCacheKey, { rawBody, statusCode, payload })
      }
      return makeResponse(statusCode, payload)
    }

    // POST /v1/payment_intents
    if (method === 'POST' && path === '/v1/payment_intents') {
      const amount = Number(params.amount)
      const currency = (params.currency ?? '').toLowerCase()
      const captureMethod = params.capture_method ?? 'automatic'
      if (!Number.isInteger(amount) || amount <= 0 || !currency) {
        return makeResponse(400, { error: { type: 'invalid_request_error', message: 'Invalid amount or currency' } })
      }
      mutationCounts.createPaymentIntent += 1
      piSeq += 1
      const id = `pi_ctrl_${piSeq}`
      const pi: StoredPaymentIntent = {
        id,
        object: 'payment_intent',
        amount,
        amount_received: 0,
        currency,
        capture_method: captureMethod,
        status: captureMethod === 'manual' ? 'requires_capture' : 'requires_payment_method',
        client_secret: `${id}_secret_ctrl`,
        latest_charge: null,
        metadata: {
          ...(params['metadata[paymentId]'] ? { paymentId: params['metadata[paymentId]'] } : {}),
          ...(params['metadata[tenantId]'] ? { tenantId: params['metadata[tenantId]'] } : {}),
          ...(params['metadata[organizationId]'] ? { organizationId: params['metadata[organizationId]'] } : {}),
        },
      }
      paymentIntents.set(id, pi)
      return respondAndCache(200, pi)
    }

    // GET /v1/payment_intents/:id
    const getPiMatch = method === 'GET' ? /^\/v1\/payment_intents\/([^/?]+)/.exec(path) : null
    if (getPiMatch) {
      const pi = paymentIntents.get(getPiMatch[1])
      if (!pi) {
        return makeResponse(404, { error: { type: 'invalid_request_error', message: 'No such payment_intent' } })
      }
      return makeResponse(200, pi)
    }

    // POST /v1/payment_intents/:id/capture
    const captureMatch = method === 'POST' ? /^\/v1\/payment_intents\/([^/?]+)\/capture/.exec(path) : null
    if (captureMatch) {
      const pi = paymentIntents.get(captureMatch[1])
      if (!pi) {
        return makeResponse(404, { error: { type: 'invalid_request_error', message: 'No such payment_intent' } })
      }
      const captureMinor = params.amount_to_capture !== undefined
        ? Number(params.amount_to_capture)
        : pi.amount
      if (!Number.isInteger(captureMinor) || captureMinor <= 0 || captureMinor > pi.amount) {
        return makeResponse(400, { error: { type: 'invalid_request_error', message: 'Invalid amount_to_capture' } })
      }
      mutationCounts.capturePaymentIntent += 1
      chSeq += 1
      const chargeId = `ch_ctrl_${chSeq}`
      const charge: StoredCharge = {
        id: chargeId,
        object: 'charge',
        payment_intent: pi.id,
        amount: captureMinor,
        amount_captured: captureMinor,
        amount_refunded: 0,
        currency: pi.currency,
        captured: true,
        refunded: false,
        status: 'succeeded',
      }
      charges.set(chargeId, charge)
      pi.amount_received = captureMinor
      pi.status = 'succeeded'
      pi.latest_charge = chargeId
      return respondAndCache(200, pi)
    }

    // POST /v1/refunds
    if (method === 'POST' && path === '/v1/refunds') {
      const pi = paymentIntents.get(params.payment_intent ?? '')
      const charge = pi?.latest_charge ? charges.get(pi.latest_charge) : undefined
      if (!pi || !charge) {
        return makeResponse(404, { error: { type: 'invalid_request_error', message: 'No captured payment_intent to refund' } })
      }
      const remaining = charge.amount - charge.amount_refunded
      const refundMinor = params.amount !== undefined ? Number(params.amount) : remaining
      if (!Number.isInteger(refundMinor) || refundMinor <= 0 || refundMinor > remaining) {
        return makeResponse(400, { error: { type: 'invalid_request_error', message: 'Invalid refund amount' } })
      }
      mutationCounts.createRefund += 1
      reSeq += 1
      const refundId = `re_ctrl_${reSeq}`
      charge.amount_refunded += refundMinor
      charge.refunded = charge.amount_refunded >= charge.amount
      const refund: StoredRefund = {
        id: refundId,
        object: 'refund',
        payment_intent: pi.id,
        charge: charge.id,
        amount: refundMinor,
        currency: pi.currency,
        status: 'succeeded',
        reason: params.reason ?? null,
      }
      refunds.set(refundId, refund)
      return respondAndCache(200, refund)
    }

    // GET /v1/charges/:id
    const getChargeMatch = method === 'GET' ? /^\/v1\/charges\/([^/?]+)/.exec(path) : null
    if (getChargeMatch) {
      const charge = charges.get(getChargeMatch[1])
      if (!charge) {
        return makeResponse(404, { error: { type: 'invalid_request_error', message: 'No such charge' } })
      }
      return makeResponse(200, charge)
    }

    return makeResponse(404, { error: { type: 'invalid_request_error', message: `Unhandled route ${method} ${path}` } })
  }

  return {
    requests,
    paymentIntents,
    charges,
    refunds,
    mutationCounts,
    handleRequest,
    queueFault(fault: ScriptedFault) {
      faults.push(fault)
    },
    reset() {
      requests.length = 0
      paymentIntents.clear()
      charges.clear()
      refunds.clear()
      idempotencyCache.clear()
      faults.length = 0
      mutationCounts.createPaymentIntent = 0
      mutationCounts.capturePaymentIntent = 0
      mutationCounts.createRefund = 0
      piSeq = 0
      chSeq = 0
      reSeq = 0
    },
  }
}

function matchesWhere(record: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === '$or') {
      return (expected as Row[]).some((branch) => matchesWhere(record, branch))
    }
    const actual = record[key]
    if (key === 'deletedAt' && expected === null) {
      return actual == null
    }
    if (expected && typeof expected === 'object' && '$lt' in expected) {
      return actual instanceof Date && actual < (expected as { $lt: Date }).$lt
    }
    return actual === expected
  })
}

function createInMemoryPaymentStore() {
  const transactions = new Map<string, Row>()
  const operations = new Map<string, Row>()
  const sessionClaims = new Map<string, Row>()
  let failNextOperationCompletion = false

  const sessionClaimKey = (record: Row) => [
    record.organizationId,
    record.tenantId,
    record.providerKey,
    record.operationKey,
  ].join('|')

  const operationKey = (record: Row) => [
    record.organizationId,
    record.tenantId,
    record.operationId,
  ].join('|')

  function tableFor(entity: unknown): Map<string, Row> {
    const name = (entity as { name?: string }).name
    if (name === 'GatewayTransaction') return transactions
    if (name === 'GatewayPaymentOperation') return operations
    if (name === 'GatewaySessionInitialization') return sessionClaims
    throw new Error(`[internal] unexpected entity ${String(name)}`)
  }

  function snapshotMap(source: Map<string, Row>): Map<string, Row> {
    const copy = new Map<string, Row>()
    for (const [k, v] of source.entries()) {
      copy.set(k, { ...v })
    }
    return copy
  }

  function restoreMap(target: Map<string, Row>, snapshot: Map<string, Row>) {
    target.clear()
    for (const [k, v] of snapshot.entries()) {
      target.set(k, v)
    }
  }

  const em = {
    fork: () => em,
    create(entity: { name?: string }, data: Row) {
      const now = new Date()
      return {
        id: typeof data.id === 'string' ? data.id : randomUUID(),
        createdAt: now,
        updatedAt: now,
        __entity: entity.name,
        ...data,
      }
    },
    persist(record: Row) {
      return {
        flush: async () => {
          const entityName = record.__entity as string | undefined
          if (entityName === 'GatewaySessionInitialization') {
            const key = sessionClaimKey(record)
            if (sessionClaims.has(key)) {
              throw new UniqueConstraintViolationException(new Error('duplicate payment-session claim'))
            }
            sessionClaims.set(key, record)
            return
          }
          if (entityName === 'GatewayPaymentOperation') {
            const key = operationKey(record)
            if (operations.has(key)) {
              throw new UniqueConstraintViolationException(new Error('duplicate payment operation'))
            }
            operations.set(key, record)
            return
          }
          transactions.set(record.id as string, record)
        },
      }
    },
    async flush() {},
    async nativeUpdate(entity: unknown, where: Row, update: Row) {
      const table = tableFor(entity)
      const entityName = (entity as { name?: string }).name
      if (
        failNextOperationCompletion
        && entityName === 'GatewayPaymentOperation'
        && update.status === 'succeeded'
      ) {
        failNextOperationCompletion = false
        throw new Error('simulated local completion transaction failure')
      }
      let updatedCount = 0
      for (const row of table.values()) {
        if (!matchesWhere(row, where)) continue
        Object.assign(row, update)
        updatedCount += 1
      }
      return updatedCount
    },
    async transactional(callback: (tx: unknown) => Promise<unknown>) {
      const txSnap = snapshotMap(transactions)
      const opSnap = snapshotMap(operations)
      const claimSnap = snapshotMap(sessionClaims)
      try {
        return await callback(em)
      } catch (error) {
        restoreMap(transactions, txSnap)
        restoreMap(operations, opSnap)
        restoreMap(sessionClaims, claimSnap)
        throw error
      }
    },
  }

  const installFindMocks = () => {
    jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity, where) => {
      const table = tableFor(entity)
      for (const row of table.values()) {
        if (matchesWhere(row, where as Row)) return row as never
      }
      return null
    })
    jest.mocked(findWithDecryption).mockImplementation(async (_em, entity, where) => {
      const table = tableFor(entity)
      return Array.from(table.values()).filter((row) => matchesWhere(row, where as Row)) as never
    })
  }

  return {
    em,
    transactions,
    operations,
    sessionClaims,
    installFindMocks,
    failNextOperationCommitOnce() {
      failNextOperationCompletion = true
    },
  }
}

const SCOPE = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
}

const CREDENTIALS = {
  secretKey: 'sk_test_controlled_transport',
  publishableKey: 'pk_test_controlled_transport',
}

function jsonRequest(path: string, body: Record<string, unknown>): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('Stripe payment service & API currency decimal integration (controlled transport)', () => {
  const stripeTransport = createControlledStripeTransport()
  let makeRequestSpy: jest.SpyInstance

  beforeAll(() => {
    setGlobalEventBus({ emit: async () => {} } as never)

    const bootstrapClient = new Stripe('sk_test_bootstrap', { apiVersion: '2025-02-24.acacia' }) as unknown as {
      _api: { httpClient: { makeRequest: (...args: unknown[]) => Promise<unknown> } }
    }
    const httpClientProto = Object.getPrototypeOf(bootstrapClient._api.httpClient) as {
      makeRequest: (...args: unknown[]) => Promise<unknown>
    }
    makeRequestSpy = jest.spyOn(httpClientProto, 'makeRequest').mockImplementation(
      (
        host: unknown,
        _port: unknown,
        path: unknown,
        method: unknown,
        headers: unknown,
        requestData: unknown,
      ) => stripeTransport.handleRequest(
        String(host),
        String(path),
        String(method),
        (headers ?? {}) as Record<string, unknown>,
        typeof requestData === 'string' ? requestData : '',
      ),
    )
  })

  afterAll(() => {
    makeRequestSpy?.mockRestore()
  })

  beforeEach(() => {
    jest.clearAllMocks()
    stripeTransport.reset()
    clearGatewayAdapters()
    clearPaymentGatewayDescriptors()
    clearWebhookHandlers()
    registerStripeModule({ register: jest.fn() } as unknown as AppContainer)
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: 'user-stripe-integration',
      tenantId: SCOPE.tenantId,
      orgId: SCOPE.organizationId,
    })
  })

  afterEach(() => {
    clearGatewayAdapters()
    clearPaymentGatewayDescriptors()
    clearWebhookHandlers()
  })

  function setupPaymentStack(apiVersion = '2025-02-24.acacia') {
    const store = createInMemoryPaymentStore()
    store.installFindMocks()
    const service = createPaymentGatewayService({
      em: store.em as never,
      integrationCredentialsService: {
        resolve: jest.fn(async () => CREDENTIALS),
      } as never,
      integrationStateService: {
        resolveApiVersion: jest.fn(async () => apiVersion),
      } as never,
    })
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'paymentGatewayService') return service
        if (token === 'em') return store.em
        throw new Error(`[internal] unexpected dependency ${token}`)
      },
    } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
    return { store, service }
  }

  describe.each(['2023-10-16', '2024-12-18', '2025-02-24.acacia'])(
    'API version %s through real payment routes and Stripe SDK transport',
    (apiVersion) => {
      it('processes KWD 10.000 (10000), partial capture 4.125 (4125), partial refund 1.250 (1250), full refund 2.875 (2875), and status refresh', async () => {
        const { store } = setupPaymentStack(apiVersion)

        // 1. Create manual-capture KWD session through real POST /api/payment_gateways/sessions
        const sessionRes = await createSessionRoute(jsonRequest('/api/payment_gateways/sessions', {
          providerKey: 'stripe',
          amount: '10.000',
          currencyCode: 'KWD',
          captureMethod: 'manual',
        }))
        expect(sessionRes.status).toBe(201)
        const sessionBody = await sessionRes.json()
        expect(sessionBody.status).toBe('authorized')

        const createReq = stripeTransport.requests.find((r) => r.method === 'POST' && r.path === '/v1/payment_intents')
        expect(createReq).toBeDefined()
        expect(createReq?.params.amount).toBe('10000')
        expect(createReq?.params.currency).toBe('kwd')
        expect(createReq?.params.capture_method).toBe('manual')
        expect(createReq?.stripeVersion).toBe(apiVersion)

        const storedTx = store.transactions.get(sessionBody.transactionId)!
        expect(storedTx.amount).toBe('10')
        expect(storedTx.capturedAmount).toBe('0')
        expect(storedTx.currencyCode).toBe('KWD')

        // 2. Partial capture 4.125 KWD -> must send amount_to_capture=4125 and persist capturedAmount='4.125'
        const captureRes = await capturePaymentRoute(jsonRequest('/api/payment_gateways/capture', {
          transactionId: sessionBody.transactionId,
          amount: '4.125',
          operationId: `cap-kwd-${apiVersion}`,
        }))
        expect(captureRes.status).toBe(200)
        const captureBody = await captureRes.json()
        expect(captureBody).toMatchObject({
          status: 'captured',
          capturedAmount: 4.125,
          capturedAmountExact: '4.125',
        })
        const captureReq = stripeTransport.requests.find((r) => r.method === 'POST' && r.path.endsWith('/capture'))
        expect(captureReq?.params.amount_to_capture).toBe('4125')
        expect(captureReq?.idempotencyKey).toMatch(/^om-pg-/)
        expect(storedTx.amount).toBe('10')
        expect(storedTx.capturedAmount).toBe('4.125')
        expect(storedTx.unifiedStatus).toBe('captured')

        // 3. Status refresh through POST /api/payment_gateways/status -> reads back exact KWD values
        const statusRes = await refreshStatusRoute(jsonRequest('/api/payment_gateways/status', {
          transactionId: sessionBody.transactionId,
        }))
        expect(statusRes.status).toBe(200)
        const statusBody = await statusRes.json()
        expect(statusBody).toMatchObject({
          amount: 10,
          amountExact: '10',
          amountReceived: 4.125,
          amountReceivedExact: '4.125',
          currencyCode: 'KWD',
        })

        // 4. Partial refund 1.250 KWD -> must send amount=1250 and transition to partially_refunded
        const partialRefundRes = await refundPaymentRoute(jsonRequest('/api/payment_gateways/refund', {
          transactionId: sessionBody.transactionId,
          amount: '1.250',
          reason: 'requested_by_customer',
          operationId: `ref-kwd-partial-${apiVersion}`,
        }))
        expect(partialRefundRes.status).toBe(200)
        const partialRefundBody = await partialRefundRes.json()
        expect(partialRefundBody).toMatchObject({
          status: 'partially_refunded',
          refundedAmount: 1.25,
          refundedAmountExact: '1.25',
        })
        const firstRefundReq = stripeTransport.requests.find((r) => r.method === 'POST' && r.path === '/v1/refunds')
        expect(firstRefundReq?.params.amount).toBe('1250')
        expect(storedTx.unifiedStatus).toBe('partially_refunded')
        expect(storedTx.amount).toBe('10')
        expect(storedTx.capturedAmount).toBe('4.125')

        // 5. Final refund of remaining 2.875 KWD -> must send amount=2875 and transition to refunded
        const finalRefundRes = await refundPaymentRoute(jsonRequest('/api/payment_gateways/refund', {
          transactionId: sessionBody.transactionId,
          amount: '2.875',
          reason: 'requested_by_customer',
          operationId: `ref-kwd-final-${apiVersion}`,
        }))
        expect(finalRefundRes.status).toBe(200)
        const finalRefundBody = await finalRefundRes.json()
        expect(finalRefundBody).toMatchObject({
          status: 'refunded',
          refundedAmount: 2.875,
          refundedAmountExact: '2.875',
        })
        const refundReqs = stripeTransport.requests.filter((r) => r.method === 'POST' && r.path === '/v1/refunds')
        expect(refundReqs.map((r) => r.params.amount)).toEqual(['1250', '2875'])
        expect(storedTx.unifiedStatus).toBe('refunded')
        expect(storedTx.capturedAmount).toBe('4.125')
      })

      it('processes UGX 5 (500), partial capture UGX 3 (300), and partial refund UGX 2 (200) with exact persisted amounts', async () => {
        const { store } = setupPaymentStack(apiVersion)

        const sessionRes = await createSessionRoute(jsonRequest('/api/payment_gateways/sessions', {
          providerKey: 'stripe',
          amount: 5,
          currencyCode: 'UGX',
          captureMethod: 'manual',
        }))
        expect(sessionRes.status).toBe(201)
        const sessionBody = await sessionRes.json()

        const createReq = stripeTransport.requests.find((r) => r.method === 'POST' && r.path === '/v1/payment_intents')
        expect(createReq?.params.amount).toBe('500')
        expect(createReq?.params.currency).toBe('ugx')

        const storedTx = store.transactions.get(sessionBody.transactionId)!
        expect(storedTx.amount).toBe('5')
        expect(storedTx.capturedAmount).toBe('0')
        expect(storedTx.currencyCode).toBe('UGX')

        const captureRes = await capturePaymentRoute(jsonRequest('/api/payment_gateways/capture', {
          transactionId: sessionBody.transactionId,
          amount: 3,
          operationId: `cap-ugx-${apiVersion}`,
        }))
        expect(captureRes.status).toBe(200)
        expect(await captureRes.json()).toMatchObject({
          status: 'captured',
          capturedAmount: 3,
          capturedAmountExact: '3',
        })
        const captureReq = stripeTransport.requests.find((r) => r.method === 'POST' && r.path.endsWith('/capture'))
        expect(captureReq?.params.amount_to_capture).toBe('300')
        expect(storedTx.capturedAmount).toBe('3')

        const refundRes = await refundPaymentRoute(jsonRequest('/api/payment_gateways/refund', {
          transactionId: sessionBody.transactionId,
          amount: 2,
          operationId: `ref-ugx-${apiVersion}`,
        }))
        expect(refundRes.status).toBe(200)
        expect(await refundRes.json()).toMatchObject({
          status: 'partially_refunded',
          refundedAmount: 2,
          refundedAmountExact: '2',
        })
        const refundReq = stripeTransport.requests.find((r) => r.method === 'POST' && r.path === '/v1/refunds')
        expect(refundReq?.params.amount).toBe('200')
        expect(storedTx.amount).toBe('5')
        expect(storedTx.capturedAmount).toBe('3')
        expect(storedTx.unifiedStatus).toBe('partially_refunded')
      })
    },
  )

  it('recovers failed-then-retried keyed session creation for KWD 10.000 and UGX 5 without duplicate PaymentIntents', async () => {
    const { store, service } = setupPaymentStack('2025-02-24.acacia')

    for (const testCase of [
      { currencyCode: 'KWD', amount: 10, amountExact: '10.000', expectedWireAmount: '10000', expectedStoredAmount: '10' },
      { currencyCode: 'UGX', amount: 5, amountExact: '5', expectedWireAmount: '500', expectedStoredAmount: '5' },
    ]) {
      stripeTransport.reset()
      const paymentId = randomUUID()
      const idempotencyKey = `checkout-retry-${testCase.currencyCode}`

      // Attempt 1: controlled Stripe transport returns 503
      stripeTransport.queueFault({
        method: 'POST',
        pathPattern: /^\/v1\/payment_intents$/,
        statusCode: 503,
        errorMessage: 'temporary stripe outage',
      })
      await expect(service.createPaymentSession({
        providerKey: 'stripe',
        paymentId,
        idempotencyKey,
        amount: testCase.amount,
        amountExact: testCase.amountExact,
        currencyCode: testCase.currencyCode,
        captureMethod: 'manual',
        organizationId: SCOPE.organizationId,
        tenantId: SCOPE.tenantId,
      })).rejects.toThrow(/temporary stripe outage/)
      expect(stripeTransport.mutationCounts.createPaymentIntent).toBe(0)

      // Attempt 2: retry with the same idempotencyKey succeeds with the exact same Idempotency-Key header
      const created = await service.createPaymentSession({
        providerKey: 'stripe',
        paymentId,
        idempotencyKey,
        amount: testCase.amount,
        amountExact: testCase.amountExact,
        currencyCode: testCase.currencyCode,
        captureMethod: 'manual',
        organizationId: SCOPE.organizationId,
        tenantId: SCOPE.tenantId,
      })
      expect(stripeTransport.mutationCounts.createPaymentIntent).toBe(1)
      expect(created.transaction.amount).toBe(testCase.expectedStoredAmount)
      expect(created.transaction.capturedAmount).toBe('0')

      const createReqs = stripeTransport.requests.filter((r) => r.method === 'POST' && r.path === '/v1/payment_intents')
      expect(createReqs).toHaveLength(2)
      expect(createReqs[0].idempotencyKey).toBeTruthy()
      expect(createReqs[1].idempotencyKey).toBe(createReqs[0].idempotencyKey)
      expect(createReqs[1].params.amount).toBe(testCase.expectedWireAmount)

      // Attempt 3: replay after completion returns the persisted transaction with zero extra Stripe requests
      const replayed = await service.createPaymentSession({
        providerKey: 'stripe',
        paymentId,
        idempotencyKey,
        amount: testCase.amount,
        amountExact: testCase.amountExact,
        currencyCode: testCase.currencyCode,
        captureMethod: 'manual',
        organizationId: SCOPE.organizationId,
        tenantId: SCOPE.tenantId,
      })
      expect(replayed.transaction.id).toBe(created.transaction.id)
      expect(replayed.session.sessionId).toBe(created.session.sessionId)
      expect(stripeTransport.mutationCounts.createPaymentIntent).toBe(1)
      expect(stripeTransport.requests.filter((r) => r.method === 'POST' && r.path === '/v1/payment_intents')).toHaveLength(2)
      expect(store.transactions.get(created.transaction.id)?.amount).toBe(testCase.expectedStoredAmount)
    }
  })

  it('preserves exact persisted amounts and prevents duplicate Stripe mutations across failed-then-retried partial captures and refunds (KWD & UGX)', async () => {
    const { store } = setupPaymentStack('2025-02-24.acacia')

    for (const scenario of [
      {
        currencyCode: 'KWD',
        sessionAmount: '10.000',
        expectedSessionWire: '10000',
        expectedStoredAmount: '10',
        captureAmount: '4.125',
        expectedCaptureWire: '4125',
        expectedCapturedStored: '4.125',
        refundAmount: '1.250',
        expectedRefundWire: '1250',
        expectedRefundExact: '1.25',
      },
      {
        currencyCode: 'UGX',
        sessionAmount: 5,
        expectedSessionWire: '500',
        expectedStoredAmount: '5',
        captureAmount: 3,
        expectedCaptureWire: '300',
        expectedCapturedStored: '3',
        refundAmount: 2,
        expectedRefundWire: '200',
        expectedRefundExact: '2',
      },
    ]) {
      stripeTransport.reset()

      const sessionRes = await createSessionRoute(jsonRequest('/api/payment_gateways/sessions', {
        providerKey: 'stripe',
        amount: scenario.sessionAmount,
        currencyCode: scenario.currencyCode,
        captureMethod: 'manual',
      }))
      expect(sessionRes.status).toBe(201)
      const { transactionId } = await sessionRes.json()
      const readTx = () => store.transactions.get(transactionId)!
      expect(readTx().amount).toBe(scenario.expectedStoredAmount)

      const captureOpId = `cap-retry-${scenario.currencyCode}`

      // Capture attempt 1: provider transport returns 503 -> reservation released, capturedAmount restored to '0'
      stripeTransport.queueFault({
        method: 'POST',
        pathPattern: /^\/v1\/payment_intents\/[^/]+\/capture$/,
        statusCode: 503,
        errorMessage: 'capture transport failure',
      })
      const failedCapture1 = await capturePaymentRoute(jsonRequest('/api/payment_gateways/capture', {
        transactionId,
        amount: scenario.captureAmount,
        operationId: captureOpId,
      }))
      expect(failedCapture1.status).toBe(502)
      expect(readTx().capturedAmount).toBe('0')
      expect(readTx().unifiedStatus).toBe('authorized')
      expect(stripeTransport.mutationCounts.capturePaymentIntent).toBe(0)

      // Capture attempt 2: Stripe commits the capture, then local DB completion fails -> reservation held, no rollback to 0
      store.failNextOperationCommitOnce()
      const failedCapture2 = await capturePaymentRoute(jsonRequest('/api/payment_gateways/capture', {
        transactionId,
        amount: scenario.captureAmount,
        operationId: captureOpId,
      }))
      expect(failedCapture2.status).toBe(502)
      expect(stripeTransport.mutationCounts.capturePaymentIntent).toBe(1)
      expect(readTx().capturedAmount).toBe(scenario.expectedCapturedStored)
      expect(readTx().unifiedStatus).toBe('authorized')

      // Capture attempt 3: retry with the SAME operationId -> reuses reservation & Stripe Idempotency-Key (0 duplicate Stripe captures!)
      const succeededCapture = await capturePaymentRoute(jsonRequest('/api/payment_gateways/capture', {
        transactionId,
        amount: scenario.captureAmount,
        operationId: captureOpId,
      }))
      expect(succeededCapture.status).toBe(200)
      expect(await succeededCapture.json()).toMatchObject({
        status: 'captured',
        capturedAmountExact: scenario.expectedCapturedStored,
      })
      expect(stripeTransport.mutationCounts.capturePaymentIntent).toBe(1)
      expect(readTx().capturedAmount).toBe(scenario.expectedCapturedStored)
      expect(readTx().amount).toBe(scenario.expectedStoredAmount)
      expect(readTx().unifiedStatus).toBe('captured')

      const captureReqs = stripeTransport.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/capture'))
      expect(captureReqs).toHaveLength(3)
      expect(new Set(captureReqs.map((r) => r.idempotencyKey)).size).toBe(1)
      expect(captureReqs.every((r) => r.params.amount_to_capture === scenario.expectedCaptureWire)).toBe(true)

      // Capture attempt 4: completed replay returns cached response with zero additional Stripe HTTP requests
      const replayedCapture = await capturePaymentRoute(jsonRequest('/api/payment_gateways/capture', {
        transactionId,
        amount: scenario.captureAmount,
        operationId: captureOpId,
      }))
      expect(replayedCapture.status).toBe(200)
      expect(await replayedCapture.json()).toMatchObject({
        status: 'captured',
        capturedAmountExact: scenario.expectedCapturedStored,
      })
      expect(stripeTransport.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/capture'))).toHaveLength(3)
      expect(stripeTransport.mutationCounts.capturePaymentIntent).toBe(1)

      const refundOpId = `ref-retry-${scenario.currencyCode}`

      // Refund attempt 1: provider transport returns 503 -> transaction stays captured, capturedAmount untouched
      stripeTransport.queueFault({
        method: 'POST',
        pathPattern: /^\/v1\/refunds$/,
        statusCode: 503,
        errorMessage: 'refund transport failure',
      })
      const failedRefund1 = await refundPaymentRoute(jsonRequest('/api/payment_gateways/refund', {
        transactionId,
        amount: scenario.refundAmount,
        reason: 'requested_by_customer',
        operationId: refundOpId,
      }))
      expect(failedRefund1.status).toBe(502)
      expect(readTx().unifiedStatus).toBe('captured')
      expect(readTx().capturedAmount).toBe(scenario.expectedCapturedStored)
      expect(stripeTransport.mutationCounts.createRefund).toBe(0)

      // Refund attempt 2: Stripe creates the refund, then local DB completion fails
      store.failNextOperationCommitOnce()
      const failedRefund2 = await refundPaymentRoute(jsonRequest('/api/payment_gateways/refund', {
        transactionId,
        amount: scenario.refundAmount,
        reason: 'requested_by_customer',
        operationId: refundOpId,
      }))
      expect(failedRefund2.status).toBe(502)
      expect(stripeTransport.mutationCounts.createRefund).toBe(1)
      expect(readTx().unifiedStatus).toBe('captured')

      // Refund attempt 3: retry with the SAME operationId -> Stripe Idempotency-Key collapses duplicate refund!
      const succeededRefund = await refundPaymentRoute(jsonRequest('/api/payment_gateways/refund', {
        transactionId,
        amount: scenario.refundAmount,
        reason: 'requested_by_customer',
        operationId: refundOpId,
      }))
      expect(succeededRefund.status).toBe(200)
      expect(await succeededRefund.json()).toMatchObject({
        status: 'partially_refunded',
        refundedAmountExact: scenario.expectedRefundExact,
      })
      expect(stripeTransport.mutationCounts.createRefund).toBe(1)
      expect(readTx().unifiedStatus).toBe('partially_refunded')
      expect(readTx().amount).toBe(scenario.expectedStoredAmount)
      expect(readTx().capturedAmount).toBe(scenario.expectedCapturedStored)

      const refundReqs = stripeTransport.requests.filter((r) => r.method === 'POST' && r.path === '/v1/refunds')
      expect(refundReqs).toHaveLength(3)
      expect(new Set(refundReqs.map((r) => r.idempotencyKey)).size).toBe(1)
      expect(refundReqs.every((r) => r.params.amount === scenario.expectedRefundWire)).toBe(true)

      // Refund attempt 4: completed replay returns cached response with zero additional Stripe HTTP requests
      const replayedRefund = await refundPaymentRoute(jsonRequest('/api/payment_gateways/refund', {
        transactionId,
        amount: scenario.refundAmount,
        reason: 'requested_by_customer',
        operationId: refundOpId,
      }))
      expect(replayedRefund.status).toBe(200)
      expect(await replayedRefund.json()).toMatchObject({
        status: 'partially_refunded',
        refundedAmountExact: scenario.expectedRefundExact,
      })
      expect(stripeTransport.requests.filter((r) => r.method === 'POST' && r.path === '/v1/refunds')).toHaveLength(3)
      expect(stripeTransport.mutationCounts.createRefund).toBe(1)
    }
  })

  it('refuses unsupported currencies at the payment session boundary without contacting Stripe', async () => {
    const { store } = setupPaymentStack('2025-02-24.acacia')

    for (const currencyCode of ['IQD', 'LYD', 'CLF', 'XAU']) {
      const response = await createSessionRoute(jsonRequest('/api/payment_gateways/sessions', {
        providerKey: 'stripe',
        amount: 10,
        currencyCode,
        captureMethod: 'manual',
      }))
      expect(response.status).toBe(502)
    }

    expect(stripeTransport.requests).toHaveLength(0)
    expect(store.transactions.size).toBe(0)
  })
})
