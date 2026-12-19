jest.mock('@open-mercato/shared/lib/encryption/find', () => {
  const store = jest.requireActual('./conversationStore')
  return { findWithDecryption: jest.fn(store.findWithDecryptionThroughStore) }
})

import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  AssistedSellingMessage,
  AssistedSellingParticipant,
  AssistedSellingProposal,
  AssistedSellingThread,
} from '../../data/entities'
import { anonymizeAssistedSellingRepParticipants, eraseAssistedSellingThread } from '../retention'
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

const OPEN = 'b1000000-0000-4000-8000-000000000001'
const CLOSED = 'b1000000-0000-4000-8000-000000000002'
const OTHER = 'b1000000-0000-4000-8000-000000000003'
const REP = '66666666-6666-4666-8666-666666666666'
const SCOPE = { tenantId: TENANT_A, organizationId: ORG_A }
const closedAt = new Date('2026-11-01T00:00:00.000Z')

function seed() {
  return createConversationStore({
    threads: [thread(OPEN), thread(CLOSED, { status: 'closed', closedAt }), thread(OTHER)],
    participants: [participant('c1', OPEN), participant('c2', OPEN, { actorType: 'rep', actorId: REP, displayName: 'Anna' }), participant('c3', OTHER)],
    messages: [message('m1', OPEN), message('m2', OPEN), message('m3', CLOSED), message('m4', OTHER)],
    proposals: [proposal('p1', OPEN), proposal('p2', OTHER)],
  })
}

describe('eraseAssistedSellingThread', () => {
  it('closes an open thread, hard-deletes its messages and participants and keeps its proposals with no reason', async () => {
    const store = seed()
    const result = await eraseAssistedSellingThread(store.em, SCOPE, OPEN)

    expect(result).toEqual({ erased: true, closedOpenThread: true })
    const erased = store.rows(AssistedSellingThread).find((row) => row.id === OPEN)!
    expect(erased).toMatchObject({ status: 'closed', closedAt: expect.any(Date), deletedAt: expect.any(Date) })
    expect(store.rows(AssistedSellingMessage).map((row) => row.id)).toEqual(['m3', 'm4'])
    expect(store.rows(AssistedSellingParticipant).map((row) => row.id)).toEqual(['c3'])
    expect(store.rows(AssistedSellingProposal)).toEqual([
      expect.objectContaining({ id: 'p1', rejectionReason: null }),
      expect.objectContaining({ id: 'p2', rejectionReason: 'too expensive' }),
    ])
    expect(store.em.transactional).toHaveBeenCalledTimes(1)
  })

  it('leaves a proposal without a rejection reason untouched so its updated_at does not move', async () => {
    const store = createConversationStore({
      threads: [thread(OPEN)],
      proposals: [proposal('p1', OPEN), proposal('p3', OPEN, { rejectionReason: null, status: 'published' })],
    })
    const before = store.rows(AssistedSellingProposal).find((row) => row.id === 'p3')!.updatedAt
    await eraseAssistedSellingThread(store.em, SCOPE, OPEN)
    const after = Object.fromEntries(store.rows(AssistedSellingProposal).map((row) => [row.id, row]))
    expect(after.p1).toMatchObject({ rejectionReason: null })
    expect(after.p3.updatedAt).toEqual(before)
  })

  it('keeps the closed_at of a thread that was already closed and reports no close', async () => {
    const store = seed()
    expect(await eraseAssistedSellingThread(store.em, SCOPE, CLOSED)).toEqual({ erased: true, closedOpenThread: false })
    expect(store.rows(AssistedSellingThread).find((row) => row.id === CLOSED)).toMatchObject({
      status: 'closed',
      closedAt,
      deletedAt: expect.any(Date),
    })
  })

  it('writes the thread conditionally on deleted_at IS NULL and the full scope', async () => {
    const store = seed()
    await eraseAssistedSellingThread(store.em, SCOPE, OPEN)
    expect(store.em.nativeUpdate).toHaveBeenCalledWith(
      AssistedSellingThread,
      { ...SCOPE, id: OPEN, status: 'open', deletedAt: null },
      expect.objectContaining({ status: 'closed', deletedAt: expect.any(Date) }),
    )
    expect(store.em.nativeDelete).toHaveBeenCalledWith(AssistedSellingMessage, { ...SCOPE, threadId: OPEN })
    expect(store.em.nativeDelete).toHaveBeenCalledWith(AssistedSellingParticipant, { ...SCOPE, threadId: OPEN })
  })

  it('is a no-op on a second delivery', async () => {
    const store = seed()
    await eraseAssistedSellingThread(store.em, SCOPE, OPEN)
    store.em.nativeDelete.mockClear()
    expect(await eraseAssistedSellingThread(store.em, SCOPE, OPEN)).toEqual({ erased: false, closedOpenThread: false })
    expect(store.em.nativeDelete).not.toHaveBeenCalled()
  })

  it('touches nothing in another tenant or organization', async () => {
    const store = seed()
    expect(await eraseAssistedSellingThread(store.em, { tenantId: TENANT_B, organizationId: ORG_A }, OPEN)).toEqual({ erased: false, closedOpenThread: false })
    expect(await eraseAssistedSellingThread(store.em, { tenantId: TENANT_A, organizationId: ORG_B }, OPEN)).toEqual({ erased: false, closedOpenThread: false })
    expect(store.rows(AssistedSellingMessage)).toHaveLength(4)
    expect(store.rows(AssistedSellingThread).every((row) => row.deletedAt === null)).toBe(true)
  })

  it('rolls the whole thread back when one write fails', async () => {
    const store = seed()
    store.failOn(AssistedSellingProposal, () => true, new Error('db down'))
    await expect(eraseAssistedSellingThread(store.em, SCOPE, OPEN)).rejects.toThrow('db down')
    expect(store.rows(AssistedSellingMessage)).toHaveLength(4)
    expect(store.rows(AssistedSellingThread).find((row) => row.id === OPEN)).toMatchObject({ status: 'open', deletedAt: null })
  })
})

