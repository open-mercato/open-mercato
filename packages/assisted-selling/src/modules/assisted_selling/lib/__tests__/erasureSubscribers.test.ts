const mockEmit = jest.fn(async (..._args: unknown[]) => undefined)
const mockReport = jest.fn()

jest.mock('../../events', () => ({ emitAssistedSellingEvent: (...args: unknown[]) => mockEmit(...args) }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: (...args: unknown[]) => mockReport(...args) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => {
  const store = jest.requireActual('./conversationStore')
  return { findWithDecryption: jest.fn(store.findWithDecryptionThroughStore) }
})

import {
  AssistedSellingMessage,
  AssistedSellingParticipant,
  AssistedSellingProposal,
  AssistedSellingThread,
} from '../../data/entities'
import {
  handleAuthUserDeletedErasure,
  handleCartPurgedErasure,
  handleCustomerAccountsUserDeletedErasure,
} from '../erasureSubscribers'
import cartPurgedSubscriber, { metadata as cartPurgedMeta } from '../../subscribers/cart-purged-erasure'
import customerUserDeletedSubscriber, { metadata as customerUserDeletedMeta } from '../../subscribers/customer-accounts-user-deleted-erasure'
import authUserDeletedSubscriber, { metadata as authUserDeletedMeta } from '../../subscribers/auth-user-deleted-erasure'
import {
  ORG_A,
  ORG_B,
  TENANT_A,
  TENANT_B,
  createConversationStore,
  message,
  participant,
  proposal,
  thread,
} from './conversationStore'

const BASKET = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OTHER_BASKET = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const BUYER = '44444444-4444-4444-8444-444444444444'
const REP = '66666666-6666-4666-8666-666666666666'
const ADMIN = '77777777-7777-4777-8777-777777777777'
const T_OPEN = 'b1000000-0000-4000-8000-000000000001'
const T_CLOSED = 'b1000000-0000-4000-8000-000000000002'
const T_OTHER_BASKET = 'b1000000-0000-4000-8000-000000000003'
const T_ORG_B = 'b1000000-0000-4000-8000-000000000004'
const T_TENANT_B = 'b1000000-0000-4000-8000-000000000005'

function seed() {
  const closedAt = new Date('2026-11-01T00:00:00.000Z')
  return createConversationStore({
    threads: [
      thread(T_OPEN, { buyerCartId: BASKET, customerUserId: BUYER }),
      thread(T_CLOSED, { buyerCartId: BASKET, customerUserId: BUYER, status: 'closed', closedAt }),
      thread(T_OTHER_BASKET, { buyerCartId: OTHER_BASKET }),
      thread(T_ORG_B, { organizationId: ORG_B, buyerCartId: BASKET, customerUserId: BUYER }),
      thread(T_TENANT_B, { tenantId: TENANT_B, buyerCartId: BASKET, customerUserId: BUYER }),
    ],
    participants: [
      participant('p-open-rep', T_OPEN, { actorType: 'rep', actorId: REP, displayName: 'Anna' }),
      participant('p-other-rep', T_OTHER_BASKET, { actorType: 'rep', actorId: REP, displayName: 'Anna' }),
      participant('p-org-b-rep', T_ORG_B, { organizationId: ORG_B, actorType: 'rep', actorId: REP, displayName: 'Anna' }),
      participant('p-tenant-b-rep', T_TENANT_B, { tenantId: TENANT_B, actorType: 'rep', actorId: REP, displayName: 'Anna B' }),
    ],
    messages: [
      message('m-open', T_OPEN),
      message('m-closed', T_CLOSED),
      message('m-other', T_OTHER_BASKET),
      message('m-org-b', T_ORG_B, { organizationId: ORG_B }),
      message('m-tenant-b', T_TENANT_B, { tenantId: TENANT_B }),
    ],
    proposals: [proposal('pr-open', T_OPEN), proposal('pr-tenant-b', T_TENANT_B, { tenantId: TENANT_B })],
  })
}

function context(store: ReturnType<typeof seed>, scope: { tenantId?: string | null; organizationId?: string | null }) {
  return { resolve: <T,>(name: string) => (name === 'em' ? store.em : undefined) as T, ...scope }
}

const purgedBasket = { cartId: BASKET, tenantId: TENANT_A, organizationId: ORG_A, kind: 'basket', proposedToCartId: null }
const deletedBuyer = { id: BUYER, email: 'buyer@example.test', tenantId: TENANT_A, organizationId: ORG_A, deletedBy: ADMIN }
const deletedStaff = { id: REP, organizationId: ORG_A, tenantId: TENANT_A }
const scopeA = { tenantId: TENANT_A, organizationId: ORG_A }

function liveThreadIds(store: ReturnType<typeof seed>) {
  return store.rows(AssistedSellingThread).filter((row) => row.deletedAt === null).map((row) => row.id)
}

beforeEach(() => {
  mockEmit.mockClear()
  mockReport.mockClear()
})

describe('subscriber registration', () => {
  it('registers three persistent subscribers with frozen ids', () => {
    expect(cartPurgedMeta).toEqual({ event: 'cart.cart.purged', persistent: true, id: 'assisted_selling:cart-purged-erasure' })
    expect(customerUserDeletedMeta).toEqual({
      event: 'customer_accounts.user.deleted',
      persistent: true,
      id: 'assisted_selling:customer-user-deleted-erasure',
    })
    expect(authUserDeletedMeta).toEqual({ event: 'auth.user.deleted', persistent: true, id: 'assisted_selling:auth-user-deleted-erasure' })
    expect(cartPurgedSubscriber).toBe(handleCartPurgedErasure)
    expect(customerUserDeletedSubscriber).toBe(handleCustomerAccountsUserDeletedErasure)
    expect(authUserDeletedSubscriber).toBe(handleAuthUserDeletedErasure)
  })
})

describe('cart.cart.purged', () => {
  it('erases every thread on the purged basket, open and closed, with the real emitter payload', async () => {
    const store = seed()
    await handleCartPurgedErasure(purgedBasket, context(store, scopeA))

    expect(liveThreadIds(store)).toEqual([T_OTHER_BASKET, T_ORG_B, T_TENANT_B])
    expect(store.rows(AssistedSellingMessage).map((row) => row.id)).toEqual(['m-other', 'm-org-b', 'm-tenant-b'])
    expect(store.rows(AssistedSellingProposal).find((row) => row.id === 'pr-open')).toMatchObject({ rejectionReason: null })
  })

  it('erases with scope only in the context when the payload carries none', async () => {
    const store = seed()
    await handleCartPurgedErasure({ cartId: BASKET, kind: 'basket', proposedToCartId: null }, context(store, scopeA))
    expect(liveThreadIds(store)).toEqual([T_OTHER_BASKET, T_ORG_B, T_TENANT_B])
  })

  it('emits thread.closed with reason erased only for the thread it closed, with trusted options', async () => {
    const store = seed()
    await handleCartPurgedErasure(purgedBasket, context(store, scopeA))
    expect(mockEmit).toHaveBeenCalledTimes(1)
    expect(mockEmit).toHaveBeenCalledWith(
      'assisted_selling.thread.closed',
      { threadId: T_OPEN, tenantId: TENANT_A, organizationId: ORG_A, reason: 'erased' },
      { tenantId: TENANT_A, organizationId: ORG_A },
    )
  })

  it('erases nothing for a proposal cart', async () => {
    const store = seed()
    await handleCartPurgedErasure({ ...purgedBasket, kind: 'proposal', proposedToCartId: OTHER_BASKET }, context(store, scopeA))
    expect(liveThreadIds(store)).toHaveLength(5)
    expect(store.em.find).not.toHaveBeenCalled()
  })

  it('ignores a payload scope that differs from the context and a context without a tenant', async () => {
    const store = seed()
    await handleCartPurgedErasure({ ...purgedBasket, tenantId: TENANT_B }, context(store, scopeA))
    await handleCartPurgedErasure({ ...purgedBasket, organizationId: ORG_B }, context(store, scopeA))
    await handleCartPurgedErasure(purgedBasket, context(store, { tenantId: null, organizationId: ORG_A }))
    await handleCartPurgedErasure(purgedBasket, context(store, { tenantId: TENANT_A, organizationId: null }))
    expect(liveThreadIds(store)).toHaveLength(5)
  })

  it('leaves another tenant untouched and is a no-op on redelivery', async () => {
    const store = seed()
    await handleCartPurgedErasure(purgedBasket, context(store, scopeA))
    mockEmit.mockClear()
    store.em.nativeDelete.mockClear()
    await handleCartPurgedErasure(purgedBasket, context(store, scopeA))
    expect(store.em.nativeDelete).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
    expect(store.rows(AssistedSellingMessage).find((row) => row.id === 'm-tenant-b')).toBeDefined()
  })

  it('reports and rethrows a failing erase', async () => {
    const store = seed()
    const failure = new Error('db timeout')
    store.failOn(AssistedSellingProposal, () => true, failure)
    await expect(handleCartPurgedErasure(purgedBasket, context(store, scopeA))).rejects.toBe(failure)
    expect(mockReport).toHaveBeenCalledWith(failure, { module: 'assisted_selling', code: 'assisted_selling.cart_purged_erasure_failed' })
    expect(liveThreadIds(store)).toContain(T_OPEN)
  })
})

describe('customer_accounts.user.deleted', () => {
  it('erases every thread of the buyer in the trusted organization', async () => {
    const store = seed()
    await handleCustomerAccountsUserDeletedErasure(deletedBuyer, context(store, scopeA))
    expect(liveThreadIds(store)).toEqual([T_OTHER_BASKET, T_ORG_B, T_TENANT_B])
    expect(store.rows(AssistedSellingParticipant).map((row) => row.id)).toEqual(['p-other-rep', 'p-org-b-rep', 'p-tenant-b-rep'])
    expect(mockEmit).toHaveBeenCalledTimes(1)
  })

  it('ignores a mismatching payload scope, a context without a tenant, and leaves another tenant untouched', async () => {
    const store = seed()
    await handleCustomerAccountsUserDeletedErasure({ ...deletedBuyer, tenantId: TENANT_B }, context(store, scopeA))
    await handleCustomerAccountsUserDeletedErasure({ ...deletedBuyer, organizationId: ORG_B }, context(store, scopeA))
    await handleCustomerAccountsUserDeletedErasure(deletedBuyer, context(store, {}))
    expect(liveThreadIds(store)).toHaveLength(5)
    await handleCustomerAccountsUserDeletedErasure({ ...deletedBuyer, tenantId: TENANT_B, organizationId: ORG_A }, context(store, { tenantId: TENANT_B, organizationId: ORG_A }))
    expect(liveThreadIds(store)).toEqual([T_OPEN, T_CLOSED, T_OTHER_BASKET, T_ORG_B])
  })

  it('is a no-op on redelivery and reports and rethrows a failure', async () => {
    const store = seed()
    await handleCustomerAccountsUserDeletedErasure(deletedBuyer, context(store, scopeA))
    store.em.nativeDelete.mockClear()
    await handleCustomerAccountsUserDeletedErasure(deletedBuyer, context(store, scopeA))
    expect(store.em.nativeDelete).not.toHaveBeenCalled()

    const failing = seed()
    const failure = new Error('lock timeout')
    failing.failOn(AssistedSellingThread, () => true, failure)
    await expect(handleCustomerAccountsUserDeletedErasure(deletedBuyer, context(failing, scopeA))).rejects.toBe(failure)
    expect(mockReport).toHaveBeenCalledWith(failure, { module: 'assisted_selling', code: 'assisted_selling.customer_user_deleted_erasure_failed' })
  })
})

describe('auth.user.deleted', () => {
  it('clears the rep name in every organization of the tenant and keeps rows and threads', async () => {
    const store = seed()
    await handleAuthUserDeletedErasure(deletedStaff, context(store, scopeA))

    const byId = Object.fromEntries(store.rows(AssistedSellingParticipant).map((row) => [row.id, row]))
    expect(byId['p-open-rep']).toMatchObject({ actorId: REP, displayName: null })
    expect(byId['p-other-rep']).toMatchObject({ actorId: REP, displayName: null })
    expect(byId['p-org-b-rep']).toMatchObject({ actorId: REP, displayName: null })
    expect(byId['p-tenant-b-rep'].displayName).toBe('Anna B')
    expect(Object.values(byId).some((row) => row.displayName === 'Former team member')).toBe(false)
    expect(liveThreadIds(store)).toHaveLength(5)
  })

  it('reads payload.id, never userId', async () => {
    const store = seed()
    await handleAuthUserDeletedErasure({ userId: ADMIN, id: REP, tenantId: TENANT_A }, context(store, { tenantId: TENANT_A }))
    expect(store.rows(AssistedSellingParticipant).find((row) => row.id === 'p-open-rep')!.displayName).toBeNull()
  })

  it('ignores a payload tenant that differs from the context and a context without a tenant', async () => {
    const store = seed()
    await handleAuthUserDeletedErasure({ ...deletedStaff, tenantId: TENANT_B }, context(store, scopeA))
    await handleAuthUserDeletedErasure(deletedStaff, context(store, { tenantId: null }))
    expect(store.rows(AssistedSellingParticipant).every((row) => row.displayName !== null)).toBe(true)
  })

  it('clears only the trusted tenant when another tenant deletes the same user id', async () => {
    const store = seed()
    await handleAuthUserDeletedErasure({ id: REP, organizationId: ORG_A, tenantId: TENANT_B }, context(store, { tenantId: TENANT_B, organizationId: ORG_A }))
    const names = store.rows(AssistedSellingParticipant).map((row) => [row.id, row.displayName])
    expect(names).toEqual([
      ['p-open-rep', 'Anna'],
      ['p-other-rep', 'Anna'],
      ['p-org-b-rep', 'Anna'],
      ['p-tenant-b-rep', null],
    ])
  })

  it('is a no-op on redelivery and reports and rethrows a failure', async () => {
    const store = seed()
    await handleAuthUserDeletedErasure(deletedStaff, context(store, scopeA))
    store.em.nativeUpdate.mockClear()
    await handleAuthUserDeletedErasure(deletedStaff, context(store, scopeA))
    expect(store.em.nativeUpdate).not.toHaveBeenCalled()

    const failing = seed()
    const failure = new Error('db down')
    failing.failOn(AssistedSellingParticipant, () => true, failure)
    await expect(handleAuthUserDeletedErasure(deletedStaff, context(failing, scopeA))).rejects.toBe(failure)
    expect(mockReport).toHaveBeenCalledWith(failure, { module: 'assisted_selling', code: 'assisted_selling.auth_user_deleted_erasure_failed' })
  })
})
