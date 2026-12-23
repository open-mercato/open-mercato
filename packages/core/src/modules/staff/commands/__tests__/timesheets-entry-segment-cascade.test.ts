/** @jest-environment node */
// Command-level coverage for the segment cascade: soft-deleting a StaffTimeEntry
// has to take its StaffTimeEntrySegment rows with it, on both paths that stamp
// `deletedAt` on an entry. Before this, undoing a `start_timer` left the work
// segment live AND open (`ended_at = NULL`) — a segment still running against an
// entry that no longer existed — and `time_entries.delete` left every segment live.
//
// The delete round-trip is keyed on a single shared `deletedAt` instant recorded
// in the undo payload, which is what stops undo from resurrecting a segment the
// user had deleted individually beforehand.
import type { AwilixContainer } from 'awilix'
import { LockMode } from '@mikro-orm/core'

const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockEmitStaffEvent = jest.fn()

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
    emitCrudUndoSideEffects: jest.fn().mockResolvedValue(undefined),
  }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
}))

jest.mock('@open-mercato/core/modules/staff/events', () => ({
  emitStaffEvent: jest.fn((...args: unknown[]) => mockEmitStaffEvent(...args)),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const STAFF_MEMBER_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_ORG_ID = '88888888-8888-4888-8888-888888888888'
const ENTRY_ID = '55555555-5555-4555-8555-555555555555'

type SegmentRow = {
  id: string
  tenantId: string
  organizationId: string
  timeEntryId: string
  startedAt: Date
  endedAt: Date | null
  deletedAt: Date | null
}

type EntryRow = {
  id: string
  tenantId: string
  organizationId: string
  staffMemberId: string
  date: Date
  durationMinutes: number
  startedAt: Date | null
  endedAt: Date | null
  notes: string | null
  timeProjectId: string | null
  customerId: string | null
  dealId: string | null
  orderId: string | null
  source: string
  deletedAt: Date | null
  updatedAt: Date
}

type LoadedCommands = {
  createEntry: {
    undo: (params: { logEntry: unknown; ctx: unknown }) => Promise<void>
    redo: (params: { input: unknown; logEntry: unknown; ctx: unknown }) => Promise<unknown>
  }
  startTimer: {
    undo: (params: { logEntry: unknown; ctx: unknown }) => Promise<void>
  }
  deleteEntry: {
    execute: (input: unknown, ctx: unknown) => Promise<{ timeEntryId: string; segmentsDeletedAt: string }>
    buildLog: (args: unknown) => Promise<{ payload?: Record<string, unknown> } | null>
    undo: (params: { logEntry: unknown; ctx: unknown }) => Promise<void>
  }
}

async function loadCommands(): Promise<LoadedCommands> {
  jest.resetModules()
  const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
  commandRegistry.clear()
  await import('../timesheets-entries')
  return {
    createEntry: commandRegistry.get('staff.timesheets.time_entries.create') as never,
    startTimer: commandRegistry.get('staff.timesheets.time_entries.start_timer') as never,
    deleteEntry: commandRegistry.get('staff.timesheets.time_entries.delete') as never,
  }
}

function makeEntry(overrides: Partial<EntryRow> = {}): EntryRow {
  return {
    id: ENTRY_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    staffMemberId: STAFF_MEMBER_ID,
    date: new Date('2026-08-26T00:00:00.000Z'),
    durationMinutes: 0,
    startedAt: new Date('2026-08-26T10:00:00.000Z'),
    endedAt: null,
    notes: null,
    timeProjectId: null,
    customerId: null,
    dealId: null,
    orderId: null,
    source: 'timer',
    deletedAt: null,
    updatedAt: new Date('2026-08-26T10:00:00.000Z'),
    ...overrides,
  }
}

function makeSegment(overrides: Partial<SegmentRow> & { id: string }): SegmentRow {
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    timeEntryId: ENTRY_ID,
    startedAt: new Date('2026-08-26T10:00:00.000Z'),
    endedAt: null,
    deletedAt: null,
    ...overrides,
  }
}

function snapshotOf(entry: EntryRow): Record<string, unknown> {
  return {
    id: entry.id,
    tenantId: entry.tenantId,
    organizationId: entry.organizationId,
    staffMemberId: entry.staffMemberId,
    date: '2026-08-26',
    durationMinutes: entry.durationMinutes,
    startedAt: entry.startedAt ? entry.startedAt.toISOString() : null,
    endedAt: entry.endedAt ? entry.endedAt.toISOString() : null,
    notes: entry.notes,
    timeProjectId: entry.timeProjectId,
    customerId: entry.customerId,
    dealId: entry.dealId,
    orderId: entry.orderId,
    source: entry.source,
    deletedAt: null,
  }
}

/**
 * The segment table is filtered by the where clause the helper actually passes, so
 * a helper that dropped its scope predicate would change these results rather than
 * silently pass.
 */
function installWorld(entry: EntryRow | null, segments: SegmentRow[]) {
  mockFindOneWithDecryption.mockImplementation(async (_em, _entity, where: Record<string, unknown> = {}) => {
    const excludedId = (where.id as { $ne?: string } | undefined)?.$ne
    if (excludedId !== undefined) return null
    return entry
  })
  mockFindWithDecryption.mockImplementation(async (_em, _entity, where: Record<string, unknown>) =>
    segments.filter((row) =>
      Object.entries(where).every(([field, expected]) => {
        const actual = (row as unknown as Record<string, unknown>)[field]
        if (expected === null) return actual === null
        if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
        return actual === expected
      }),
    ),
  )
}

function makeCtx(entry: EntryRow | null) {
  const em = {
    fork: jest.fn(),
    // Honours the where clause rather than returning the row unconditionally, so a
    // lookup that dropped its tenant/organization predicate fails these tests instead
    // of passing silently.
    findOne: jest.fn(async (_cls: unknown, where: Record<string, unknown> = {}) => {
      if (!entry) return null
      const matches = Object.entries(where).every(([field, expected]) => {
        if (expected === null) return (entry as unknown as Record<string, unknown>)[field] === null
        return (entry as unknown as Record<string, unknown>)[field] === expected
      })
      return matches ? entry : null
    }),
    create: jest.fn((_cls: unknown, data: Record<string, unknown>) => data),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    isInTransaction: jest.fn(() => true),
    execute: jest.fn(async () => []),
    transactional: jest.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb(em)),
  }
  em.fork.mockReturnValue(em)
  const container = {
    resolve: jest.fn((token: string) => {
      if (token === 'em') return em
      if (token === 'dataEngine') return {}
      if (token === 'rbacService') return { userHasAllFeatures: jest.fn(async () => true) }
      return undefined
    }),
  } as unknown as AwilixContainer
  return {
    em,
    ctx: {
      container,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
      selectedOrganizationId: ORG_ID,
    },
  }
}

beforeEach(() => {
  mockFindOneWithDecryption.mockReset()
  mockFindWithDecryption.mockReset()
  mockEmitStaffEvent.mockReset()
})

describe('start_timer undo', () => {
  it('soft-deletes the work segment it opened and closes it at the delete instant', async () => {
    const { startTimer } = await loadCommands()
    const entry = makeEntry()
    const segment = makeSegment({ id: 'seg-a' })
    installWorld(entry, [segment])
    const { ctx } = makeCtx(entry)

    await startTimer.undo({ ctx, logEntry: { payload: { undo: { after: snapshotOf(entry) } } } })

    expect(entry.deletedAt).toBeInstanceOf(Date)
    expect(segment.deletedAt).toBe(entry.deletedAt)
    expect(segment.endedAt).toBe(entry.deletedAt)
  })

  it('leaves no segment open after the undo', async () => {
    const { startTimer } = await loadCommands()
    const entry = makeEntry()
    const open = makeSegment({ id: 'seg-a' })
    const closed = makeSegment({ id: 'seg-b', endedAt: new Date('2026-08-26T11:00:00.000Z') })
    installWorld(entry, [open, closed])
    const { ctx } = makeCtx(entry)

    await startTimer.undo({ ctx, logEntry: { payload: { undo: { after: snapshotOf(entry) } } } })

    expect([open, closed].every((segment) => segment.endedAt !== null)).toBe(true)
    expect([open, closed].every((segment) => segment.deletedAt !== null)).toBe(true)
  })
})

describe('time_entries.delete', () => {
  it('stamps the entry and every live segment with one shared instant, and records it', async () => {
    const { deleteEntry } = await loadCommands()
    const entry = makeEntry()
    const first = makeSegment({ id: 'seg-a', endedAt: new Date('2026-08-26T11:00:00.000Z') })
    const second = makeSegment({ id: 'seg-b' })
    installWorld(entry, [first, second])
    const { ctx } = makeCtx(entry)

    const result = await deleteEntry.execute({ id: ENTRY_ID }, ctx)

    expect(entry.deletedAt).toBeInstanceOf(Date)
    expect(first.deletedAt).toBe(entry.deletedAt)
    expect(second.deletedAt).toBe(entry.deletedAt)
    expect(result.segmentsDeletedAt).toBe((entry.deletedAt as Date).toISOString())

    const log = await deleteEntry.buildLog({ result, snapshots: { before: snapshotOf(makeEntry()) } })
    expect((log?.payload?.undo as Record<string, unknown>).segmentsDeletedAt).toBe(result.segmentsDeletedAt)
  })

  it('does not cascade a segment that was already soft-deleted individually', async () => {
    const { deleteEntry } = await loadCommands()
    const entry = makeEntry()
    const individuallyDeletedAt = new Date('2026-08-26T12:00:00.000Z')
    const live = makeSegment({ id: 'seg-a' })
    const individually = makeSegment({ id: 'seg-b', deletedAt: individuallyDeletedAt })
    installWorld(entry, [live, individually])
    const { ctx } = makeCtx(entry)

    await deleteEntry.execute({ id: ENTRY_ID }, ctx)

    expect(live.deletedAt).toBe(entry.deletedAt)
    expect(individually.deletedAt).toBe(individuallyDeletedAt)
  })
})

describe('time_entries.delete undo', () => {
  it('restores exactly the cascaded set and leaves an individually-deleted segment deleted', async () => {
    const { deleteEntry } = await loadCommands()
    const entry = makeEntry()
    const individuallyDeletedAt = new Date('2026-08-26T12:00:00.000Z')
    const cascaded = makeSegment({ id: 'seg-a' })
    const individually = makeSegment({ id: 'seg-b', deletedAt: individuallyDeletedAt })
    installWorld(entry, [cascaded, individually])
    const { ctx } = makeCtx(entry)

    const before = snapshotOf(makeEntry())
    const result = await deleteEntry.execute({ id: ENTRY_ID }, ctx)
    const log = await deleteEntry.buildLog({ result, snapshots: { before } })

    await deleteEntry.undo({ ctx, logEntry: { payload: log?.payload } })

    expect(entry.deletedAt).toBeNull()
    expect(cascaded.deletedAt).toBeNull()
    expect(cascaded.endedAt).toBeNull()
    expect(individually.deletedAt).toBe(individuallyDeletedAt)
  })

  it('restores a segment that was already closed before the cascade without re-opening it', async () => {
    const { deleteEntry } = await loadCommands()
    const entry = makeEntry()
    const closedAt = new Date('2026-08-26T11:00:00.000Z')
    const closed = makeSegment({ id: 'seg-a', endedAt: closedAt })
    installWorld(entry, [closed])
    const { ctx } = makeCtx(entry)

    const before = snapshotOf(makeEntry())
    const result = await deleteEntry.execute({ id: ENTRY_ID }, ctx)
    const log = await deleteEntry.buildLog({ result, snapshots: { before } })

    await deleteEntry.undo({ ctx, logEntry: { payload: log?.payload } })

    expect(closed.deletedAt).toBeNull()
    expect(closed.endedAt).toBe(closedAt)
  })

  it('restores backfilled segments matching entry.deletedAt for a legacy payload and keeps earlier deletes deleted', async () => {
    const { deleteEntry } = await loadCommands()
    const entryDeletedAt = new Date('2026-08-26T16:42:11.000Z')
    const earlierDeletedAt = new Date('2026-08-26T12:00:00.000Z')
    const entry = makeEntry({ deletedAt: entryDeletedAt })
    const backfilled = makeSegment({ id: 'seg-backfilled', deletedAt: entryDeletedAt, endedAt: entryDeletedAt })
    const earlier = makeSegment({ id: 'seg-earlier', deletedAt: earlierDeletedAt })
    installWorld(entry, [backfilled, earlier])
    const { ctx } = makeCtx(entry)

    await deleteEntry.undo({ ctx, logEntry: { payload: { undo: { before: snapshotOf(makeEntry()) } } } })

    expect(entry.deletedAt).toBeNull()
    expect(backfilled.deletedAt).toBeNull()
    expect(backfilled.endedAt).toBeNull()
    expect(earlier.deletedAt).toBe(earlierDeletedAt)
  })

  it('leaves live un-backfilled segments untouched for a legacy payload', async () => {
    const { deleteEntry } = await loadCommands()
    const entry = makeEntry({ deletedAt: new Date('2026-08-26T16:42:11.000Z') })
    const untouched = makeSegment({ id: 'seg-a' })
    installWorld(entry, [untouched])
    const { ctx } = makeCtx(entry)

    await deleteEntry.undo({ ctx, logEntry: { payload: { undo: { before: snapshotOf(makeEntry()) } } } })

    expect(entry.deletedAt).toBeNull()
    expect(untouched.deletedAt).toBeNull()
  })

  it('restores no segment for a legacy payload when the entry row no longer exists', async () => {
    const { deleteEntry } = await loadCommands()
    const segment = makeSegment({ id: 'seg-a', deletedAt: new Date('2026-08-26T16:42:11.000Z') })
    installWorld(null, [segment])
    const { ctx } = makeCtx(null)

    await deleteEntry.undo({ ctx, logEntry: { payload: { undo: { before: snapshotOf(makeEntry()) } } } })

    expect(mockFindWithDecryption).not.toHaveBeenCalled()
    expect(segment.deletedAt).toBeInstanceOf(Date)
  })
})

describe('create undo/redo', () => {
  it('undoing a create cascades to segments the entry accrued afterwards', async () => {
    const { createEntry } = await loadCommands()
    const entry = makeEntry({ source: 'manual' })
    const open = makeSegment({ id: 'seg-a' })
    const closed = makeSegment({ id: 'seg-b', endedAt: new Date('2026-08-26T11:00:00.000Z') })
    installWorld(entry, [open, closed])
    const { ctx } = makeCtx(entry)

    await createEntry.undo({ ctx, logEntry: { payload: { undo: { after: snapshotOf(entry) } } } })

    expect(entry.deletedAt).toBeInstanceOf(Date)
    expect(open.deletedAt).toBe(entry.deletedAt)
    expect(closed.deletedAt).toBe(entry.deletedAt)
    expect(open.endedAt).toBe(entry.deletedAt)
  })

  it('redo restores exactly the segments the undo cascaded, keyed on the entry instant', async () => {
    const { createEntry } = await loadCommands()
    const entry = makeEntry({ source: 'manual' })
    const individuallyDeletedAt = new Date('2026-08-26T12:00:00.000Z')
    const cascaded = makeSegment({ id: 'seg-a' })
    const individually = makeSegment({ id: 'seg-b', deletedAt: individuallyDeletedAt })
    installWorld(entry, [cascaded, individually])
    const { ctx } = makeCtx(entry)
    const snapshot = snapshotOf(entry)

    await createEntry.undo({ ctx, logEntry: { payload: { undo: { after: snapshot } } } })
    const cascadeInstant = entry.deletedAt as Date
    expect(cascaded.deletedAt).toBe(cascadeInstant)

    await createEntry.redo({ input: {}, ctx, logEntry: { payload: { undo: { after: snapshot } } } })

    expect(cascaded.deletedAt).toBeNull()
    expect(cascaded.endedAt).toBeNull()
    expect(individually.deletedAt).toBe(individuallyDeletedAt)
  })
})

describe('create redo scope isolation', () => {
  /**
   * The segments are in the caller's own scope, so the segment query alone cannot
   * reject this — only the entry lookup's tenant/organization filter can. Drop either
   * predicate from the redo's `findRow` and the foreign row's `deletedAt` is read and the
   * segments come back, failing this test. That makes the assertion falsifiable, which
   * the segment-scoped variant was not.
   */
  it('will not read a soft-deleted entry that belongs to another organization', async () => {
    const { createEntry } = await loadCommands()
    const cascadeInstant = new Date('2026-08-26T16:42:11.000Z')
    const foreignEntry = makeEntry({ source: 'manual', organizationId: OTHER_ORG_ID, deletedAt: cascadeInstant })
    const inScopeSegment = makeSegment({ id: 'seg-a', deletedAt: cascadeInstant, endedAt: cascadeInstant })
    installWorld(foreignEntry, [inScopeSegment])
    const { ctx } = makeCtx(foreignEntry)

    const snapshot = snapshotOf(makeEntry({ source: 'manual' }))

    await createEntry.redo({ input: {}, ctx, logEntry: { payload: { undo: { after: snapshot } } } })

    expect(inScopeSegment.deletedAt).toBe(cascadeInstant)
    expect(inScopeSegment.endedAt).toBe(cascadeInstant)
  })
})

/**
 * The cascade queries segments, and a query issued while the entry already carries a
 * pending scalar change can make the later flush drop that change silently
 * (`packages/core/AGENTS.md` → `withAtomicFlush`; SPEC-018). Each case records the
 * entry's `deletedAt` at the moment the segment query runs: it must still be the
 * pre-mutation value, proving every query precedes the entry's own mutation.
 */
function recordEntryStateAtSegmentQueries(entry: EntryRow): Array<Date | null> {
  const observed: Array<Date | null> = []
  const tableImplementation = mockFindWithDecryption.getMockImplementation()
  mockFindWithDecryption.mockImplementation(async (...args: unknown[]) => {
    const where = args[2] as Record<string, unknown> | undefined
    if (where && 'timeEntryId' in where) observed.push(entry.deletedAt)
    return tableImplementation ? tableImplementation(...args) : []
  })
  return observed
}

describe('segment queries run before the entry is mutated', () => {
  it('delete: queries the segments before stamping the entry', async () => {
    const { deleteEntry } = await loadCommands()
    const entry = makeEntry()
    installWorld(entry, [makeSegment({ id: 'seg-a' })])
    const observed = recordEntryStateAtSegmentQueries(entry)
    const { ctx } = makeCtx(entry)

    await deleteEntry.execute({ id: ENTRY_ID }, ctx)

    expect(observed).toEqual([null])
    expect(entry.deletedAt).toBeInstanceOf(Date)
  })

  it('start_timer undo: queries the segments before stamping the entry', async () => {
    const { startTimer } = await loadCommands()
    const entry = makeEntry()
    installWorld(entry, [makeSegment({ id: 'seg-a' })])
    const observed = recordEntryStateAtSegmentQueries(entry)
    const { ctx } = makeCtx(entry)

    await startTimer.undo({ ctx, logEntry: { payload: { undo: { after: snapshotOf(entry) } } } })

    expect(observed).toEqual([null])
    expect(entry.deletedAt).toBeInstanceOf(Date)
  })

  it('create undo: queries the segments before stamping the entry', async () => {
    const { createEntry } = await loadCommands()
    const entry = makeEntry({ source: 'manual' })
    installWorld(entry, [makeSegment({ id: 'seg-a' })])
    const observed = recordEntryStateAtSegmentQueries(entry)
    const { ctx } = makeCtx(entry)

    await createEntry.undo({ ctx, logEntry: { payload: { undo: { after: snapshotOf(entry) } } } })

    expect(observed).toEqual([null])
    expect(entry.deletedAt).toBeInstanceOf(Date)
  })

  it('delete undo: restores the segments before restoring the entry', async () => {
    const { deleteEntry } = await loadCommands()
    const entry = makeEntry()
    installWorld(entry, [makeSegment({ id: 'seg-a' })])
    const { ctx } = makeCtx(entry)
    const result = await deleteEntry.execute({ id: ENTRY_ID }, ctx)
    const log = await deleteEntry.buildLog({ result, snapshots: { before: snapshotOf(makeEntry()) } })
    const cascadeInstant = entry.deletedAt as Date
    const observed = recordEntryStateAtSegmentQueries(entry)

    await deleteEntry.undo({ ctx, logEntry: { payload: log?.payload } })

    expect(observed).toEqual([cascadeInstant])
    expect(entry.deletedAt).toBeNull()
  })

  it('create redo: issues no entry lookup after it has restored the segments', async () => {
    // Here the entry is read before anything changes either way; the hazard was the
    // row lookup `restoreCreatedRow` ran AFTER a `beforeRestore` hook had already
    // revived the segments. Record each segment's state at every entry lookup.
    const { createEntry } = await loadCommands()
    const entry = makeEntry({ source: 'manual' })
    const segment = makeSegment({ id: 'seg-a' })
    installWorld(entry, [segment])
    const { ctx, em } = makeCtx(entry)
    const snapshot = snapshotOf(entry)
    await createEntry.undo({ ctx, logEntry: { payload: { undo: { after: snapshot } } } })
    const cascadeInstant = entry.deletedAt as Date

    const segmentStateAtEntryLookups: Array<Date | null> = []
    const entryLookup = em.findOne.getMockImplementation()
    em.findOne.mockImplementation(async (...args: unknown[]) => {
      segmentStateAtEntryLookups.push(segment.deletedAt)
      return entryLookup ? entryLookup(...(args as [unknown, Record<string, unknown>])) : null
    })

    await createEntry.redo({ input: {}, ctx, logEntry: { payload: { undo: { after: snapshot } } } })

    expect(segmentStateAtEntryLookups.length).toBeGreaterThan(0)
    expect(segmentStateAtEntryLookups.every((state) => state === cascadeInstant)).toBe(true)
    expect(segment.deletedAt).toBeNull()
    expect(entry.deletedAt).toBeNull()
  })
})

/**
 * `POST /time-entries/{id}/segments` inserts under a PESSIMISTIC_WRITE lock on the live
 * parent. Every cascade has to take that same lock, inside the transaction that commits
 * the deletions, BEFORE it reads the segment set — otherwise a segment can commit between
 * the read and the flush and outlive its deleted parent. Each case records the order of
 * the parent lock and the segment read.
 */
describe('the parent entry is locked before its segments are read', () => {
  function recordLockAndSegmentOrder(em: ReturnType<typeof makeCtx>['em']) {
    const events: string[] = []
    const entryLookup = mockFindOneWithDecryption.getMockImplementation()
    mockFindOneWithDecryption.mockImplementation(async (...args: unknown[]) => {
      const options = args[3] as { lockMode?: unknown } | undefined
      if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) events.push('lock-parent')
      return entryLookup ? entryLookup(...args) : null
    })
    const findOne = em.findOne.getMockImplementation()
    em.findOne.mockImplementation(async (...args: unknown[]) => {
      const options = args[2] as { lockMode?: unknown } | undefined
      if (options?.lockMode === LockMode.PESSIMISTIC_WRITE) events.push('lock-parent')
      return findOne ? findOne(...(args as [unknown, Record<string, unknown>])) : null
    })
    const segmentTable = mockFindWithDecryption.getMockImplementation()
    mockFindWithDecryption.mockImplementation(async (...args: unknown[]) => {
      const where = args[2] as Record<string, unknown> | undefined
      if (where && 'timeEntryId' in where) events.push('read-segments')
      return segmentTable ? segmentTable(...args) : []
    })
    em.flush.mockImplementation(async () => {
      events.push('flush')
    })
    return events
  }

  it('delete: locks the live parent inside the transaction, then reads segments, then flushes', async () => {
    const { deleteEntry } = await loadCommands()
    const entry = makeEntry()
    installWorld(entry, [makeSegment({ id: 'seg-a' })])
    const { ctx, em } = makeCtx(entry)
    const events = recordLockAndSegmentOrder(em)

    await deleteEntry.execute({ id: ENTRY_ID }, ctx)

    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['lock-parent', 'read-segments', 'flush'])
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      em,
      expect.anything(),
      expect.objectContaining({ id: ENTRY_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null }),
      { lockMode: LockMode.PESSIMISTIC_WRITE },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('delete: answers 404 and touches no segment when the locked re-read finds the parent gone', async () => {
    const { deleteEntry } = await loadCommands()
    const entry = makeEntry()
    const segment = makeSegment({ id: 'seg-a' })
    installWorld(entry, [segment])
    mockFindOneWithDecryption.mockImplementation(async (...args: unknown[]) => {
      const options = args[3] as { lockMode?: unknown } | undefined
      return options?.lockMode === LockMode.PESSIMISTIC_WRITE ? null : entry
    })
    const { ctx, em } = makeCtx(entry)

    await expect(deleteEntry.execute({ id: ENTRY_ID }, ctx)).rejects.toMatchObject({ status: 404 })

    const segmentReads = mockFindWithDecryption.mock.calls.filter(
      (call) => 'timeEntryId' in ((call[2] as Record<string, unknown> | undefined) ?? {}),
    )
    expect(segmentReads).toHaveLength(0)
    expect(em.flush).not.toHaveBeenCalled()
    expect(segment.deletedAt).toBeNull()
  })

  it('start_timer undo: locks the parent before reading its segments', async () => {
    const { startTimer } = await loadCommands()
    const entry = makeEntry()
    installWorld(entry, [makeSegment({ id: 'seg-a' })])
    const { ctx, em } = makeCtx(entry)
    const events = recordLockAndSegmentOrder(em)

    await startTimer.undo({ ctx, logEntry: { payload: { undo: { after: snapshotOf(entry) } } } })

    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['lock-parent', 'read-segments', 'flush'])
  })

  it('create undo: locks the parent before reading its segments', async () => {
    const { createEntry } = await loadCommands()
    const entry = makeEntry({ source: 'manual' })
    installWorld(entry, [makeSegment({ id: 'seg-a' })])
    const { ctx, em } = makeCtx(entry)
    const events = recordLockAndSegmentOrder(em)

    await createEntry.undo({ ctx, logEntry: { payload: { undo: { after: snapshotOf(entry) } } } })

    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['lock-parent', 'read-segments', 'flush'])
  })
})

