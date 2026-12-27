import type { CalendarItem, CalendarItemStatus, CalendarParticipant } from '../../components/calendar/types'
import { parseLinkedEntities } from './editorPayload'
import { participantActorKey } from './participantIdentity'
import type { ConflictScope } from './preferences'

export const EDITOR_DRAFT_CONFLICT_ID = '__draft__'

export type FindConflictsOptions = {
  // 'all' (default) flags any overlap that shares a person or a resource. 'mine'
  // narrows the PEOPLE overlaps to those where `currentUserId` is an actor of BOTH
  // events (the user is double-booked); a shared resource is flagged in both
  // scopes. 'mine' with no `currentUserId` degrades to 'all' — it cannot resolve
  // "mine".
  scope?: ConflictScope
  currentUserId?: string | null
}

export type ConflictSubject = { kind: 'person' | 'resource'; key: string; label: string }

function participantLabel(participant: CalendarParticipant): string {
  return participant.name?.trim() || participant.email?.trim() || ''
}

function actorLabels(item: CalendarItem): Map<string, string> {
  const actors = new Map<string, string>()
  if (item.ownerUserId) actors.set(`user:${item.ownerUserId}`, '')
  for (const participant of item.participants) {
    const key = participantActorKey(participant)
    if (key !== null && !actors.get(key)) actors.set(key, participantLabel(participant))
  }
  return actors
}

function bookedResources(item: CalendarItem): Array<{ id: string; label: string }> {
  return parseLinkedEntities((item.raw as { linkedEntities?: unknown }).linkedEntities).resources
}

/**
 * The people and resources two events have in common — what makes an overlap a
 * double-booking. A person is shared through the owner or a participant; a
 * resource through a `resource` link. Labels are empty when the event carries no
 * name for the subject.
 */
export function sharedConflictSubjects(first: CalendarItem, second: CalendarItem): ConflictSubject[] {
  const shared = new Map<string, ConflictSubject>()
  const secondActors = actorLabels(second)
  for (const [key, label] of actorLabels(first)) {
    if (!secondActors.has(key)) continue
    shared.set(key, { kind: 'person', key, label: label || secondActors.get(key) || '' })
  }
  const firstResources = bookedResources(first)
  if (firstResources.length > 0) {
    const secondResources = new Map(bookedResources(second).map((resource) => [resource.id, resource]))
    for (const resource of firstResources) {
      const other = secondResources.get(resource.id)
      if (!other) continue
      const key = `resource:${resource.id}`
      const label = resource.label !== resource.id ? resource.label : other.label !== other.id ? other.label : ''
      shared.set(key, { kind: 'resource', key, label })
    }
  }
  return [...shared.values()]
}

function isActor(item: CalendarItem, userId: string): boolean {
  if (item.ownerUserId === userId) return true
  return item.participants.some((participant) => participant.userId === userId)
}

function appendConflict(conflicts: Map<string, string[]>, itemId: string, otherId: string): void {
  const existing = conflicts.get(itemId)
  if (existing) existing.push(otherId)
  else conflicts.set(itemId, [otherId])
}

function isConflictCandidate(item: CalendarItem): boolean {
  return item.status !== 'canceled' && (!item.external || item.external.busy)
}

function conflictingSubjects(first: CalendarItem, second: CalendarItem, options: FindConflictsOptions): ConflictSubject[] | null {
  if (first.start >= second.end || second.start >= first.end) return null
  const shared = sharedConflictSubjects(first, second)
  if (shared.length === 0) return null
  const { scope, currentUserId } = options
  if (
    scope === 'mine' && currentUserId
    && !shared.some((subject) => subject.kind === 'resource')
    && !(isActor(first, currentUserId) && isActor(second, currentUserId))
  ) return null
  return shared
}

