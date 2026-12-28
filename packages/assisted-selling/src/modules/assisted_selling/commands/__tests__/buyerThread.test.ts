const mockEmit = jest.fn(async (..._args: unknown[]) => undefined)

jest.mock('../../events', () => ({ emitAssistedSellingEvent: (...args: unknown[]) => mockEmit(...args) }))
jest.mock('../../lib/settings', () => ({ resolveEffectiveAssistedSellingSettings: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown, options?: unknown) =>
    em.findOne(entity, where, options),
  ),
}))

import { LockMode } from '@mikro-orm/core'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { AssistedSellingMessage, AssistedSellingParticipant, AssistedSellingThread } from '../../data/entities'
import { resolveEffectiveAssistedSellingSettings } from '../../lib/settings'
import { ORG_A, STORE, TENANT_A, participant, thread } from '../../lib/__tests__/conversationStore'
import { openThreadAsBuyerCommand, postMessageAsBuyerCommand } from '../buyerThread'
import { THREAD_ID, createActionStore, makeActionCtx, participantUniqueViolation, settings } from './actionStore'

const resolveSettingsMock = resolveEffectiveAssistedSellingSettings as jest.MockedFunction<typeof resolveEffectiveAssistedSellingSettings>

const CART_ID = '44444444-4444-4444-8444-44444444444c'
const CUSTOMER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const CUSTOMER_USER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const WINNER_THREAD_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const GUEST_PARTICIPANT_ID = '66666666-6666-4666-8666-666666666666'

const openInput = {
  tenantId: TENANT_A,
  organizationId: ORG_A,
  storeId: STORE,
  buyerCartId: CART_ID,
  basketStatus: 'active',
  customerId: null,
  customerUserId: null,
}

const postInput = { tenantId: TENANT_A, organizationId: ORG_A, buyerCartId: CART_ID, customerUserId: null, body: 'Do you ship to Kraków?' }

function buyerCtx(em: unknown) {
  return { ...makeActionCtx({ em }), auth: null, organizationIds: null }
}

function openThreadUniqueViolation(): Error {
  return Object.assign(
    new Error('duplicate key value violates unique constraint "assisted_selling_threads_open_buyer_cart_unique_idx"'),
    { code: '23505', constraint: 'assisted_selling_threads_open_buyer_cart_unique_idx' },
  )
}

function staffThread(extra: Record<string, unknown> = {}) {
  return thread(THREAD_ID, { buyerCartId: CART_ID, ...extra })
}

async function rejection(promise: Promise<unknown>) {
  const error = await promise.catch((err: unknown) => err)
  expect(isCrudHttpError(error)).toBe(true)
  return error as { status: number; body: Record<string, unknown> }
}

beforeEach(() => {
  mockEmit.mockClear()
  resolveSettingsMock.mockReset()
  resolveSettingsMock.mockResolvedValue(settings('rep'))
})