describe('delete undo of an entry whose timer was running', () => {
  it('takes the member timer lock and refuses with 409 when another timer has started since', async () => {
    const { deleteEntry } = await loadCommands()
    const entry = makeEntry()
    const segment = makeSegment({ id: 'seg-a' })
    installWorld(entry, [segment])
    const { ctx, em } = makeCtx(entry)
    const result = await deleteEntry.execute({ id: ENTRY_ID }, ctx)
    const log = await deleteEntry.buildLog({ result, snapshots: { before: snapshotOf(makeEntry()) } })
    const cascadeInstant = entry.deletedAt as Date
    em.flush.mockClear()
    mockFindOneWithDecryption.mockImplementation(async (_em, _entity, where: Record<string, unknown> = {}) => {
      if ((where.id as { $ne?: string } | undefined)?.$ne === ENTRY_ID) {
        return makeEntry({ id: '99999999-9999-4999-8999-999999999999' })
      }
      return entry
    })

    await expect(deleteEntry.undo({ ctx, logEntry: { payload: log?.payload } })).rejects.toMatchObject({ status: 409 })

    expect(em.execute).toHaveBeenCalledWith(
      'select pg_advisory_xact_lock(hashtextextended(?::text, 0))',
      [`staff:timesheets:timer:${TENANT_ID}:${ORG_ID}:${STAFF_MEMBER_ID}`],
    )
    expect(em.flush).not.toHaveBeenCalled()
    expect(entry.deletedAt).toBe(cascadeInstant)
    expect(segment.deletedAt).toBe(cascadeInstant)
  })

  it('does not take the member timer lock when the restored entry was already stopped', async () => {
    const { deleteEntry } = await loadCommands()
    const stoppedAt = new Date('2026-08-26T11:00:00.000Z')
    const entry = makeEntry({ endedAt: stoppedAt })
    installWorld(entry, [makeSegment({ id: 'seg-a', endedAt: stoppedAt })])
    const { ctx, em } = makeCtx(entry)
    const result = await deleteEntry.execute({ id: ENTRY_ID }, ctx)
    const log = await deleteEntry.buildLog({ result, snapshots: { before: snapshotOf(makeEntry({ endedAt: stoppedAt })) } })

    await deleteEntry.undo({ ctx, logEntry: { payload: log?.payload } })

    expect(em.execute).not.toHaveBeenCalled()
    expect(entry.deletedAt).toBeNull()
  })
})
