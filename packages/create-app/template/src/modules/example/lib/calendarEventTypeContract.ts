/**
 * The slice of the customers-owned calendar event type contract this module contributes to and reads.
 * Declared structurally so the module compiles in an app that ships without customers.
 */
import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'

export type CalendarEventBaseKind = 'meeting' | 'call' | 'email' | 'note' | 'event' | 'task'

export type CalendarEventTypeFields = {
  endTime: boolean
  allDay: boolean
  recurrence: boolean
  location: 'none' | 'location' | 'phoneLink'
  people: 'none' | 'attendees' | 'participants' | 'recipients' | 'assignee'
  priority: boolean
  resources: boolean
}

export type CalendarEventTypeBehavior = {
  schemaVersion: 1
  baseKind: CalendarEventBaseKind
  selectable: boolean
  order: number
  fields: CalendarEventTypeFields
  customFieldsetIds: string[]
}

export type CalendarEventTypeDefinition = {
  key: string
  label: string
  labelKey?: string
  icon?: string | null
  color?: string | null
  behavior: CalendarEventTypeBehavior
  adminConfigurable?: boolean
  panelKey?: string
}

export type CalendarEventTypePatch = {
  targetEventTypeKey: string
  replaceLabel?: string
  replaceLabelKey?: string | null
  replaceIcon?: string | null
  replaceColor?: string | null
  replaceBaseKind?: CalendarEventBaseKind
  replaceSelectable?: boolean
  replaceOrder?: number
  replaceFields?: Partial<CalendarEventTypeFields>
  replaceAdminConfigurable?: boolean
  replacePanelKey?: string | null
  replaceCustomFieldsetIds?: string[]
  deleteCustomFieldsetIds?: string[]
  appendCustomFieldsetIds?: string[]
}

export type CalendarEventTypeWidget = InjectionWidgetModule & {
  eventTypes: readonly CalendarEventTypeDefinition[]
  eventTypeOverrides?: Readonly<Record<string, CalendarEventTypeDefinition | null>>
  eventTypePatches?: readonly CalendarEventTypePatch[]
}

export type CalendarEventTypeProvenance = {
  moduleId: string
  sourcePath: string
  moduleOrder: number
  phase: 'core' | 'widget' | 'module' | 'programmatic' | 'fallback'
}

export type EffectiveCalendarEventType = Readonly<CalendarEventTypeDefinition & {
  provenance: Readonly<Record<string, CalendarEventTypeProvenance>>
  historical: boolean
  fallbackReason?: 'tombstoned' | 'module-unavailable' | 'unknown'
}>

export type CalendarEventPanelCapabilities = Readonly<{
  resourcesEnabled: boolean
  staffEnabled: boolean
}>

export type CalendarEventTypePanelProps = {
  definition: EffectiveCalendarEventType
  panelKey?: string
  mode: 'create' | 'edit'
  values: Readonly<Record<string, unknown>>
  errors: Readonly<Record<string, string | undefined>>
  disabled: boolean
  capabilities: CalendarEventPanelCapabilities
  setValue: (fieldId: string, value: unknown) => void
}

export type CalendarEventTypeRegistry = {
  upsert(sourceId: string, definition: CalendarEventTypeDefinition): void
  replace(sourceId: string, key: string, definition: CalendarEventTypeDefinition | null): void
  patch(sourceId: string, patch: CalendarEventTypePatch): void
}
