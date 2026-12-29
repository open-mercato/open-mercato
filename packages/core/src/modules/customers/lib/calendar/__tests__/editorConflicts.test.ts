import { findConflicts, findEditorConflictItems, findEditorConflicts } from '../conflicts'
import { createDefaultFormState, KIND_CONFIG, resolveSavedOwnerUserId } from '../editorPayload'
import { expandOccurrences } from '../recurrence'
import { makeCalendarItem, makePayload } from './fixtures'

function at(hour: number, minute = 0): Date {
  return new Date(2026, 5, 1, hour, minute, 0, 0)
}

function atDay(day: number, hour: number, minute = 0): Date {
  return new Date(2026, 5, day, hour, minute, 0, 0)
}

function dailySeries(): ReturnType<typeof makeCalendarItem> {
  return makeCalendarItem({
    id: 'rec',
    start: atDay(1, 9),
    end: atDay(1, 9, 30),
    ownerUserId: 'owner-1',
    raw: makePayload({
      id: 'rec',
      recurrenceRule: 'FREQ=DAILY;COUNT=3',
      scheduledAt: atDay(1, 9).toISOString(),
      durationMinutes: 30,
      ownerUserId: 'owner-1',
    }),
  })
}

describe('findEditorConflictItems', () => {
  it('reads participants once per simultaneous candidate, including matches', () => {
    const readParticipants = jest.fn(() => [])
    const others = Array.from({ length: 500 }, (_, index) => {
      const item = makeCalendarItem({ id: String(index), start: at(9), end: at(10), ownerUserId: String(index) })
      return Object.defineProperty(item, 'participants', { get: readParticipants })
    })
    const conflicts = findEditorConflicts({ start: at(9), end: at(10), ownerUserId: '23', participants: [] }, others, null)
    expect(conflicts.map(({ item }) => item.id)).toEqual(['23'])
    expect(readParticipants).toHaveBeenCalledTimes(500)
  })

  it('orders matches by start, including busy external events and excluding free ones', () => {
    const draft = { start: at(9), end: at(10), ownerUserId: 'me', participants: [] }
    const external = {
      key: 'external', sourceId: 'external', id: 'external', kind: 'busy' as const, busy: true, redacted: true,
      ownerUserId: 'me', startsAt: at(8).toISOString(), endsAt: at(10).toISOString(), allDay: false,
    }
    const others = [
      makeCalendarItem({ ...draft, id: 'later', start: at(9, 15) }),
      makeCalendarItem({ ...draft, id: 'free', external: { ...external, busy: false } }),
      makeCalendarItem({ ...draft, id: 'busy', start: at(8), external }),
      makeCalendarItem({ ...draft, id: 'same-time' }),
    ]
    expect(findEditorConflictItems(draft, others, null).map((item) => item.id)).toEqual(['busy', 'same-time', 'later'])
  })

  describe.each(['all', 'mine'] as const)('cross-role editor conflicts in scope %s', (scope) => {
    it.each([true, false])('matches either editor role (draft owns shared user: %s)', (draftOwnsUser) => {
      const other = makeCalendarItem({
        id: 'other',
        start: at(9, 30),
        end: at(10, 30),
        ownerUserId: draftOwnsUser ? 'other-owner' : 'shared-user',
        participants: draftOwnsUser ? [{ userId: 'shared-user', name: 'Alex' }] : [],
      })
      const draft = {
        start: at(9),
        end: at(10),
        ownerUserId: draftOwnsUser ? 'shared-user' : null,
        participants: draftOwnsUser ? [] : [{ userId: 'shared-user', name: 'Alex' }],
      }
      const options = { scope, currentUserId: 'shared-user' }
      const result = findEditorConflicts(draft, [other], null, options)
      const gridDraft = makeCalendarItem({ id: 'draft', ...draft })

      expect(result).toEqual([{
        item: other,
        shared: [{ kind: 'person', key: 'user:shared-user', label: 'Alex' }],
      }])
      expect(findEditorConflictItems(draft, [other], null, options)).toEqual([other])
      expect(findConflicts([gridDraft, other], options).get('draft')).toEqual(['other'])
      expect(findEditorConflicts(draft, [other], 'other', options)).toEqual([])
    })
  })

  it('reports an actor once across owner and participant roles and preserves a participant label', () => {
    const other = makeCalendarItem({
      id: 'other',
      start: at(9, 30),
      end: at(10, 30),
      ownerUserId: 'shared-user',
      participants: [{ userId: 'shared-user', email: 'alex@example.org' }],
    })
    const [conflict] = findEditorConflicts(
      {
        start: at(9),
        end: at(10),
        ownerUserId: 'shared-user',
        participants: [{ userId: 'shared-user', name: 'Alex' }, { userId: 'shared-user', name: 'Duplicate' }],
        ownerLabel: 'Assignee fallback',
      },
      [other],
      null,
    )

    expect(conflict?.shared).toEqual([{ kind: 'person', key: 'user:shared-user', label: 'Alex' }])
  })

  it('uses the editor owner label when a cross-role participant has no label', () => {
    const other = makeCalendarItem({
      id: 'other',
      start: at(9, 30),
      end: at(10, 30),
      participants: [{ userId: 'shared-user' }],
    })
    const [conflict] = findEditorConflicts(
      { start: at(9), end: at(10), ownerUserId: 'shared-user', participants: [], ownerLabel: 'Alex Assignee' },
      [other],
      null,
    )

    expect(conflict?.shared).toEqual([{ kind: 'person', key: 'user:shared-user', label: 'Alex Assignee' }])
  })

  it('flags an overlapping item that shares the owner', () => {
    const others = [makeCalendarItem({ id: 'a', start: at(9, 30), end: at(10, 30), ownerUserId: 'owner-1' })]
    const result = findEditorConflictItems(
      { start: at(9), end: at(10), ownerUserId: 'owner-1', participants: [] },
      others,
      null,
    )
    expect(result.map((item) => item.id)).toEqual(['a'])
  })

  it('flags an overlapping item that shares a participant even when owners differ', () => {
    const others = [
      makeCalendarItem({
        id: 'b',
        start: at(9, 30),
        end: at(10, 30),
        ownerUserId: 'owner-2',
        participants: [{ userId: 'p-1', name: 'Pat' }],
      }),
    ]
    const result = findEditorConflictItems(
      { start: at(9), end: at(10), ownerUserId: 'owner-1', participants: [{ userId: 'p-1' }] },
      others,
      null,
    )
    expect(result.map((item) => item.id)).toEqual(['b'])
  })

  it('does not flag an overlapping item with no shared owner or participant', () => {
    const others = [
      makeCalendarItem({ id: 'c', start: at(9, 30), end: at(10, 30), ownerUserId: 'owner-2', participants: [{ userId: 'p-9' }] }),
    ]
    expect(
      findEditorConflictItems(
        { start: at(9), end: at(10), ownerUserId: 'owner-1', participants: [{ userId: 'p-1' }] },
        others,
        null,
      ),
    ).toEqual([])
  })

  it('does not flag a non-overlapping item even with a shared owner', () => {
    const others = [makeCalendarItem({ id: 'd', start: at(11), end: at(12), ownerUserId: 'owner-1' })]
    expect(
      findEditorConflictItems({ start: at(9), end: at(10), ownerUserId: 'owner-1', participants: [] }, others, null),
    ).toEqual([])
  })

  it('excludes the edited record by id', () => {
    const others = [makeCalendarItem({ id: 'self', start: at(9, 30), end: at(10, 30), ownerUserId: 'owner-1' })]
    expect(
      findEditorConflictItems({ start: at(9), end: at(10), ownerUserId: 'owner-1', participants: [] }, others, 'self'),
    ).toEqual([])
  })

  it('ignores canceled items', () => {
    const others = [
      makeCalendarItem({ id: 'cx', start: at(9, 30), end: at(10, 30), ownerUserId: 'owner-1', status: 'canceled' }),
    ]
    expect(
      findEditorConflictItems({ start: at(9), end: at(10), ownerUserId: 'owner-1', participants: [] }, others, null),
    ).toEqual([])
  })

  it('does not warn when the edited draft itself is canceled (matches the grid excluding canceled)', () => {
    const others = [makeCalendarItem({ id: 'a', start: at(9, 30), end: at(10, 30), ownerUserId: 'owner-1' })]
    // Same overlap as the owner-match case, but the draft is canceled → no warning.
    expect(
      findEditorConflictItems(
        { start: at(9), end: at(10), ownerUserId: 'owner-1', participants: [], status: 'canceled' },
        others,
        null,
      ),
    ).toEqual([])
  })

  it('still warns when the edited draft is done (only canceled is excluded, mirroring the grid)', () => {
    const others = [makeCalendarItem({ id: 'a', start: at(9, 30), end: at(10, 30), ownerUserId: 'owner-1' })]
    const result = findEditorConflictItems(
      { start: at(9), end: at(10), ownerUserId: 'owner-1', participants: [], status: 'done' },
      others,
      null,
    )
    expect(result.map((item) => item.id)).toEqual(['a'])
  })

  it('detects a conflict against a recurring series occurrence (not just the series start)', () => {
    const occurrences = expandOccurrences(dailySeries(), { from: atDay(1, 0), to: atDay(3, 23, 59) })
    // A separate event overlapping the day-2 occurrence, sharing the owner.
    const result = findEditorConflictItems(
      { start: atDay(2, 9), end: atDay(2, 9, 30), ownerUserId: 'owner-1', participants: [] },
      occurrences,
      'other',
    )
    expect(result).toHaveLength(1)
    expect(result[0].start.getDate()).toBe(2)
  })

  it('does not flag an edited recurring series against its own occurrences (raw.id exclusion)', () => {
    const occurrences = expandOccurrences(dailySeries(), { from: atDay(1, 0), to: atDay(3, 23, 59) })
    // Editing the series itself → excludeId is the series raw id; every occurrence is dropped.
    const result = findEditorConflictItems(
      { start: atDay(1, 9), end: atDay(1, 9, 30), ownerUserId: 'owner-1', participants: [] },
      occurrences,
      'rec',
    )
    expect(result).toEqual([])
  })

  it('scope "mine" suppresses the warning when the current user is not in the draft', () => {
    // Draft owned by a colleague, overlapping that colleague's other meeting.
    const others = [makeCalendarItem({ id: 'a', start: at(9, 30), end: at(10, 30), ownerUserId: 'owner-1' })]
    const result = findEditorConflictItems(
      { start: at(9), end: at(10), ownerUserId: 'owner-1', participants: [] },
      others,
      null,
      { scope: 'mine', currentUserId: 'user-me' },
    )
    expect(result).toEqual([])
  })

  it('scope "mine" warns when the current user is an actor of both the draft and the candidate', () => {
    const others = [makeCalendarItem({ id: 'a', start: at(9, 30), end: at(10, 30), ownerUserId: 'user-me' })]
    const result = findEditorConflictItems(
      { start: at(9), end: at(10), ownerUserId: 'user-me', participants: [] },
      others,
      null,
      { scope: 'mine', currentUserId: 'user-me' },
    )
    expect(result.map((item) => item.id)).toEqual(['a'])
  })
})

