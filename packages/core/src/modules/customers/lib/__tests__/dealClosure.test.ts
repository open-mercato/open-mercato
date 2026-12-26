import { effectiveDealOutcome, resolveDealClosure } from '../dealClosure'
import { DEFAULT_DEAL_STATUS_VOCABULARY as defaults } from '../dealStatus'

const vocabulary = { won: ['signed'], lost: ['declined'], closed: ['archived'] }

describe('deal closure cycles', () => {
  it('keeps legacy outcome-only writes terminal without changing an active status', () => {
    expect(resolveDealClosure(null, { closureOutcome: 'won' }, vocabulary)).toMatchObject({
      status: 'open', closureOutcome: 'won', closedAt: expect.any(Date), event: 'won',
    })
  })

  it('does not reopen an outcome-only record when a details edit echoes the active status', () => {
    const current = { status: 'open', closureOutcome: 'won', closedAt: new Date('2026-03-31T12:00:00Z') }
    const input = { status: 'open' }
    expect(resolveDealClosure(current, input, defaults)).toMatchObject({ ...current, reopens: false, event: null })
    expect(resolveDealClosure(current, input, defaults, { reopen: true })).toMatchObject({
      closedAt: null, closureOutcome: null, reopens: true,
    })
  })

  it.each(['won', 'lost'] as const)('accepts a neutral closed status with the explicit %s outcome', (outcome) => {
    const current = { status: 'open', closedAt: null }
    const input = { status: 'closed', closureOutcome: outcome }
    const closed = resolveDealClosure(current, input, defaults)
    expect(closed).toMatchObject({
      status: 'closed', closureOutcome: outcome, closedAt: expect.any(Date), event: outcome, clearLoss: outcome !== 'lost',
    })
    expect(resolveDealClosure(closed, input, defaults)).toMatchObject({
      closedAt: closed?.closedAt, closureOutcome: outcome, event: null,
    })
  })

  it('distinguishes tenant-specific neutral statuses from open or conflicting statuses', () => {
    const input = { status: 'archived', closureOutcome: 'lost' } as const
    expect(resolveDealClosure(null, input, vocabulary)).toMatchObject({ status: 'archived', closureOutcome: 'lost' })
    expect(resolveDealClosure(null, input, defaults)).toBeNull()
    expect(resolveDealClosure(null, { ...input, status: 'open' }, defaults)).toBeNull()
    expect(resolveDealClosure(null, { ...input, status: 'signed' }, vocabulary)).toBeNull()
  })

  it('recognizes neutral terminal aliases only in the owning tenant', () => {
    expect(resolveDealClosure(null, { status: 'archived' }, vocabulary)).toMatchObject({
      closedAt: expect.any(Date), closureOutcome: null, event: null,
    })
    expect(resolveDealClosure(null, { status: 'archived' }, defaults)?.closedAt).toBeNull()
  })

  it('preserves unknown historical dates on correction and does not double-count contradictory legacy rows', () => {
    const historical = { status: 'signed', closureOutcome: 'lost', closedAt: null }
    expect(effectiveDealOutcome(historical, vocabulary)).toBe('lost')
    expect(resolveDealClosure(historical, { status: 'won' }, vocabulary)).toMatchObject({
      status: 'signed', closureOutcome: 'won', closedAt: null, event: 'won', clearLoss: true,
    })
  })

  it('keeps the first known date across subsequent terminal selections and reclassified status echoes', () => {
    const closedAt = new Date('2026-04-01T00:00:00.000Z')
    const original = { status: 'signed', closureOutcome: 'won', closedAt }
    expect(resolveDealClosure(original, { status: 'signed' }, defaults)).toMatchObject({
      closedAt, closureOutcome: 'won', reopens: false, event: null,
    })
    expect(resolveDealClosure(original, { status: 'closed' }, defaults)).toMatchObject({
      closedAt, closureOutcome: null, reopens: false, event: null,
    })
    expect(resolveDealClosure(original, { status: 'open' }, defaults)).toMatchObject({
      closedAt: null, closureOutcome: null, reopens: true, event: null,
    })
  })
})
