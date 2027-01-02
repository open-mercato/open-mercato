const mockEmit = jest.fn(async (..._args: unknown[]) => undefined)

jest.mock('../../events', () => ({ emitAssistedSellingEvent: (...args: unknown[]) => mockEmit(...args) }))
jest.mock('../../lib/settings', () => ({ resolveEffectiveAssistedSellingSettings: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
  ),
}))

import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { AssistedSellingMessage, AssistedSellingParticipant, AssistedSellingThread } from '../../data/entities'
import { resolveEffectiveAssistedSellingSettings } from '../../lib/settings'
import { openThreadCommand } from '../threads'

const resolveSettingsMock = resolveEffectiveAssistedSellingSettings as jest.MockedFunction<typeof resolveEffectiveAssistedSellingSettings>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const CART_ORG_ID = '88888888-8888-4888-8888-888888888888'
const OTHER_ORG_ID = '99999999-9999-4999-8999-999999999999'
const STORE_ID = '33333333-3333-4333-8333-333333333333'
const CART_ID = '44444444-4444-4444-8444-444444444444'
const REP_USER_ID = '55555555-5555-4555-8555-555555555555'

type Row = Record<string, unknown> & { __key?: string }
type StoreKey = 'threads' | 'participants' | 'messages' | 'users'

function storeKeyFor(entity: unknown): StoreKey {
  if (entity === AssistedSellingThread) return 'threads'
  if (entity === AssistedSellingParticipant) return 'participants'
  if (entity === AssistedSellingMessage) return 'messages'
  if (entity === User) return 'users'
  throw new Error(`[internal] unexpected entity in fake em: ${String(entity)}`)
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => (row[key] ?? null) === (value ?? null))
}

function makeFakeEm(seed: Partial<Record<StoreKey, Row[]>> = {}, flushError?: unknown) {
  const stores: Record<StoreKey, Row[]> = {
    threads: [...(seed.threads ?? [])],
    participants: [],
    messages: [],
    users: [...(seed.users ?? [])],
  }
  const pending: Row[] = []
  const em = {
    create: jest.fn((entity: unknown, data: Row) => ({ ...data, __key: storeKeyFor(entity) })),
    persist: jest.fn((row: Row) => {
      pending.push(row)
    }),
    flush: jest.fn(async () => {
      if (flushError) throw flushError
      for (const row of pending.splice(0)) stores[row.__key as StoreKey].push(row)
    }),
    findOne: jest.fn(async (entity: unknown, where: Row) => stores[storeKeyFor(entity)].find((row) => matches(row, where)) ?? null),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    isInTransaction: jest.fn(() => false),
    fork: jest.fn(),
  }
  em.fork.mockImplementation(() => em)
  return { em, stores }
}

function makeRbac(grantedFeatures: string[]) {
  return {
    userHasAllFeatures: jest.fn(async (_userId: string, required: string[], _scope: unknown) =>
      required.every((feature) =>
        grantedFeatures.some((granted) => granted === feature || (granted.endsWith('.*') && feature.startsWith(granted.slice(0, -1)))),
      ),
    ),
  }
}

const activeCart = {
  id: CART_ID,
  tenantId: TENANT_ID,
  organizationId: CART_ORG_ID,
  storeId: STORE_ID,
  kind: 'basket',
  status: 'active',
  customerId: null,
  customerUserId: null,
}

function makeCartService(cart: Row | null) {
  return {
    getForOrganizations: jest.fn(async (input: { organizationIds: string[] | null; cartId: string }) => {
      if (!cart || cart.id !== input.cartId) return null
      if (Array.isArray(input.organizationIds) && !input.organizationIds.includes(String(cart.organizationId))) return null
      return cart
    }),
  }
}

