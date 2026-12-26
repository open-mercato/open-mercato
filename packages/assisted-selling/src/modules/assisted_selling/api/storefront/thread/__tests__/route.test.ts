/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => jest.requireActual('../../__tests__/harness').encryptionFindModule)
jest.mock('@open-mercato/shared/lib/di/container', () => jest.requireActual('../../__tests__/harness').containerModule)
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => jest.requireActual('../../__tests__/harness').customerAuthModule)
jest.mock('@open-mercato/shared/lib/i18n/server', () => jest.requireActual('../../__tests__/harness').translationsModule)
jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => jest.requireActual('../../__tests__/harness').guardStoreModule)

import { User } from '@open-mercato/core/modules/auth/data/entities'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { AssistedSellingMessage, AssistedSellingParticipant, AssistedSellingProposal } from '../../../../data/entities'
import { GET, POST, metadata, openApi } from '../route'
import {
  AT,
  CUSTOMER_USER_ID,
  FORMER_REP_ID,
  GUEST_CART_ID,
  IDENTIFIED_CART_ID,
  IDENTIFIED_TOKEN,
  ORG_A,
  REP_ID,
  STORE_A,
  TENANT_A,
  THREAD_ID,
  buyerRequest,
  mockCommandExecute,
  mockConsume,
  readCalls,
  resetHarness,
  seedMessage,
  seedParticipant,
  seedProposal,
  seedThread,
  seedUser,
  state,
} from '../../__tests__/harness'

const UNKNOWN_CART = { error: 'Basket not found.', code: 'cart_not_found' }

