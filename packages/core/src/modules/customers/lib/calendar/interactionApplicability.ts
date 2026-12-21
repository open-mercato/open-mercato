import type { CalendarEventTypeBehavior } from '../../calendar-event-types'

export type InteractionCoreValues = Readonly<Record<string, unknown>>

const CORE_FIELD_RULES: readonly [keyof CalendarEventTypeBehavior['fields'], readonly string[]][] = [
  ['endTime', ['durationMinutes']],
  ['allDay', ['allDay']],
  ['recurrence', ['recurrenceRule', 'recurrenceEnd']],
  ['priority', ['priority']],
]

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined || value === '' || value === false) return false
  if (Array.isArray(value)) return value.length > 0
  return true
}

function hasResourceLinks(value: unknown): boolean {
  return Array.isArray(value) && value.some((link) =>
    link !== null && typeof link === 'object' && 'type' in link && link.type === 'resource')
}

function isMeetingUrlApplicable(behavior: CalendarEventTypeBehavior): boolean {
  return behavior.baseKind === 'meeting' || behavior.baseKind === 'event'
}

export function findInapplicableCoreFields(
  behavior: CalendarEventTypeBehavior,
  values: InteractionCoreValues,
): string[] {
  const fields: string[] = []
  for (const [rule, names] of CORE_FIELD_RULES) {
    if (behavior.fields[rule]) continue
    for (const name of names) if (hasValue(values[name])) fields.push(name)
  }
  if (behavior.fields.location === 'none' && hasValue(values.location)) fields.push('location')
  if (!isMeetingUrlApplicable(behavior) && hasValue(values.meetingUrl)) fields.push('meetingUrl')
  if (behavior.fields.people === 'none' && hasValue(values.participants)) fields.push('participants')
  if (!behavior.fields.resources && hasResourceLinks(values.linkedEntities)) fields.push('linkedEntities')
  return fields
}

export function clearInapplicableCoreFields(
  behavior: CalendarEventTypeBehavior,
  values: InteractionCoreValues,
): Record<string, unknown> {
  const cleared: Record<string, unknown> = {}
  for (const field of findInapplicableCoreFields(behavior, values)) {
    if (field === 'linkedEntities') {
      cleared.linkedEntities = (values.linkedEntities as readonly Record<string, unknown>[])
        .filter((link) => link.type !== 'resource')
    } else if (field === 'meetingUrl') {
      cleared.meetingUrl = null
      cleared.meetingProvider = null
      cleared.meetingDetails = null
    } else {
      cleared[field] = null
    }
  }
  return cleared
}

/**
 * Under the selectable-type opt-in an explicit `null` for a field the type hides
 * means "not shown", not "clear it". Dropping it lets a type change judge the
 * stored value, so the destructive clear is confirmed instead of silent.
 */
export function omitHiddenCoreClears(
  behavior: CalendarEventTypeBehavior,
  patch: InteractionCoreValues,
): Record<string, unknown> {
  const result = { ...patch }
  for (const [rule, names] of CORE_FIELD_RULES) {
    if (behavior.fields[rule]) continue
    for (const name of names) if (result[name] === null) delete result[name]
  }
  if (behavior.fields.location === 'none' && result.location === null) delete result.location
  if (!isMeetingUrlApplicable(behavior)) {
    if (result.meetingUrl === null) delete result.meetingUrl
    if (result.meetingProvider === null) delete result.meetingProvider
    if (result.meetingDetails === null) delete result.meetingDetails
  }
  if (behavior.fields.people === 'none' && result.participants === null) delete result.participants
  return result
}

/**
 * `ignoreHiddenClears` belongs to the selectable-type opt-in: only a caller that
 * declares `enforceSelectableType` has its explicit `null` clears of fields the
 * type hides dropped. Retaining stored resource links is unconditional — it
 * protects bookings a partial payload never meant to release.
 */
export function preserveHiddenCoreValuesOnSameTypeEdit(
  behavior: CalendarEventTypeBehavior,
  current: InteractionCoreValues,
  patch: InteractionCoreValues,
  options: { ignoreHiddenClears?: boolean } = { ignoreHiddenClears: true },
): Record<string, unknown> {
  const result = options.ignoreHiddenClears !== false ? omitHiddenCoreClears(behavior, patch) : { ...patch }
  if (!behavior.fields.resources && result.linkedEntities !== undefined) {
    const existingLinks = Array.isArray(current.linkedEntities) ? current.linkedEntities : []
    const retainedResources = existingLinks.filter((link) =>
      link !== null && typeof link === 'object' && 'type' in link && link.type === 'resource')
    const nextLinks = Array.isArray(result.linkedEntities) ? result.linkedEntities : []
    const sentResourceIds = new Set(nextLinks.flatMap((link) =>
      link !== null && typeof link === 'object' && 'type' in link && link.type === 'resource' && 'id' in link ? [link.id] : []))
    result.linkedEntities = [
      ...nextLinks,
      ...retainedResources.filter((link) => !('id' in link) || !sentResourceIds.has(link.id)),
    ]
  }
  return result
}