describe('resolveSavedOwnerUserId', () => {
  it('uses the assignee as the owner for tasks (people === assignee)', () => {
    const form = { ...createDefaultFormState(), kind: 'task' as const, assigneeUserId: 'user-7' }
    // Edit flag is irrelevant for tasks — the assignee is always the saved owner.
    expect(resolveSavedOwnerUserId(KIND_CONFIG.task, form, false, null)).toBe('user-7')
    expect(resolveSavedOwnerUserId(KIND_CONFIG.task, form, true, 'stale-owner')).toBe('user-7')
  })

  it('returns null for a task with no assignee', () => {
    const form = { ...createDefaultFormState(), kind: 'task' as const, assigneeUserId: null }
    expect(resolveSavedOwnerUserId(KIND_CONFIG.task, form, false, null)).toBeNull()
  })

  it('saves a new non-task ownerless (matches buildInteractionPayload omitting ownerUserId on create)', () => {
    const form = createDefaultFormState()
    expect(resolveSavedOwnerUserId(KIND_CONFIG.meeting, form, false, null)).toBeNull()
  })

  it('flags an overlapping item that books the same resource even when no person is shared', () => {
    const room = { id: 'room-1', type: 'resource', label: 'Focus Room 1' }
    const others = [
      makeCalendarItem({ id: 'booked', start: at(9, 30), end: at(10, 30), raw: makePayload({ id: 'booked', linkedEntities: [room] }) }),
      makeCalendarItem({ id: 'other-room', start: at(9, 30), end: at(10, 30), raw: makePayload({ id: 'other-room', linkedEntities: [{ id: 'room-2', type: 'resource', label: 'Focus Room 2' }] }) }),
      makeCalendarItem({ id: 'deal-link', start: at(9, 30), end: at(10, 30), raw: makePayload({ id: 'deal-link', linkedEntities: [{ id: 'room-1', type: 'deal', label: 'Not a resource' }] }) }),
    ]
    const result = findEditorConflicts(
      { start: at(9), end: at(10), ownerUserId: null, participants: [], resources: [{ id: 'room-1', label: 'Focus Room 1' }] },
      others,
      null,
    )
    expect(result.map((conflict) => conflict.item.id)).toEqual(['booked'])
    expect(result[0]!.shared).toEqual([{ kind: 'resource', key: 'resource:room-1', label: 'Focus Room 1' }])
  })

  it('names every double-booked person and resource of a conflict', () => {
    const others = [
      makeCalendarItem({
        id: 'visit',
        start: at(9, 30),
        end: at(10, 30),
        participants: [{ userId: 'p-1', name: 'Alex Chen' }, { userId: 'p-2', name: 'Someone Else' }],
        raw: makePayload({ id: 'visit', linkedEntities: [{ id: 'room-1', type: 'resource', label: 'Focus Room 1' }] }),
      }),
    ]
    const [conflict] = findEditorConflicts(
      {
        start: at(9),
        end: at(10),
        ownerUserId: null,
        participants: [{ userId: 'p-1', name: 'Alex Chen' }],
        resources: [{ id: 'room-1', label: 'Focus Room 1' }],
      },
      others,
      null,
    )
    expect(conflict!.shared.map((subject) => subject.label)).toEqual(['Alex Chen', 'Focus Room 1'])
  })

  it('flags a double-booked resource in the "mine" scope even when the current user is in neither event', () => {
    const room = { id: 'room-1', type: 'resource', label: 'Focus Room 1' }
    const others = [
      makeCalendarItem({ id: 'booked', start: at(9, 30), end: at(10, 30), participants: [{ userId: 'p-9', name: 'Pat' }], raw: makePayload({ id: 'booked', linkedEntities: [room] }) }),
      makeCalendarItem({ id: 'people-only', start: at(9, 30), end: at(10, 30), participants: [{ userId: 'p-1', name: 'Alex' }] }),
    ]
    const result = findEditorConflicts(
      { start: at(9), end: at(10), ownerUserId: null, participants: [{ userId: 'p-1', name: 'Alex' }], resources: [{ id: 'room-1', label: 'Focus Room 1' }] },
      others,
      null,
      { scope: 'mine', currentUserId: 'someone-else' },
    )
    expect(result.map((conflict) => conflict.item.id)).toEqual(['booked'])
  })

  it('names a shared owner who is not a participant when the editor knows the name', () => {
    const others = [makeCalendarItem({ id: 'task', start: at(9, 30), end: at(10, 30), ownerUserId: 'owner-1' })]
    const named = findEditorConflicts(
      { start: at(9), end: at(10), ownerUserId: 'owner-1', participants: [], ownerLabel: 'Sam Assignee' },
      others,
      null,
    )
    expect(named[0]!.shared).toEqual([{ kind: 'person', key: 'user:owner-1', label: 'Sam Assignee' }])
    const unnamed = findEditorConflicts({ start: at(9), end: at(10), ownerUserId: 'owner-1', participants: [] }, others, null)
    expect(unnamed[0]!.shared).toEqual([{ kind: 'person', key: 'user:owner-1', label: '' }])
  })

  it('rings two grid events that book the same resource', () => {
    const room = { id: 'room-1', type: 'resource', label: 'Focus Room 1' }
    const conflicts = findConflicts([
      makeCalendarItem({ id: 'a', start: at(9), end: at(10), raw: makePayload({ id: 'a', linkedEntities: [room] }) }),
      makeCalendarItem({ id: 'b', start: at(9, 30), end: at(10, 30), raw: makePayload({ id: 'b', linkedEntities: [room] }) }),
      makeCalendarItem({ id: 'c', start: at(9, 30), end: at(10, 30), raw: makePayload({ id: 'c' }) }),
    ])
    expect(conflicts.get('a')).toEqual(['b'])
    expect(conflicts.get('b')).toEqual(['a'])
    expect(conflicts.has('c')).toBe(false)
  })

  it('preserves the existing owner when editing a non-task', () => {
    const form = createDefaultFormState()
    expect(resolveSavedOwnerUserId(KIND_CONFIG.meeting, form, true, 'existing-owner')).toBe('existing-owner')
  })
})
