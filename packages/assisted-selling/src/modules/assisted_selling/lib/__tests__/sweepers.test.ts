const mockEmit = jest.fn(async (..._args: unknown[]) => undefined)
const mockReport = jest.fn()
const mockSettings = jest.fn()

jest.mock('../../events', () => ({ emitAssistedSellingEvent: (...args: unknown[]) => mockEmit(...args) }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: (...args: unknown[]) => mockReport(...args) }))
jest.mock('../settings', () => ({ resolveEffectiveAssistedSellingSettings: (...args: unknown[]) => mockSettings(...args) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => {
  const store = jest.requireActual('./conversationStore')
  return { findWithDecryption: jest.fn(store.findWithDecryptionThroughStore) }
})

import { AssistedSellingMessage, AssistedSellingProposal, AssistedSellingThread } from '../../data/entities'
import { AssistedSellingRetentionSweepError, sweepIdleThreads, sweepRetention } from '../sweepers'
import { ORG_A, ORG_B, STORE, TENANT_A, TENANT_B, createConversationStore, message, proposal, thread } from './conversationStore'

const NOW = new Date('2026-12-19T12:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY)
const OTHER_STORE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SCOPE = { tenantId: TENANT_A, organizationId: ORG_A }
const id = (suffix: number) => `b1000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`

beforeEach(() => {
  mockEmit.mockClear()
  mockReport.mockClear()
  mockSettings.mockReset()
  mockSettings.mockImplementation(async (_em: unknown, scope: { storeId: string }) =>
    scope.storeId === OTHER_STORE
      ? { idleCloseDays: 5, conversationRetentionDays: 10 }
      : { idleCloseDays: 30, conversationRetentionDays: 365 },
  )
})

describe('sweepIdleThreads', () => {
  function idleStore() {
    return createConversationStore({
      threads: [
        thread(id(1), { lastActivityAt: daysAgo(31) }),
        thread(id(2), { lastActivityAt: daysAgo(29) }),
        thread(id(3), { storeId: OTHER_STORE, lastActivityAt: daysAgo(6) }),
        thread(id(4), { status: 'closed', closedAt: daysAgo(40), lastActivityAt: daysAgo(40) }),
        thread(id(5), { organizationId: ORG_B, lastActivityAt: daysAgo(90) }),
        thread(id(6), { tenantId: TENANT_B, lastActivityAt: daysAgo(90) }),
      ],
    })
  }

  it('closes open threads past each store window and emits thread.closed with reason idle and trusted options', async () => {
    const store = idleStore()
    expect(await sweepIdleThreads(store.em, SCOPE, NOW)).toEqual({ closedCount: 2 })

    const statuses = Object.fromEntries(store.rows(AssistedSellingThread).map((row) => [row.id, row.status]))
    expect(statuses).toEqual({ [id(1)]: 'closed', [id(2)]: 'open', [id(3)]: 'closed', [id(4)]: 'closed', [id(5)]: 'open', [id(6)]: 'open' })
    expect(store.rows(AssistedSellingThread).find((row) => row.id === id(1))).toMatchObject({ closedAt: NOW, deletedAt: null })
    expect(mockEmit.mock.calls).toEqual([
      ['assisted_selling.thread.closed', { threadId: id(1), tenantId: TENANT_A, organizationId: ORG_A, reason: 'idle' }, SCOPE],
      ['assisted_selling.thread.closed', { threadId: id(3), tenantId: TENANT_A, organizationId: ORG_A, reason: 'idle' }, SCOPE],
    ])
  })

  it('repeats status open and the activity threshold in the UPDATE', async () => {
    const store = idleStore()
    await sweepIdleThreads(store.em, SCOPE, NOW)
    expect(store.em.nativeUpdate).toHaveBeenCalledWith(
      AssistedSellingThread,
      { id: id(1), tenantId: TENANT_A, organizationId: ORG_A, status: 'open', deletedAt: null, lastActivityAt: { $lte: daysAgo(30) } },
      { status: 'closed', closedAt: NOW, updatedAt: NOW },
    )
  })

  it('emits nothing for a row whose activity moved past the threshold between read and write', async () => {
    const store = idleStore()
    const original = store.em.nativeUpdate.getMockImplementation()!
    store.em.nativeUpdate.mockImplementationOnce(async (entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
      store.rows(AssistedSellingThread).find((row) => row.id === where.id)!.lastActivityAt = NOW
      return original(entity, where, data)
    })
    expect(await sweepIdleThreads(store.em, SCOPE, NOW)).toEqual({ closedCount: 1 })
    expect(store.rows(AssistedSellingThread).find((row) => row.id === id(1))!.status).toBe('open')
    expect(mockEmit).toHaveBeenCalledTimes(1)
  })

  it('keeps the closed thread closed when the emit fails, and reports it', async () => {
    const store = idleStore()
    mockEmit.mockRejectedValueOnce(new Error('bus down'))
    expect(await sweepIdleThreads(store.em, SCOPE, NOW)).toEqual({ closedCount: 2 })
    expect(mockReport).toHaveBeenCalledWith(expect.any(Error), { module: 'assisted_selling', code: 'assisted_selling.idle_close_emit_failed' })
  })
})

describe('sweepRetention', () => {
  function retentionStore() {
    return createConversationStore({
      threads: [
        thread(id(1), { status: 'closed', closedAt: daysAgo(366) }),
        thread(id(2), { status: 'closed', closedAt: daysAgo(364) }),
        thread(id(3), { storeId: OTHER_STORE, status: 'closed', closedAt: daysAgo(11) }),
        thread(id(4), { status: 'open', lastActivityAt: daysAgo(400) }),
        thread(id(5), { organizationId: ORG_B, status: 'closed', closedAt: daysAgo(900) }),
        thread(id(6), { tenantId: TENANT_B, status: 'closed', closedAt: daysAgo(900) }),
      ],
      messages: [message('m1', id(1)), message('m2', id(2)), message('m3', id(3))],
      proposals: [proposal('p1', id(1))],
    })
  }

  it('erases closed threads past each store retention window and keeps proposal rows', async () => {
    const store = retentionStore()
    expect(await sweepRetention(store.em, SCOPE, NOW)).toEqual({ erasedCount: 2 })
    const deleted = store.rows(AssistedSellingThread).filter((row) => row.deletedAt !== null).map((row) => row.id)
    expect(deleted).toEqual([id(1), id(3)])
    expect(store.rows(AssistedSellingMessage).map((row) => row.id)).toEqual(['m2'])
    expect(store.rows(AssistedSellingProposal)).toEqual([expect.objectContaining({ id: 'p1', rejectionReason: null })])
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('reads candidates with the closed_at threshold inside the trusted scope', async () => {
    const store = retentionStore()
    await sweepRetention(store.em, SCOPE, NOW)
    expect(store.em.find).toHaveBeenCalledWith(
      AssistedSellingThread,
      { tenantId: TENANT_A, organizationId: ORG_A, deletedAt: null, storeId: STORE, status: 'closed', closedAt: { $lte: daysAgo(365) } },
      expect.objectContaining({ limit: 200 }),
    )
  })

  it('continues past a failing thread and throws AssistedSellingRetentionSweepError at the end', async () => {
    const store = retentionStore()
    const failure = new Error('db timeout')
    store.failOn(AssistedSellingThread, (where) => where.id === id(1), failure)

    const outcome = await sweepRetention(store.em, SCOPE, NOW).catch((error: unknown) => error)
    expect(outcome).toBeInstanceOf(AssistedSellingRetentionSweepError)
    expect(outcome).toMatchObject({ erasedCount: 1, failedThreadIds: [id(1)], cause: failure })
    expect(store.rows(AssistedSellingThread).find((row) => row.id === id(3))!.deletedAt).not.toBeNull()
    expect(store.rows(AssistedSellingMessage).map((row) => row.id)).toEqual(['m1', 'm2'])
    expect(mockReport).toHaveBeenCalledWith(failure, { module: 'assisted_selling', code: 'assisted_selling.retention_erase_failed' })
  })
})