export function findConflicts(items: CalendarItem[], options: FindConflictsOptions = {}): Map<string, string[]> {
  const conflicts = new Map<string, string[]>()
  const candidates = items
    .filter(isConflictCandidate)
    .sort((first, second) => first.start.getTime() - second.start.getTime())

  for (let index = 0; index < candidates.length; index += 1) {
    const current = candidates[index]
    const currentEnd = current.end.getTime()
    for (let lookahead = index + 1; lookahead < candidates.length; lookahead += 1) {
      const other = candidates[lookahead]
      if (other.start.getTime() >= currentEnd) break
      if (!conflictingSubjects(current, other, options)) continue
      appendConflict(conflicts, current.id, other.id)
      appendConflict(conflicts, other.id, current.id)
    }
  }
  return conflicts
}

export type EditorConflictDraft = {
  start: Date
  end: Date
  ownerUserId: string | null
  participants: CalendarParticipant[]
  // The edited record's status. A canceled draft is excluded by `findConflicts`
  // exactly as the grid excludes canceled items, so the editor never warns about
  // a record the grid would not badge/ring. Defaults to 'planned'.
  status?: CalendarItemStatus
  resources?: Array<{ id: string; label: string }>
  // Display name of `ownerUserId`, when the editor knows it (a task's assignee).
  // An owner who is not also a participant has no name on either event.
  ownerLabel?: string | null
}

export type EditorConflict = { item: CalendarItem; shared: ConflictSubject[] }

/**
 * Resolves the items a calendar editor draft conflicts with, using the SAME
 * `findConflicts` rules as the grid (overlap + shared owner/participant/resource)
 * so the editor's conflict warning is always consistent with the grid
 * badges/rings. Each conflict names the people and resources that are
 * double-booked. The edited record itself (`excludeId`) is never treated as a
 * conflict.
 */
export function findEditorConflicts(
  draft: EditorConflictDraft,
  others: CalendarItem[],
  excludeId: string | null,
  options: FindConflictsOptions = {},
): EditorConflict[] {
  const draftStatus: CalendarItemStatus = draft.status ?? 'planned'
  if (draftStatus === 'canceled') return []
  const draftItem: CalendarItem = {
    id: EDITOR_DRAFT_CONFLICT_ID,
    title: '',
    interactionType: 'meeting',
    category: 'other',
    status: draftStatus,
    start: draft.start,
    end: draft.end,
    allDay: false,
    location: null,
    platform: null,
    locationKind: null,
    participants: draft.participants,
    ownerUserId: draft.ownerUserId,
    entityId: null,
    dealId: null,
    color: null,
    isRecurringOccurrence: false,
    updatedAt: null,
    raw: {
      id: EDITOR_DRAFT_CONFLICT_ID,
      interactionType: 'meeting',
      status: draftStatus,
      linkedEntities: (draft.resources ?? []).map((resource) => ({ id: resource.id, type: 'resource', label: resource.label })),
    },
  }
  // Exclude the edited record by its underlying interaction id (`raw.id`), which
  // also drops every expanded occurrence of an edited recurring series (those
  // share the series `raw.id` but get distinct display ids) so it never conflicts
  // with itself.
  const conflicts: EditorConflict[] = []
  for (const item of others) {
    if (item.id === EDITOR_DRAFT_CONFLICT_ID || item.raw.id === excludeId || !isConflictCandidate(item)) continue
    const shared = conflictingSubjects(draftItem, item, options)
    if (!shared) continue
    if (draft.ownerLabel) {
      const owner = shared.find((subject) => subject.key === `user:${draft.ownerUserId}`)
      if (owner && !owner.label) owner.label = draft.ownerLabel
    }
    conflicts.push({ item, shared })
  }
  return conflicts.sort((first, second) => first.item.start.getTime() - second.item.start.getTime())
}

export function findEditorConflictItems(
  draft: EditorConflictDraft,
  others: CalendarItem[],
  excludeId: string | null,
  options: FindConflictsOptions = {},
): CalendarItem[] {
  return findEditorConflicts(draft, others, excludeId, options).map((conflict) => conflict.item)
}