function messageId(index: number): string {
  return `a0000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

beforeEach(() => {
  resetHarness()
})

describe('GET /api/assisted_selling/storefront/thread', () => {
  it('is public and documented', () => {
    expect(metadata.GET).toEqual({ requireAuth: false })
    expect(openApi.methods.GET?.responses?.[0]?.status).toBe(200)
  })

  it('answers the uniform unknown-cart 404 without a token', async () => {
    const response = await GET(buyerRequest('/thread', { token: null }))
    expect(response.status).toBe(404)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual(UNKNOWN_CART)
  })

  it('answers thread_not_found when the basket has no open thread', async () => {
    seedThread({ status: 'closed' })
    const response = await GET(buyerRequest('/thread'))
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: 'thread_not_found' })
  })

  it('returns participants with role labels and no actor id, messages oldest first, and proposal ids', async () => {
    seedThread()
    seedParticipant('b0000000-0000-4000-8000-000000000001', { joinedAt: new Date('2026-12-01T10:00:00.000Z') })
    seedParticipant('b0000000-0000-4000-8000-000000000002', { actorType: 'rep', actorId: REP_ID, joinedAt: new Date('2026-12-01T10:01:00.000Z') })
    seedParticipant('b0000000-0000-4000-8000-000000000003', { actorType: 'rep', actorId: FORMER_REP_ID, joinedAt: new Date('2026-12-01T10:02:00.000Z') })
    seedParticipant('b0000000-0000-4000-8000-000000000004', { actorType: 'rep', actorId: 'gone', deletedAt: AT })
    seedUser(REP_ID)
    seedUser(FORMER_REP_ID, { deletedAt: AT })
    seedMessage(messageId(2), { sentAt: new Date('2026-12-01T10:03:00.000Z'), participantId: 'b0000000-0000-4000-8000-000000000002', body: 'Second' })
    seedMessage(messageId(1), { sentAt: new Date('2026-12-01T10:02:00.000Z'), participantId: 'b0000000-0000-4000-8000-000000000001', body: 'First' })
    seedMessage(messageId(3), { sentAt: new Date('2026-12-01T10:04:00.000Z'), deletedAt: AT })
    seedProposal('c1000000-0000-4000-8000-000000000001')

    const response = await GET(buyerRequest('/thread'))

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const body = await response.json()
    expect(body.thread).toEqual({
      id: THREAD_ID,
      status: 'open',
      modeSnapshot: 'rep',
      lastActivityAt: AT.toISOString(),
      createdAt: AT.toISOString(),
      updatedAt: '2026-12-01T10:05:00.000Z',
    })
    expect(body.participants.map((participant: Record<string, unknown>) => participant.displayLabel)).toEqual([
      'Guest',
      'Team member',
      'Former team member',
    ])
    for (const participant of body.participants) {
      expect(participant).not.toHaveProperty('actorId')
      expect(Object.keys(participant).sort()).toEqual(['actorType', 'displayLabel', 'displayName', 'id', 'joinedAt', 'leftAt'])
    }
    expect(JSON.stringify(body)).not.toContain(REP_ID)
    expect(body.messages.map((message: Record<string, unknown>) => message.body)).toEqual(['First', 'Second'])
    expect(body.messages[0]).toEqual({
      id: messageId(1),
      participantId: 'b0000000-0000-4000-8000-000000000001',
      body: 'First',
      bodyFormat: 'text',
      proposalId: null,
      sentAt: '2026-12-01T10:02:00.000Z',
    })
    expect(body.messagesTruncated).toBe(false)
    expect(body.proposalIds).toEqual(['c1000000-0000-4000-8000-000000000001'])

    const [proposalRead] = readCalls(AssistedSellingProposal)
    expect(proposalRead.options).toMatchObject({ fields: ['id'] })
    const [userRead] = readCalls(User)
    expect((userRead.where.id as { $in: string[] }).$in.sort()).toEqual([FORMER_REP_ID, REP_ID].sort())
  })

  it('shows a staff-opened thread with the rep and the opening message, and labels a customer (S6)', async () => {
    seedThread({ buyerCartId: IDENTIFIED_CART_ID, customerUserId: CUSTOMER_USER_ID })
    seedParticipant('b0000000-0000-4000-8000-000000000011', { actorType: 'rep', actorId: REP_ID })
    seedParticipant('b0000000-0000-4000-8000-000000000012', { actorId: CUSTOMER_USER_ID, joinedAt: new Date('2026-12-01T10:06:00.000Z') })
    seedUser(REP_ID)
    seedMessage(messageId(9), { participantId: 'b0000000-0000-4000-8000-000000000011', body: 'Hello, I prepared an offer for you.' })

    const response = await GET(buyerRequest('/thread', { token: IDENTIFIED_TOKEN, headers: { cookie: `customer_auth_token=${CUSTOMER_USER_ID}` } }))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.participants.map((participant: Record<string, unknown>) => [participant.actorType, participant.displayLabel])).toEqual([
      ['rep', 'Team member'],
      ['buyer', 'Customer'],
    ])
    expect(body.messages).toEqual([expect.objectContaining({ participantId: 'b0000000-0000-4000-8000-000000000011', body: 'Hello, I prepared an offer for you.' })])
    expect(JSON.stringify(body)).not.toContain(CUSTOMER_USER_ID)
  })

  it('returns the newest 100 messages oldest first and flags the truncation (D-AS5-1)', async () => {
    seedThread()
    for (let index = 0; index < 101; index += 1) {
      seedMessage(messageId(index), { sentAt: new Date(AT.getTime() + index * 1000), body: `m${index}` })
    }

    const body = await (await GET(buyerRequest('/thread'))).json()

    expect(body.messages).toHaveLength(100)
    expect(body.messages[0].body).toBe('m1')
    expect(body.messages[99].body).toBe('m100')
    expect(body.messagesTruncated).toBe(true)
    const [messageRead] = readCalls(AssistedSellingMessage)
    expect(messageRead.options).toMatchObject({ orderBy: { sentAt: 'DESC', id: 'DESC' }, limit: 101 })
  })

  it('does not flag exactly 100 messages as truncated', async () => {
    seedThread()
    for (let index = 0; index < 100; index += 1) {
      seedMessage(messageId(index), { sentAt: new Date(AT.getTime() + index * 1000) })
    }
    const body = await (await GET(buyerRequest('/thread'))).json()
    expect(body.messages).toHaveLength(100)
    expect(body.messagesTruncated).toBe(false)
  })

  it('serves an identified basket only to its own customer session', async () => {
    seedThread({ buyerCartId: IDENTIFIED_CART_ID, customerUserId: CUSTOMER_USER_ID })

    const anonymous = await GET(buyerRequest('/thread', { token: IDENTIFIED_TOKEN }))
    expect(anonymous.status).toBe(404)
    expect(await anonymous.json()).toEqual(UNKNOWN_CART)

    const own = await GET(buyerRequest('/thread', { token: IDENTIFIED_TOKEN, headers: { authorization: `Bearer ${CUSTOMER_USER_ID}` } }))
    expect(own.status).toBe(200)
  })

  it('answers 429 with Retry-After and no-store, and reads nothing', async () => {
    mockConsume.mockResolvedValueOnce({ allowed: false, remainingPoints: 0, msBeforeNext: 4200 })

    const response = await GET(buyerRequest('/thread'))

    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('5')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(state.findCalls).toHaveLength(0)
  })

  it('answers 503 rate_limiter_unavailable when the limiter is degraded', async () => {
    mockConsume.mockResolvedValueOnce({ allowed: true, degraded: true, remainingPoints: 0, msBeforeNext: 0 })
    const response = await GET(buyerRequest('/thread'))
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ code: 'rate_limiter_unavailable' })
  })

  it('limits by IP and by a digest of the token, never the raw token', async () => {
    await GET(buyerRequest('/thread'))
    const keys = mockConsume.mock.calls.map((call) => call[0])
    expect(keys[0]).toBe('ip:203.0.113.7')
    expect(keys[1]).toMatch(/^token:[0-9a-f]{64}$/)
  })
})

describe('POST /api/assisted_selling/storefront/thread', () => {
  const openResult = { threadId: THREAD_ID, status: 'open', alreadyOpen: false }

  it('runs the open command with the bound basket and no staff auth, answering 201', async () => {
    mockCommandExecute.mockResolvedValueOnce({ result: openResult })

    const response = await POST(buyerRequest('/thread', { method: 'POST', body: {} }))

    expect(response.status).toBe(201)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({ ok: true, result: openResult })
    const [commandId, { input, ctx }] = mockCommandExecute.mock.calls[0] as [string, { input: Record<string, unknown>; ctx: Record<string, unknown> }]
    expect(commandId).toBe('assisted_selling.thread.openAsBuyer')
    expect(input).toEqual({
      tenantId: TENANT_A,
      organizationId: ORG_A,
      storeId: STORE_A,
      buyerCartId: GUEST_CART_ID,
      basketStatus: 'active',
      customerId: null,
      customerUserId: null,
    })
    expect(ctx).toMatchObject({ auth: null, tenantId: TENANT_A, selectedOrganizationId: ORG_A, organizationIds: null })
  })

  it('answers 200 for the already open thread', async () => {
    mockCommandExecute.mockResolvedValueOnce({ result: { ...openResult, alreadyOpen: true } })
    const response = await POST(buyerRequest('/thread', { method: 'POST' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ result: { alreadyOpen: true } })
  })

  it('rejects a non-empty body with 400 before the command', async () => {
    const response = await POST(buyerRequest('/thread', { method: 'POST', body: { cartId: GUEST_CART_ID } }))
    expect(response.status).toBe(400)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('answers the unknown-cart 404 before the guards for an unknown token', async () => {
    const validate = jest.fn(async () => ({ ok: true as const }))
    state.guards = [{ id: 'test.spy', targetEntity: '*', operations: ['create'], validate }]

    const response = await POST(buyerRequest('/thread', { method: 'POST', token: 'nope' }))

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual(UNKNOWN_CART)
    expect(validate).not.toHaveBeenCalled()
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('runs mutation guards with no staff features and the basket scope', async () => {
    const seen: Array<Record<string, unknown>> = []
    state.guards = [
      {
        id: 'test.feature-gated',
        targetEntity: '*',
        operations: ['create'],
        features: ['assisted_selling.threads.manage'],
        validate: jest.fn(async () => ({ ok: false as const, status: 403, message: 'blocked' })),
      },
      {
        id: 'test.record',
        targetEntity: 'assisted_selling.thread',
        operations: ['create'],
        async validate(input) {
          seen.push(input as unknown as Record<string, unknown>)
          return { ok: true }
        },
      },
    ]
    mockCommandExecute.mockResolvedValueOnce({ result: openResult })

    const response = await POST(buyerRequest('/thread', { method: 'POST' }))

    expect(response.status).toBe(201)
    expect(seen).toEqual([expect.objectContaining({ tenantId: TENANT_A, organizationId: ORG_A, resourceKind: 'assisted_selling.thread', operation: 'create' })])
  })

  it('answers a blocking guard without running the command', async () => {
    state.guards = [{ id: 'test.block', targetEntity: '*', operations: ['create'], validate: jest.fn(async () => ({ ok: false as const, status: 423, message: 'Locked' })) }]
    const response = await POST(buyerRequest('/thread', { method: 'POST' }))
    expect(response.status).toBe(423)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('maps a command 409 and a command interceptor rejection', async () => {
    mockCommandExecute.mockRejectedValueOnce(new CrudHttpError(409, { error: 'assisted_selling.errors.assisted_selling_unavailable', code: 'assisted_selling_unavailable' }))
    const unavailable = await POST(buyerRequest('/thread', { method: 'POST' }))
    expect(unavailable.status).toBe(409)
    expect(await unavailable.json()).toMatchObject({ code: 'assisted_selling_unavailable' })

    mockCommandExecute.mockRejectedValueOnce(new CommandInterceptorError('[internal] held', { status: 422, body: { error: 'Held', code: 'held' } }))
    const held = await POST(buyerRequest('/thread', { method: 'POST' }))
    expect(held.status).toBe(422)
    expect(await held.json()).toEqual({ error: 'Held', code: 'held' })
  })

  it('answers 500 without detail for an unexpected failure', async () => {
    mockCommandExecute.mockRejectedValueOnce(new Error('[internal] database down'))
    const response = await POST(buyerRequest('/thread', { method: 'POST' }))
    expect(response.status).toBe(500)
    expect(JSON.stringify(await response.json())).not.toContain('database')
  })

  it('uses the open bucket', async () => {
    mockCommandExecute.mockResolvedValueOnce({ result: openResult })
    await POST(buyerRequest('/thread', { method: 'POST' }))
    const config = mockConsume.mock.calls[0][1] as { points: number; keyPrefix: string }
    expect(config).toMatchObject({ points: 10, keyPrefix: 'assisted_selling_thread_open' })
  })
})
