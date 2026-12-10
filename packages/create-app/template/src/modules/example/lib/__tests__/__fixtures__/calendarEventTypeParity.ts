import type {
  CalendarEventPanelCapabilities as OwnerPanelCapabilities,
  CalendarEventTypeBehavior as OwnerBehavior,
  CalendarEventTypeDefinition as OwnerDefinition,
  CalendarEventTypeFields as OwnerFields,
  CalendarEventTypePanelProps as OwnerPanelProps,
  CalendarEventTypePatch as OwnerPatch,
  CalendarEventTypeProvenance as OwnerProvenance,
  CalendarEventTypeRegistry as OwnerRegistry,
  CalendarEventTypeWidget as OwnerWidget,
  EffectiveCalendarEventType as OwnerEffectiveType,
} from '@open-mercato/core/modules/customers/calendar-event-types'
import type {
  CalendarEventBaseKind,
  CalendarEventPanelCapabilities,
  CalendarEventTypeBehavior,
  CalendarEventTypeDefinition,
  CalendarEventTypeFields,
  CalendarEventTypePanelProps,
  CalendarEventTypePatch,
  CalendarEventTypeProvenance,
  CalendarEventTypeRegistry,
  CalendarEventTypeWidget,
  EffectiveCalendarEventType,
} from '../../calendarEventTypeContract'

type MutuallyAssignable<Local, Owner> = [Local] extends [Owner] ? ([Owner] extends [Local] ? true : false) : false
type SameShape<Local, Owner> = MutuallyAssignable<Local, Owner> extends true
  ? MutuallyAssignable<keyof Required<Local>, keyof Required<Owner>>
  : false
type Method = (...args: never[]) => unknown
type SameMethod<Local extends Method, Owner extends Method> = MutuallyAssignable<Parameters<Local>, Parameters<Owner>> extends true
  ? MutuallyAssignable<ReturnType<Local>, ReturnType<Owner>>
  : false

export const calendarEventTypeParity: {
  fields: SameShape<CalendarEventTypeFields, OwnerFields>
  behavior: SameShape<CalendarEventTypeBehavior, OwnerBehavior>
  definition: SameShape<CalendarEventTypeDefinition, OwnerDefinition>
  patch: SameShape<CalendarEventTypePatch, OwnerPatch>
  provenance: SameShape<CalendarEventTypeProvenance, OwnerProvenance>
  effectiveType: SameShape<EffectiveCalendarEventType, OwnerEffectiveType>
  panelCapabilities: SameShape<CalendarEventPanelCapabilities, OwnerPanelCapabilities>
  panelProps: SameShape<CalendarEventTypePanelProps, OwnerPanelProps>
  widget: SameShape<CalendarEventTypeWidget, OwnerWidget>
  registryUpsert: SameMethod<CalendarEventTypeRegistry['upsert'], OwnerRegistry['upsert']>
  registryReplace: SameMethod<CalendarEventTypeRegistry['replace'], OwnerRegistry['replace']>
  registryPatch: SameMethod<CalendarEventTypeRegistry['patch'], OwnerRegistry['patch']>
} = {
  fields: true,
  behavior: true,
  definition: true,
  patch: true,
  provenance: true,
  effectiveType: true,
  panelCapabilities: true,
  panelProps: true,
  widget: true,
  registryUpsert: true,
  registryReplace: true,
  registryPatch: true,
}

export const baseKinds: Record<CalendarEventBaseKind, true> = {
  meeting: true,
  call: true,
  email: true,
  note: true,
  event: true,
  task: true,
}

export const fieldKeys: Record<keyof CalendarEventTypeFields, true> = {
  endTime: true,
  allDay: true,
  recurrence: true,
  location: true,
  people: true,
  priority: true,
  resources: true,
}

export const locationOptions: Record<CalendarEventTypeFields['location'], true> = {
  none: true,
  location: true,
  phoneLink: true,
}

export const peopleOptions: Record<CalendarEventTypeFields['people'], true> = {
  none: true,
  attendees: true,
  participants: true,
  recipients: true,
  assignee: true,
}

export const behaviorKeys: Record<keyof CalendarEventTypeBehavior, true> = {
  schemaVersion: true,
  baseKind: true,
  selectable: true,
  order: true,
  fields: true,
  customFieldsetIds: true,
}

export const definitionKeys: Record<keyof Required<CalendarEventTypeDefinition>, true> = {
  key: true,
  label: true,
  labelKey: true,
  icon: true,
  color: true,
  behavior: true,
  adminConfigurable: true,
  panelKey: true,
}

export const patchKeys: Record<keyof Required<CalendarEventTypePatch>, true> = {
  targetEventTypeKey: true,
  replaceLabel: true,
  replaceLabelKey: true,
  replaceIcon: true,
  replaceColor: true,
  replaceBaseKind: true,
  replaceSelectable: true,
  replaceOrder: true,
  replaceFields: true,
  replaceAdminConfigurable: true,
  replacePanelKey: true,
  replaceCustomFieldsetIds: true,
  deleteCustomFieldsetIds: true,
  appendCustomFieldsetIds: true,
}

export const provenanceKeys: Record<keyof CalendarEventTypeProvenance, true> = {
  moduleId: true,
  sourcePath: true,
  moduleOrder: true,
  phase: true,
}

export const provenancePhases: Record<CalendarEventTypeProvenance['phase'], true> = {
  core: true,
  widget: true,
  module: true,
  programmatic: true,
  fallback: true,
}
