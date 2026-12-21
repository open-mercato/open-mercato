import { computeFreeSlots } from '../freeSlots'

const at = (iso: string) => Date.parse(iso)
const iso = (value: number) => new Date(value).toISOString()

describe('computeFreeSlots', () => {
  const range = { start: at('2026-12-22T09:00:00Z'), end: at('2026-12-22T12:00:00Z') }

  it('cuts an unblocked range into consecutive 30 minute slots', () => {
    const { slots, truncated } = computeFreeSlots({ range, blockers: [], slotMinutes: 30, limit: 100 })
    expect(truncated).toBe(false)
    expect(slots.map((slot) => iso(slot.start))).toEqual([
      '2026-12-22T09:00:00.000Z',
      '2026-12-22T09:30:00.000Z',
      '2026-12-22T10:00:00.000Z',
      '2026-12-22T10:30:00.000Z',
      '2026-12-22T11:00:00.000Z',
      '2026-12-22T11:30:00.000Z',
    ])
    expect(iso(slots[0].end)).toBe('2026-12-22T09:30:00.000Z')
  })

  it('skips slots overlapping blockers and realigns to the step grid after a blocker', () => {
    const { slots } = computeFreeSlots({
      range,
      blockers: [
        { start: at('2026-12-22T09:10:00Z'), end: at('2026-12-22T09:40:00Z') },
        { start: at('2026-12-22T10:30:00Z'), end: at('2026-12-22T11:30:00Z') },
      ],
      slotMinutes: 30,
      limit: 100,
    })
    expect(slots.map((slot) => iso(slot.start))).toEqual([
      '2026-12-22T10:00:00.000Z',
      '2026-12-22T11:30:00.000Z',
    ])
  })

  it('merges overlapping and adjacent blockers', () => {
    const { slots } = computeFreeSlots({
      range,
      blockers: [
        { start: at('2026-12-22T09:00:00Z'), end: at('2026-12-22T10:00:00Z') },
        { start: at('2026-12-22T09:30:00Z'), end: at('2026-12-22T11:00:00Z') },
        { start: at('2026-12-22T11:00:00Z'), end: at('2026-12-22T11:30:00Z') },
      ],
      slotMinutes: 30,
      limit: 100,
    })
    expect(slots.map((slot) => iso(slot.start))).toEqual(['2026-12-22T11:30:00.000Z'])
  })

  it('supports a step shorter than the slot length', () => {
    const { slots } = computeFreeSlots({
      range: { start: range.start, end: at('2026-12-22T10:00:00Z') },
      blockers: [],
      slotMinutes: 45,
      stepMinutes: 15,
      limit: 100,
    })
    expect(slots.map((slot) => iso(slot.start))).toEqual([
      '2026-12-22T09:00:00.000Z',
      '2026-12-22T09:15:00.000Z',
    ])
  })

  it('drops slots starting before notBefore, keeping the grid', () => {
    const { slots } = computeFreeSlots({
      range,
      blockers: [],
      slotMinutes: 30,
      notBefore: at('2026-12-22T10:05:00Z'),
      limit: 100,
    })
    expect(iso(slots[0].start)).toBe('2026-12-22T10:30:00.000Z')
    expect(slots).toHaveLength(3)
  })

  it('reports truncation at the limit', () => {
    const { slots, truncated } = computeFreeSlots({ range, blockers: [], slotMinutes: 30, limit: 2 })
    expect(slots).toHaveLength(2)
    expect(truncated).toBe(true)
  })

  it('returns no slot when the range is shorter than a slot', () => {
    const { slots } = computeFreeSlots({
      range: { start: range.start, end: at('2026-12-22T09:20:00Z') },
      blockers: [],
      slotMinutes: 30,
      limit: 10,
    })
    expect(slots).toEqual([])
  })
})
