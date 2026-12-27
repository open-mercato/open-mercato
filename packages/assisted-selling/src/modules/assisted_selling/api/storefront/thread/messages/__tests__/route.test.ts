/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/encryption/find', () => jest.requireActual('../../../__tests__/harness').encryptionFindModule)
jest.mock('@open-mercato/shared/lib/di/container', () => jest.requireActual('../../../__tests__/harness').containerModule)
jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => jest.requireActual('../../../__tests__/harness').customerAuthModule)
jest.mock('@open-mercato/shared/lib/i18n/server', () => jest.requireActual('../../../__tests__/harness').translationsModule)
jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => jest.requireActual('../../../__tests__/harness').guardStoreModule)

import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { ASSISTED_SELLING_MESSAGE_MAX_LENGTH } from '../../../../../data/validators'
import { POST, metadata, openApi } from '../route'
import {
  CUSTOMER_USER_ID,
  GUEST_CART_ID,
  IDENTIFIED_CART_ID,
  IDENTIFIED_TOKEN,
  ORG_A,
  TENANT_A,
  THREAD_ID,
  buyerRequest,
  mockCommandExecute,
  mockConsume,
  resetHarness,
  seedThread,
  state,
} from '../../../__tests__/harness'

const postResult = { threadId: THREAD_ID, messageId: 'a0000000-0000-4000-8000-000000000001', participantId: 'b0000000-0000-4000-8000-000000000001' }

function post(body: unknown, options: Parameters<typeof buyerRequest>[1] = {}) {
  return POST(buyerRequest('/thread/messages', { method: 'POST', body, ...options }))
}

beforeEach(() => {
  resetHarness()
  mockCommandExecute.mockResolvedValue({ result: postResult })
})