function makeCtx(options: {
  em: unknown
  rbac?: ReturnType<typeof makeRbac> | null
  cartService?: unknown
  userId?: string | null
  organizationIds?: string[] | null
}): CommandRuntimeContext {
  const services: Record<string, unknown> = {
    em: options.em,
    rbacService: options.rbac === undefined ? makeRbac(['assisted_selling.*', 'cart.*']) : options.rbac,
  }
  if (options.cartService !== undefined) services.cartService = options.cartService
  return {
    container: {
      resolve: (name: string) => {
        if (!(name in services)) {
          throw Object.assign(new Error(`Could not resolve '${name}'.`), { name: 'AwilixResolutionError' })
        }
        return services[name]
      },
    },
    auth: options.userId === null ? null : { sub: options.userId ?? REP_USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
    selectedOrganizationId: ORG_ID,
    organizationIds: options.organizationIds === undefined ? [ORG_ID, CART_ORG_ID] : options.organizationIds,
    organizationScope: null,
  } as unknown as CommandRuntimeContext
}

const repUser = { id: REP_USER_ID, tenantId: TENANT_ID, deletedAt: null, name: 'Rep One', email: 'rep@example.com' }
const baseInput = { tenantId: TENANT_ID, cartId: CART_ID }

function settings(mode: 'rep' | 'off') {
  return { mode, proposalTtlSeconds: 259200, maxProposalLines: 50, conversationRetentionDays: 365, idleCloseDays: 30 }
}

async function rejection(promise: Promise<unknown>) {
  const error = await promise.catch((err: unknown) => err)
  expect(isCrudHttpError(error)).toBe(true)
  return error as { status: number; body: Record<string, unknown> }
}

describe('assisted_selling.thread.open', () => {
  beforeEach(() => {
    mockEmit.mockClear()
    resolveSettingsMock.mockReset()
    resolveSettingsMock.mockResolvedValue(settings('rep'))
  })

  it('opens a thread in the cart organization with the rep and the opening message', async () => {
    const { em, stores } = makeFakeEm({ users: [repUser] })
    const cartService = makeCartService(activeCart)

    const result = await openThreadCommand.execute({ ...baseInput, message: '  Four more units get the tier price  ' }, makeCtx({ em, cartService }))

    expect(result).toMatchObject({ organizationId: CART_ORG_ID, storeId: STORE_ID, buyerCartId: CART_ID, status: 'open', modeSnapshot: 'rep' })
    expect(result.messageId).toEqual(expect.any(String))
    expect(cartService.getForOrganizations).toHaveBeenCalledWith({ tenantId: TENANT_ID, organizationIds: [ORG_ID, CART_ORG_ID], cartId: CART_ID })
    expect(stores.threads).toHaveLength(1)
    expect(stores.participants).toEqual([expect.objectContaining({ actorType: 'rep', actorId: REP_USER_ID, displayName: 'Rep One', organizationId: CART_ORG_ID })])
    expect(stores.messages).toEqual([expect.objectContaining({ body: 'Four more units get the tier price', participantId: result.participantId })])
    expect(resolveSettingsMock).toHaveBeenCalledWith(expect.anything(), { tenantId: TENANT_ID, organizationId: CART_ORG_ID, storeId: STORE_ID })
  })

  it('opens as the user an API key acts for and refuses a key without a user (D-AS3-2)', async () => {
    const { em, stores } = makeFakeEm({ users: [repUser] })
    const ctx = makeCtx({ em, cartService: makeCartService(activeCart) })
    const keyAuth = { sub: 'api_key:88888888-8888-4888-8888-888888888888', tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: true }

    await openThreadCommand.execute(baseInput, { ...ctx, auth: { ...keyAuth, userId: REP_USER_ID } } as CommandRuntimeContext)
    expect(stores.threads).toEqual([expect.objectContaining({ assignedActorId: REP_USER_ID })])
    expect(stores.participants).toEqual([expect.objectContaining({ actorId: REP_USER_ID })])

    const error = await rejection(openThreadCommand.execute(baseInput, { ...ctx, auth: keyAuth } as CommandRuntimeContext))
    expect(error.status).toBe(403)
    expect(stores.threads).toHaveLength(1)
  })

  it('assigns the opener as the thread owner (RL-67)', async () => {
    const { em, stores } = makeFakeEm({ users: [repUser] })

    await openThreadCommand.execute(baseInput, makeCtx({ em, cartService: makeCartService(activeCart) }))

    expect(stores.threads).toEqual([expect.objectContaining({ assignedActorId: REP_USER_ID })])
  })

  it.each([undefined, '', '   '])('writes no message row and emits no message.posted for message %p', async (message) => {
    const { em, stores } = makeFakeEm({ users: [repUser] })

    const result = await openThreadCommand.execute({ ...baseInput, message }, makeCtx({ em, cartService: makeCartService(activeCart) }))

    expect(result.messageId).toBeNull()
    expect(stores.messages).toHaveLength(0)
    expect(mockEmit.mock.calls.map((call) => call[0])).toEqual(['assisted_selling.thread.opened', 'assisted_selling.participant.joined'])
  })

  it('emits each event with the trusted scope as options and ids only in the payload', async () => {
    const { em } = makeFakeEm({ users: [repUser] })

    const result = await openThreadCommand.execute({ ...baseInput, message: 'Hello' }, makeCtx({ em, cartService: makeCartService(activeCart) }))

    expect(mockEmit.mock.calls.map((call) => call[0])).toEqual([
      'assisted_selling.thread.opened',
      'assisted_selling.participant.joined',
      'assisted_selling.message.posted',
    ])
    for (const [, payload, options] of mockEmit.mock.calls) {
      expect(options).toEqual({ tenantId: TENANT_ID, organizationId: CART_ORG_ID })
      expect(payload).toMatchObject({ threadId: result.threadId, tenantId: TENANT_ID, organizationId: CART_ORG_ID })
      expect(JSON.stringify(payload)).not.toContain('Hello')
      expect(JSON.stringify(payload)).not.toContain('Rep One')
    }
  })

  it('checks both features in the cart organization', async () => {
    const { em } = makeFakeEm({ users: [repUser] })
    const rbac = makeRbac(['assisted_selling.threads.participate', 'cart.carts.view'])

    await openThreadCommand.execute(baseInput, makeCtx({ em, rbac, cartService: makeCartService(activeCart) }))

    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(
      REP_USER_ID,
      ['assisted_selling.threads.participate', 'cart.carts.view'],
      { tenantId: TENANT_ID, organizationId: CART_ORG_ID },
    )
  })

  it('accepts wildcard grants and refuses a missing feature with 403', async () => {
    const wildcard = makeFakeEm({ users: [repUser] })
    await expect(
      openThreadCommand.execute(baseInput, makeCtx({ em: wildcard.em, rbac: makeRbac(['assisted_selling.*', 'cart.*']), cartService: makeCartService(activeCart) })),
    ).resolves.toMatchObject({ status: 'open' })

    const { em, stores } = makeFakeEm({ users: [repUser] })
    const error = await rejection(
      openThreadCommand.execute(baseInput, makeCtx({ em, rbac: makeRbac(['assisted_selling.threads.participate']), cartService: makeCartService(activeCart) })),
    )
    expect(error.status).toBe(403)
    expect(stores.threads).toHaveLength(0)
  })

  it('answers 404 for a cart outside the caller organizations or a proposal cart', async () => {
    const { em } = makeFakeEm()
    const outside = await rejection(
      openThreadCommand.execute(baseInput, makeCtx({ em, cartService: makeCartService(activeCart), organizationIds: [OTHER_ORG_ID] })),
    )
    expect(outside).toMatchObject({ status: 404, body: { error: 'assisted_selling.errors.cart_not_found', code: 'cart_not_found' } })

    const leakedCartService = { getForOrganizations: jest.fn(async () => activeCart) }
    const defenseInDepth = await rejection(
      openThreadCommand.execute(baseInput, makeCtx({ em, cartService: leakedCartService, organizationIds: [OTHER_ORG_ID] })),
    )
    expect(defenseInDepth).toMatchObject({ status: 404, body: { error: 'assisted_selling.errors.cart_not_found', code: 'cart_not_found' } })

    const emptyScope = await rejection(
      openThreadCommand.execute(baseInput, makeCtx({ em, cartService: leakedCartService, organizationIds: [] })),
    )
    expect(emptyScope).toMatchObject({ status: 403, body: { error: 'assisted_selling.errors.forbidden', code: 'forbidden' } })

    const proposal = await rejection(
      openThreadCommand.execute(baseInput, makeCtx({ em, cartService: makeCartService({ ...activeCart, kind: 'proposal' }) })),
    )
    expect(proposal.status).toBe(404)
  })

  it('answers 503 cart_read_unavailable when getForOrganizations is missing', async () => {
    const { em } = makeFakeEm()
    const missingMember = await rejection(openThreadCommand.execute(baseInput, makeCtx({ em, cartService: {} })))
    expect(missingMember).toMatchObject({ status: 503, body: { code: 'cart_read_unavailable' } })

    const unregistered = await rejection(openThreadCommand.execute(baseInput, makeCtx({ em })))
    expect(unregistered).toMatchObject({ status: 503, body: { code: 'cart_read_unavailable' } })
  })

  it('refuses a cross-tenant input before reading the cart', async () => {
    const { em } = makeFakeEm()
    const cartService = makeCartService(activeCart)
    const error = await rejection(openThreadCommand.execute({ ...baseInput, tenantId: OTHER_ORG_ID }, makeCtx({ em, cartService })))
    expect(error.status).toBe(404)
    expect(cartService.getForOrganizations).not.toHaveBeenCalled()
  })

  it('answers 409 cart_not_active with the cart status', async () => {
    const { em } = makeFakeEm()
    const error = await rejection(
      openThreadCommand.execute(baseInput, makeCtx({ em, cartService: makeCartService({ ...activeCart, status: 'locked' }) })),
    )
    expect(error).toMatchObject({ status: 409, body: { code: 'cart_not_active', status: 'locked' } })
  })

  it('answers 400 store_required for a basket without a store', async () => {
    const { em } = makeFakeEm()
    const error = await rejection(
      openThreadCommand.execute(baseInput, makeCtx({ em, cartService: makeCartService({ ...activeCart, storeId: null }) })),
    )
    expect(error).toMatchObject({ status: 400, body: { code: 'store_required' } })
  })

  it('answers 409 thread_already_open with the existing thread id', async () => {
    const existing = { id: 'existing-thread', tenantId: TENANT_ID, organizationId: CART_ORG_ID, buyerCartId: CART_ID, status: 'open', deletedAt: null }
    const { em } = makeFakeEm({ threads: [existing] })
    const error = await rejection(openThreadCommand.execute(baseInput, makeCtx({ em, cartService: makeCartService(activeCart) })))
    expect(error).toMatchObject({ status: 409, body: { code: 'thread_already_open', threadId: 'existing-thread' } })
  })

  it.each([
    ['mode off', settings('off')],
    ['no settings row (defaults to off)', settings('off')],
  ])('answers 409 assisted_selling_unavailable for %s', async (_label, effective) => {
    resolveSettingsMock.mockResolvedValueOnce(effective)
    const { em, stores } = makeFakeEm({ users: [repUser] })
    const error = await rejection(openThreadCommand.execute(baseInput, makeCtx({ em, cartService: makeCartService(activeCart) })))
    expect(error).toMatchObject({ status: 409, body: { code: 'assisted_selling_unavailable' } })
    expect(stores.threads).toHaveLength(0)
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('stores a NULL display name when the rep has no name', async () => {
    const { em, stores } = makeFakeEm({ users: [{ ...repUser, name: '  ' }] })
    await openThreadCommand.execute(baseInput, makeCtx({ em, cartService: makeCartService(activeCart) }))
    expect(stores.participants[0].displayName).toBeNull()
  })

  it('maps a lost open race to 409 thread_already_open with the winner id', async () => {
    const violation = Object.assign(new Error('duplicate key value violates unique constraint "assisted_selling_threads_open_buyer_cart_unique_idx"'), {
      code: '23505',
      constraint: 'assisted_selling_threads_open_buyer_cart_unique_idx',
    })
    const { em, stores } = makeFakeEm({ users: [repUser] }, violation)
    em.flush.mockImplementationOnce(async () => {
      stores.threads.push({ id: 'winner-thread', tenantId: TENANT_ID, organizationId: CART_ORG_ID, buyerCartId: CART_ID, status: 'open', deletedAt: null })
      throw violation
    })

    const error = await rejection(openThreadCommand.execute(baseInput, makeCtx({ em, cartService: makeCartService(activeCart) })))
    expect(error).toMatchObject({ status: 409, body: { code: 'thread_already_open', threadId: 'winner-thread' } })
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('rethrows any other unique violation', async () => {
    const violation = Object.assign(new Error('duplicate key value violates unique constraint "assisted_selling_participants_thread_actor_unique_idx"'), {
      code: '23505',
      constraint: 'assisted_selling_participants_thread_actor_unique_idx',
    })
    const { em } = makeFakeEm({ users: [repUser] }, violation)

    const error = await openThreadCommand.execute(baseInput, makeCtx({ em, cartService: makeCartService(activeCart) })).catch((err: unknown) => err)
    expect(error).toBe(violation)
    expect(isCrudHttpError(error)).toBe(false)
  })
})