describe('anonymizeAssistedSellingRepParticipants', () => {
  function staffStore() {
    return createConversationStore({
      participants: [
        participant('r1', OPEN, { actorType: 'rep', actorId: REP, displayName: 'Anna' }),
        participant('r2', OTHER, { organizationId: ORG_B, actorType: 'rep', actorId: REP, displayName: 'Anna' }),
        participant('r3', OPEN, { actorType: 'buyer', actorId: REP, displayName: 'Buyer with the same id' }),
        participant('r4', OPEN, { tenantId: TENANT_B, actorType: 'rep', actorId: REP, displayName: 'Tenant B Anna' }),
      ],
    })
  }

  it('clears the name on every rep row of the user across the tenant, storing NULL and no label', async () => {
    const store = staffStore()
    const touched = await anonymizeAssistedSellingRepParticipants(store.em, { tenantId: TENANT_A }, REP)

    expect(touched).toEqual([{ id: 'r1', organizationId: ORG_A }, { id: 'r2', organizationId: ORG_B }])
    const byId = Object.fromEntries(store.rows(AssistedSellingParticipant).map((row) => [row.id, row]))
    expect(byId.r1).toMatchObject({ actorId: REP, displayName: null, deletedAt: null })
    expect(byId.r2).toMatchObject({ actorId: REP, displayName: null })
    expect(byId.r3.displayName).toBe('Buyer with the same id')
    expect(byId.r4.displayName).toBe('Tenant B Anna')
    expect(findWithDecryption).toHaveBeenCalledWith(
      store.em,
      AssistedSellingParticipant,
      expect.objectContaining({ tenantId: TENANT_A, actorType: 'rep', actorId: REP, deletedAt: null }),
      expect.anything(),
      { tenantId: TENANT_A, organizationId: null },
    )
  })

  it('narrows to one organization when the scope names one', async () => {
    const store = staffStore()
    expect(await anonymizeAssistedSellingRepParticipants(store.em, { tenantId: TENANT_A, organizationId: ORG_B }, REP)).toEqual([
      { id: 'r2', organizationId: ORG_B },
    ])
  })

  it('is a no-op on redelivery', async () => {
    const store = staffStore()
    await anonymizeAssistedSellingRepParticipants(store.em, { tenantId: TENANT_A }, REP)
    store.em.nativeUpdate.mockClear()
    expect(await anonymizeAssistedSellingRepParticipants(store.em, { tenantId: TENANT_A }, REP)).toEqual([])
    expect(store.em.nativeUpdate).not.toHaveBeenCalled()
  })
})