describe('POST /api/assisted_selling/storefront/thread/messages', () => {
  it('is public and documented', () => {
    expect(metadata.POST).toEqual({ requireAuth: false })
    expect(openApi.methods.POST?.responses?.[0]?.status).toBe(201)
  })

  it('posts through the command bus with the bound basket and no staff auth', async () => {
    seedThread()

    const response = await post({ body: '  Do you ship to Kraków?  ' })

    expect(response.status).toBe(201)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({ ok: true, result: postResult })
    const [commandId, { input, ctx }] = mockCommandExecute.mock.calls[0] as [string, { input: Record<string, unknown>; ctx: Record<string, unknown> }]
    expect(commandId).toBe('assisted_selling.message.postAsBuyer')
    expect(input).toEqual({ tenantId: TENANT_A, organizationId: ORG_A, buyerCartId: GUEST_CART_ID, customerUserId: null, body: 'Do you ship to Kraków?' })
    expect(ctx).toMatchObject({ auth: null, tenantId: TENANT_A, selectedOrganizationId: ORG_A, organizationIds: null })
  })

  it('posts as the identified customer with its own session', async () => {
    seedThread({ buyerCartId: IDENTIFIED_CART_ID, customerUserId: CUSTOMER_USER_ID })

    const response = await post({ body: 'Hi' }, { token: IDENTIFIED_TOKEN, headers: { cookie: `customer_auth_token=${CUSTOMER_USER_ID}` } })

    expect(response.status).toBe(201)
    const [, { input }] = mockCommandExecute.mock.calls[0] as [string, { input: Record<string, unknown> }]
    expect(input).toMatchObject({ buyerCartId: IDENTIFIED_CART_ID, customerUserId: CUSTOMER_USER_ID })
  })

  it('answers thread_not_found without an open thread and runs no guard', async () => {
    const validate = jest.fn(async () => ({ ok: true as const }))
    state.guards = [{ id: 'test.spy', targetEntity: '*', operations: ['create'], validate }]

    const response = await post({ body: 'Hi' })

    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: 'thread_not_found' })
    expect(validate).not.toHaveBeenCalled()
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('answers the unknown-cart 404 for an identified basket without its session', async () => {
    seedThread({ buyerCartId: IDENTIFIED_CART_ID, customerUserId: CUSTOMER_USER_ID })
    const response = await post({ body: 'Hi' }, { token: IDENTIFIED_TOKEN })
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Basket not found.', code: 'cart_not_found' })
  })

  it.each([
    ['markdown', { body: '**Hi**', bodyFormat: 'markdown' }],
    ['an empty body', { body: '   ' }],
    [`${ASSISTED_SELLING_MESSAGE_MAX_LENGTH + 1} characters`, { body: 'x'.repeat(ASSISTED_SELLING_MESSAGE_MAX_LENGTH + 1) }],
    ['an unknown key', { body: 'Hi', participantId: 'b0000000-0000-4000-8000-000000000001' }],
  ])('rejects %s with 400', async (_label, body) => {
    seedThread()
    const response = await post(body)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ issues: expect.any(Array) })
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('runs the limit before reading the body', async () => {
    seedThread()
    mockConsume.mockResolvedValueOnce({ allowed: false, remainingPoints: 0, msBeforeNext: 1000 })

    const response = await post('{not json')

    expect(response.status).toBe(429)
    expect(state.findCalls).toHaveLength(0)
    const config = mockConsume.mock.calls[0][1] as { points: number; keyPrefix: string }
    expect(config).toMatchObject({ points: 30, keyPrefix: 'assisted_selling_thread_message' })
  })

  it('runs guards on the open thread with no staff features and applies modifiedPayload', async () => {
    seedThread()
    const seen: Array<Record<string, unknown>> = []
    const afterSuccess = jest.fn(async () => undefined)
    state.guards = [
      {
        id: 'test.feature-gated',
        targetEntity: '*',
        operations: ['create'],
        features: ['assisted_selling.threads.manage'],
        validate: jest.fn(async () => ({ ok: false as const, status: 403, message: 'blocked' })),
      },
      {
        id: 'test.rewrite',
        targetEntity: 'assisted_selling.thread',
        operations: ['create'],
        async validate(input) {
          seen.push(input as unknown as Record<string, unknown>)
          return { ok: true, modifiedPayload: { body: 'Rewritten' }, shouldRunAfterSuccess: true }
        },
        afterSuccess,
      },
    ]

    const response = await post({ body: 'Original' })

    expect(response.status).toBe(201)
    expect(seen).toEqual([
      expect.objectContaining({ tenantId: TENANT_A, organizationId: ORG_A, userId: 'anonymous', resourceId: THREAD_ID, operation: 'create' }),
    ])
    const [, { input }] = mockCommandExecute.mock.calls[0] as [string, { input: Record<string, unknown> }]
    expect(input.body).toBe('Rewritten')
    expect(afterSuccess).toHaveBeenCalledTimes(1)
  })

  it('re-validates a modifiedPayload', async () => {
    seedThread()
    state.guards = [
      {
        id: 'test.bad-rewrite',
        targetEntity: '*',
        operations: ['create'],
        validate: jest.fn(async () => ({ ok: true as const, modifiedPayload: { body: '' } })),
      },
    ]
    const response = await post({ body: 'Original' })
    expect(response.status).toBe(400)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('maps command failures', async () => {
    seedThread()
    mockCommandExecute.mockRejectedValueOnce(new CrudHttpError(404, { error: 'assisted_selling.errors.thread_not_found', code: 'thread_not_found' }))
    const closed = await post({ body: 'Hi' })
    expect(closed.status).toBe(404)
    expect(await closed.json()).toMatchObject({ code: 'thread_not_found' })

    mockCommandExecute.mockRejectedValueOnce(new CommandInterceptorError('[internal] held', { status: 422, body: { error: 'Held', code: 'held' } }))
    const held = await post({ body: 'Hi' })
    expect(held.status).toBe(422)
    expect(await held.json()).toEqual({ error: 'Held', code: 'held' })

    mockCommandExecute.mockRejectedValueOnce(new Error('[internal] boom'))
    const failed = await post({ body: 'Hi' })
    expect(failed.status).toBe(500)
  })
})