describe('assisted_selling.thread.openAsBuyer', () => {
  it('opens a thread with the guest participant in one transaction, then emits with the scope options', async () => {
    const store = createActionStore()

    const result = await openThreadAsBuyerCommand.execute(openInput, buyerCtx(store.em))

    expect(result).toEqual({ threadId: expect.any(String), status: 'open', alreadyOpen: false })
    expect(store.rows(AssistedSellingThread)).toEqual([
      expect.objectContaining({
        id: result.threadId,
        tenantId: TENANT_A,
        organizationId: ORG_A,
        storeId: STORE,
        buyerCartId: CART_ID,
        customerId: null,
        customerUserId: null,
        status: 'open',
        modeSnapshot: 'rep',
        assignedActorId: null,
      }),
    ])
    const participants = store.rows(AssistedSellingParticipant)
    expect(participants).toEqual([
      expect.objectContaining({ threadId: result.threadId, actorType: 'buyer', actorId: null, displayName: null, organizationId: ORG_A }),
    ])
    expect(store.em.begin).toHaveBeenCalledTimes(1)
    expect(store.em.commit).toHaveBeenCalledTimes(1)
    expect(resolveSettingsMock).toHaveBeenCalledWith(store.em, { tenantId: TENANT_A, organizationId: ORG_A, storeId: STORE })
    const scope = { tenantId: TENANT_A, organizationId: ORG_A }
    expect(mockEmit.mock.calls).toEqual([
      ['assisted_selling.thread.opened', { threadId: result.threadId, ...scope }, scope],
      ['assisted_selling.participant.joined', { threadId: result.threadId, participantId: participants[0].id, ...scope }, scope],
    ])
  })

  it('records the identified buyer on the thread and the participant', async () => {
    const store = createActionStore()

    const result = await openThreadAsBuyerCommand.execute(
      { ...openInput, customerId: CUSTOMER_ID, customerUserId: CUSTOMER_USER_ID },
      buyerCtx(store.em),
    )

    expect(store.rows(AssistedSellingThread)[0]).toMatchObject({ id: result.threadId, customerId: CUSTOMER_ID, customerUserId: CUSTOMER_USER_ID })
    expect(store.rows(AssistedSellingParticipant)[0]).toMatchObject({ actorType: 'buyer', actorId: CUSTOMER_USER_ID, displayName: null })
  })

  it('returns an open thread as alreadyOpen without a write or a mode check', async () => {
    const store = createActionStore({ threads: [staffThread()] })
    resolveSettingsMock.mockResolvedValue(settings('off'))

    const result = await openThreadAsBuyerCommand.execute({ ...openInput, basketStatus: 'converted' }, buyerCtx(store.em))

    expect(result).toEqual({ threadId: THREAD_ID, status: 'open', alreadyOpen: true })
    expect(store.em.flush).not.toHaveBeenCalled()
    expect(store.em.begin).not.toHaveBeenCalled()
    expect(store.rows(AssistedSellingParticipant)).toHaveLength(0)
    expect(resolveSettingsMock).not.toHaveBeenCalled()
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('refuses a new thread under mode off with 409 assisted_selling_unavailable', async () => {
    const store = createActionStore()
    resolveSettingsMock.mockResolvedValue(settings('off'))

    const error = await rejection(openThreadAsBuyerCommand.execute(openInput, buyerCtx(store.em)))

    expect(error).toMatchObject({ status: 409, body: { code: 'assisted_selling_unavailable' } })
    expect(store.rows(AssistedSellingThread)).toHaveLength(0)
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('refuses a basket that is not active with 409 cart_not_active', async () => {
    const store = createActionStore()

    const error = await rejection(openThreadAsBuyerCommand.execute({ ...openInput, basketStatus: 'converted' }, buyerCtx(store.em)))

    expect(error).toMatchObject({ status: 409, body: { code: 'cart_not_active' } })
    expect(store.rows(AssistedSellingThread)).toHaveLength(0)
    expect(resolveSettingsMock).not.toHaveBeenCalled()
  })

  it('answers the winner of a lost open race as alreadyOpen and emits nothing', async () => {
    const store = createActionStore()
    store.failNextFlush(openThreadUniqueViolation())
    store.afterNextRollback(() => {
      store.rows(AssistedSellingThread).push(thread(WINNER_THREAD_ID, { buyerCartId: CART_ID }))
    })

    const result = await openThreadAsBuyerCommand.execute(openInput, buyerCtx(store.em))

    expect(result).toEqual({ threadId: WINNER_THREAD_ID, status: 'open', alreadyOpen: true })
    expect(store.rows(AssistedSellingThread)).toHaveLength(1)
    expect(store.rows(AssistedSellingParticipant)).toHaveLength(0)
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('rethrows another unique violation, and the open-race violation when no winner is found', async () => {
    const other = participantUniqueViolation()
    const store = createActionStore()
    store.failNextFlush(other)
    await expect(openThreadAsBuyerCommand.execute(openInput, buyerCtx(store.em))).rejects.toBe(other)

    const noWinner = openThreadUniqueViolation()
    const second = createActionStore()
    second.failNextFlush(noWinner)
    await expect(openThreadAsBuyerCommand.execute(openInput, buyerCtx(second.em))).rejects.toBe(noWinner)
    expect(mockEmit).not.toHaveBeenCalled()
  })
})

describe('assisted_selling.message.postAsBuyer', () => {
  it('answers 404 thread_not_found when the basket has no open thread', async () => {
    const store = createActionStore({ threads: [staffThread({ status: 'closed' })] })

    const error = await rejection(postMessageAsBuyerCommand.execute(postInput, buyerCtx(store.em)))

    expect(error).toMatchObject({ status: 404, body: { code: 'thread_not_found' } })
    expect(store.rows(AssistedSellingMessage)).toHaveLength(0)
  })

  it('joins the guest on a first post under the thread lock, writes the message and bumps the thread', async () => {
    const store = createActionStore({ threads: [staffThread()] })

    const result = await postMessageAsBuyerCommand.execute(postInput, buyerCtx(store.em))

    const [buyer] = store.rows(AssistedSellingParticipant)
    expect(buyer).toMatchObject({ actorType: 'buyer', actorId: null, displayName: null })
    expect(result).toEqual({ threadId: THREAD_ID, messageId: expect.any(String), participantId: buyer.id })
    expect(store.rows(AssistedSellingMessage)).toEqual([
      expect.objectContaining({ id: result.messageId, participantId: buyer.id, body: postInput.body, bodyFormat: 'text', organizationId: ORG_A }),
    ])
    const [row] = store.rows(AssistedSellingThread)
    expect(row.lastActivityAt).toEqual(row.updatedAt)
    expect((row.updatedAt as Date).getTime()).toBeGreaterThan(new Date('2026-12-01T10:00:00.000Z').getTime())

    const calls = store.em.findOne.mock.calls
    const lockIndex = calls.findIndex((call) => (call[2] as { lockMode?: LockMode } | undefined)?.lockMode === LockMode.PESSIMISTIC_WRITE)
    const participantIndex = calls.findIndex((call) => call[0] === AssistedSellingParticipant)
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    expect(participantIndex).toBeGreaterThan(lockIndex)

    const scope = { tenantId: TENANT_A, organizationId: ORG_A }
    expect(mockEmit.mock.calls).toEqual([
      ['assisted_selling.participant.joined', { threadId: THREAD_ID, participantId: buyer.id, ...scope }, scope],
      ['assisted_selling.message.posted', { threadId: THREAD_ID, messageId: result.messageId, ...scope }, scope],
    ])
    expect(JSON.stringify(mockEmit.mock.calls)).not.toContain(postInput.body)
  })

  it('reuses the existing buyer participant and emits only message.posted', async () => {
    const store = createActionStore({
      threads: [staffThread()],
      participants: [participant(GUEST_PARTICIPANT_ID, THREAD_ID)],
    })

    const result = await postMessageAsBuyerCommand.execute(postInput, buyerCtx(store.em))

    expect(result.participantId).toBe(GUEST_PARTICIPANT_ID)
    expect(store.rows(AssistedSellingParticipant)).toHaveLength(1)
    expect(mockEmit.mock.calls.map((call) => call[0])).toEqual(['assisted_selling.message.posted'])
  })

  it('posts as the identified customer user', async () => {
    const store = createActionStore({ threads: [staffThread({ customerUserId: CUSTOMER_USER_ID })] })

    await postMessageAsBuyerCommand.execute({ ...postInput, customerUserId: CUSTOMER_USER_ID }, buyerCtx(store.em))

    expect(store.rows(AssistedSellingParticipant)[0]).toMatchObject({ actorType: 'buyer', actorId: CUSTOMER_USER_ID })
  })

  it('posts under mode off without reading the settings (§8.4)', async () => {
    resolveSettingsMock.mockResolvedValue(settings('off'))
    const store = createActionStore({ threads: [staffThread()] })

    await postMessageAsBuyerCommand.execute(postInput, buyerCtx(store.em))

    expect(store.rows(AssistedSellingMessage)).toHaveLength(1)
    expect(resolveSettingsMock).not.toHaveBeenCalled()
  })

  it.each([
    ['closed', (row: Record<string, unknown>) => { row.status = 'closed' }],
    ['erased', (row: Record<string, unknown>) => { row.deletedAt = new Date() }],
  ])('answers 404 and writes nothing when the thread is %s between the lookup and the lock', async (_label, change) => {
    const store = createActionStore({ threads: [staffThread()] })
    store.beforeNextLock(() => change(store.rows(AssistedSellingThread)[0]))

    const error = await rejection(postMessageAsBuyerCommand.execute(postInput, buyerCtx(store.em)))

    expect(error).toMatchObject({ status: 404, body: { code: 'thread_not_found' } })
    expect(store.rows(AssistedSellingMessage)).toHaveLength(0)
    expect(store.rows(AssistedSellingParticipant)).toHaveLength(0)
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('answers 404 and writes nothing when the thread was re-pointed to another basket before the lock', async () => {
    const store = createActionStore({ threads: [staffThread()] })
    store.beforeNextLock(() => {
      store.rows(AssistedSellingThread)[0].buyerCartId = 'c1111111-1111-4111-8111-111111111111'
    })

    const error = await rejection(postMessageAsBuyerCommand.execute(postInput, buyerCtx(store.em)))

    expect(error).toMatchObject({ status: 404, body: { code: 'thread_not_found' } })
    expect(store.rows(AssistedSellingMessage)).toHaveLength(0)
    expect(store.rows(AssistedSellingParticipant)).toHaveLength(0)
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('moves updatedAt forward even when the clock is behind the stored value, so the events cursor changes', async () => {
    const ahead = new Date(Date.now() + 60_000)
    const store = createActionStore({ threads: [staffThread({ updatedAt: ahead })] })

    await postMessageAsBuyerCommand.execute(postInput, buyerCtx(store.em))

    const [row] = store.rows(AssistedSellingThread)
    expect((row.updatedAt as Date).getTime()).toBe(ahead.getTime() + 1)
    expect(row.lastActivityAt).toEqual(row.updatedAt)
  })

  it('retries once after losing the guest participant race and posts as the winner', async () => {
    const store = createActionStore({ threads: [staffThread()] })
    store.failNextFlush(participantUniqueViolation())
    store.afterNextRollback(() => {
      store.rows(AssistedSellingParticipant).push(participant(GUEST_PARTICIPANT_ID, THREAD_ID))
    })

    const result = await postMessageAsBuyerCommand.execute(postInput, buyerCtx(store.em))

    expect(result.participantId).toBe(GUEST_PARTICIPANT_ID)
    expect(store.rows(AssistedSellingParticipant)).toHaveLength(1)
    expect(store.rows(AssistedSellingMessage)).toEqual([expect.objectContaining({ participantId: GUEST_PARTICIPANT_ID })])
    expect(store.lockCalls()).toHaveLength(2)
    expect(mockEmit.mock.calls.map((call) => call[0])).toEqual(['assisted_selling.message.posted'])
  })

  it('rethrows a second lost race and any other flush failure', async () => {
    const store = createActionStore({ threads: [staffThread()] })
    const second = participantUniqueViolation()
    store.failNextFlush(participantUniqueViolation())
    store.failNextFlush(second)
    await expect(postMessageAsBuyerCommand.execute(postInput, buyerCtx(store.em))).rejects.toBe(second)

    const failure = new Error('[internal] connection lost')
    const other = createActionStore({ threads: [staffThread()] })
    other.failNextFlush(failure)
    await expect(postMessageAsBuyerCommand.execute(postInput, buyerCtx(other.em))).rejects.toBe(failure)
    expect(other.lockCalls()).toHaveLength(1)
    expect(mockEmit).not.toHaveBeenCalled()
  })
})
