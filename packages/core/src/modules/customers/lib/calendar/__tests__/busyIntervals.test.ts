import { projectBusyIntervals } from '../busyIntervals'

const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherUserId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const resourceId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const organizationId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const from = new Date('2026-12-22T00:00:00Z')
const to = new Date('2026-12-23T00:00:00Z')

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: 'interaction-1',
    organizationId,
    status: 'planned',
    interactionType: 'meeting',
    scheduledAt: new Date('2026-12-22T10:00:00Z'),
    durationMinutes: 45,
    ownerUserId: userId,
    participants: null,
    linkedEntities: null,
    ...overrides,
  }
}

describe('projectBusyIntervals', () => {
  it('returns the owner busy interval with only timing data', () => {
    const [interval, ...rest] = projectBusyIntervals([candidate()], { from, to, userIds: [userId] })
    expect(rest).toEqual([])
    expect(interval).toEqual({
      interactionId: 'interaction-1',
      organizationId,
      start: new Date('2026-12-22T10:00:00Z'),
      end: new Date('2026-12-22T10:45:00Z'),
      allDay: false,
      userIds: [userId],
      resourceIds: [],
    })
  })

  it('defaults the duration to 30 minutes', () => {
    const [interval] = projectBusyIntervals([candidate({ durationMinutes: null })], { from, to, userIds: [userId] })
    expect(interval.end.toISOString()).toBe('2026-12-22T10:30:00.000Z')
  })

  it('matches participants and linked resources, ignores unrelated rows', () => {
    const rows = [
      candidate({ id: 'participant', ownerUserId: otherUserId, participants: [{ userId }] }),
      candidate({ id: 'resource', ownerUserId: otherUserId, linkedEntities: [{ id: resourceId, type: 'resource', label: 'Room' }] }),
      candidate({ id: 'unrelated', ownerUserId: otherUserId }),
    ]
    const intervals = projectBusyIntervals(rows, { from, to, userIds: [userId], resourceIds: [resourceId] })
    expect(intervals.map((interval) => interval.interactionId).sort()).toEqual(['participant', 'resource'])
    expect(intervals.find((interval) => interval.interactionId === 'resource')?.resourceIds).toEqual([resourceId])
  })

  it('skips canceled, done, email and excluded interactions', () => {
    const rows = [
      candidate({ id: 'canceled', status: 'canceled' }),
      candidate({ id: 'done', status: 'done' }),
      candidate({ id: 'email', interactionType: 'email' }),
      candidate({ id: 'excluded' }),
    ]
    expect(projectBusyIntervals(rows, { from, to, userIds: [userId], excludeInteractionIds: ['excluded'] })).toEqual([])
  })

  it('drops intervals outside the range', () => {
    const rows = [candidate({ scheduledAt: new Date('2026-12-21T23:00:00Z'), durationMinutes: 60 })]
    expect(projectBusyIntervals(rows, { from, to, userIds: [userId] })).toEqual([])
  })

  it('expands recurring series into occurrences inside the range', () => {
    const rows = [candidate({
      scheduledAt: new Date('2026-12-20T10:00:00Z'),
      recurrenceRule: 'FREQ=DAILY',
      durationMinutes: 30,
    })]
    const intervals = projectBusyIntervals(rows, { from, to, userIds: [userId] })
    expect(intervals.map((interval) => interval.start.toISOString())).toEqual(['2026-12-22T10:00:00.000Z'])
  })
})
