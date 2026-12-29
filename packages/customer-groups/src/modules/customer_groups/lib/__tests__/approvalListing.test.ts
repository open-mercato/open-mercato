import type { EntityManager } from '@mikro-orm/postgresql'
import { approvalStatusWhere, livePendingWhere, loadApprovalIdPage, loadApprovalPageRows } from '../approvalListing'

const NOW = new Date('2026-12-17T12:00:00.000Z')
const BASE = { tenantId: 't-1', organizationId: { $in: ['o-1'] } }

type FindCall = { where: Record<string, unknown>; options: { limit?: number; offset?: number; orderBy?: unknown; fields?: unknown } | undefined }

function fakeEm(counts: { pending: number; other: number }, idsFor: (where: Record<string, unknown>, limit: number, offset: number) => string[]) {
  const findCalls: FindCall[] = []
  const countCalls: Record<string, unknown>[] = []
  const em = {
    count: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => {
      countCalls.push(where)
      return countCalls.length === 1 ? counts.pending : counts.other
    }),
    find: jest.fn(async (_entity: unknown, where: Record<string, unknown>, options: FindCall['options']) => {
      findCalls.push({ where, options })
      return idsFor(where, options?.limit ?? 0, options?.offset ?? 0).map((id) => ({ id }))
    }),
  }
  return { em: em as unknown as EntityManager, findCalls, countCalls }
}

function isPendingPart(where: Record<string, unknown>): boolean {
  const parts = (where.$and as Record<string, unknown>[]) ?? []
  return parts.some((part) => part.status === 'pending' && !('$or' in part))
}

describe('approvalStatusWhere (derived expiry)', () => {
  it('matches only live pending rows for status=pending', () => {
    expect(approvalStatusWhere('pending', NOW)).toEqual({ status: 'pending', expiresAt: { $gt: NOW } })
    expect(livePendingWhere(NOW)).toEqual({ status: 'pending', expiresAt: { $gt: NOW } })
  })

  it('also matches pending rows past expires_at for status=expired', () => {
    expect(approvalStatusWhere('expired', NOW)).toEqual({
      $or: [{ status: 'expired' }, { status: 'pending', expiresAt: { $lte: NOW } }],
    })
  })

  it('filters terminal statuses directly', () => {
    expect(approvalStatusWhere('approved', NOW)).toEqual({ status: 'approved' })
    expect(approvalStatusWhere('withdrawn', NOW)).toEqual({ status: 'withdrawn' })
  })
})

describe('loadApprovalIdPage', () => {
  it('counts live pending and the rest separately and selects only ids, newest first', async () => {
    const { em, findCalls, countCalls } = fakeEm({ pending: 2, other: 3 }, (where, limit) =>
      (isPendingPart(where) ? ['p1', 'p2'] : ['o1', 'o2', 'o3']).slice(0, limit),
    )
    const page = await loadApprovalIdPage(em, BASE, NOW, 1, 10)
    expect(page).toEqual({ ids: ['p1', 'p2', 'o1', 'o2', 'o3'], total: 5 })
    expect(countCalls[0]).toEqual({ $and: [BASE, { status: 'pending', expiresAt: { $gt: NOW } }] })
    expect(countCalls[1]).toEqual({
      $and: [BASE, { $or: [{ status: { $ne: 'pending' } }, { expiresAt: { $lte: NOW } }] }],
    })
    for (const call of findCalls) {
      expect(call.options?.fields).toEqual(['id'])
      expect(call.options?.orderBy).toEqual({ createdAt: 'desc', id: 'desc' })
    }
  })

  it('fills a page that crosses the pending boundary from the start of the rest', async () => {
    const { em, findCalls } = fakeEm({ pending: 3, other: 5 }, (where, limit, offset) =>
      (isPendingPart(where) ? ['p1', 'p2', 'p3'] : ['o1', 'o2', 'o3', 'o4', 'o5']).slice(offset, offset + limit),
    )
    const page = await loadApprovalIdPage(em, BASE, NOW, 2, 2)
    expect(page.ids).toEqual(['p3', 'o1'])
    expect(findCalls.map((call) => [call.options?.limit, call.options?.offset])).toEqual([
      [2, 2],
      [1, 0],
    ])
  })

  it('skips the pending query on a page wholly past the pending rows', async () => {
    const { em, findCalls } = fakeEm({ pending: 3, other: 5 }, (where, limit, offset) =>
      (isPendingPart(where) ? ['p1', 'p2', 'p3'] : ['o1', 'o2', 'o3', 'o4', 'o5']).slice(offset, offset + limit),
    )
    const page = await loadApprovalIdPage(em, BASE, NOW, 3, 2)
    expect(page.ids).toEqual(['o2', 'o3'])
    expect(findCalls).toHaveLength(1)
    expect(findCalls[0].options).toMatchObject({ limit: 2, offset: 1 })
  })

  it('does not query the rest while the page is full of pending rows', async () => {
    const { em, findCalls } = fakeEm({ pending: 5, other: 5 }, (_where, limit) => ['p1', 'p2', 'p3', 'p4', 'p5'].slice(0, limit))
    const page = await loadApprovalIdPage(em, BASE, NOW, 1, 2)
    expect(page).toEqual({ ids: ['p1', 'p2'], total: 10 })
    expect(findCalls).toHaveLength(1)
  })
})

describe('loadApprovalPageRows', () => {
  it('re-reads the page by id inside the same scope and keeps the page order', async () => {
    const find = jest.fn(async () => [{ id: 'b' }, { id: 'a' }])
    const em = { find } as unknown as EntityManager
    const rows = await loadApprovalPageRows(em, BASE, ['a', 'b', 'missing'], { tenantId: 't-1' })
    expect(rows.map((row) => row.id)).toEqual(['a', 'b'])
    expect(find).toHaveBeenCalledWith(
      expect.anything(),
      { $and: [BASE, { id: { $in: ['a', 'b', 'missing'] } }] },
      undefined,
    )
  })

  it('does not query for an empty page', async () => {
    const find = jest.fn()
    await expect(loadApprovalPageRows({ find } as unknown as EntityManager, BASE, [], { tenantId: 't-1' })).resolves.toEqual([])
    expect(find).not.toHaveBeenCalled()
  })
})
