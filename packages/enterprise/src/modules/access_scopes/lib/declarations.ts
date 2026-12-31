export type AccessScopeDimensionValueSource =
  | { kind: 'entity'; entityId: string; labelField: string; valueField?: string }
  | { kind: 'static'; values: ReadonlyArray<{ value: string; labelKey: string }> }

export type AccessScopeDimension = {
  code: string
  labelKey: string
  valueSource: AccessScopeDimensionValueSource
  multiValue?: boolean
}

export type AccessScopeNullPolicy = 'deny' | 'allow'

export type AccessScopeRestrictionVia = {
  extensionEntityId: string
  field: string
  joinOn: string
}

export type AccessScopeRestrictionDerivation = {
  input: string
  lookup: { entityId: string; column: string }
}

export type AccessScopeRestrictionBinding = {
  kind: 'restriction'
  entityId: string
  dimension: string
  column?: string
  via?: AccessScopeRestrictionVia
  nullPolicy: AccessScopeNullPolicy
  derive?: readonly AccessScopeRestrictionDerivation[]
}

export type AccessScopeTeamSource =
  | { kind: 'owner_team' }
  | { kind: 'record_team'; column: string }
  | { kind: 'assignments' }

export type AccessScopeBindingMode = 'required'

export type AccessScopeRelationshipBinding = {
  kind: 'relationship'
  entityId: string
  owner?: readonly string[]
  assignee?: readonly string[]
  team?: AccessScopeTeamSource
  hierarchy?: boolean
  sharing?: boolean
  broadGrant?: { read?: string; write?: string }
  recordFeatures?: { read: string; write: string }
  mode: AccessScopeBindingMode
}

export type AccessScopeParentBinding = {
  kind: 'parent'
  entityId: string
  parent: { entityId: string; column: string }
  recordFeatures?: { read: string; write: string }
}

export type AccessScopeDerivedField = { derivedFrom: readonly string[] }

export type AccessScopeFieldSensitivityLevel = 'internal' | 'confidential' | 'restricted'

/**
 * Makes fields of one record type eligible for field policies. `fields` are base columns or `cf:<key>`
 * custom fields; `derived` declares computed fields with their sources (a derived field takes the
 * strictest policy of its sources); `sensitivity` classifies declared or derived fields for the admin UI.
 */
export type AccessScopeFieldBinding = {
  kind: 'field'
  entityId: string
  fields: readonly string[]
  derived?: Readonly<Record<string, AccessScopeDerivedField>>
  sensitivity?: Readonly<Record<string, AccessScopeFieldSensitivityLevel>>
  /**
   * Read feature required to reveal protected values on field-only entities that
   * do not declare a relationship binding with `recordFeatures.read`.
   */
  readFeature?: string
}

export type AccessScopeBinding =
  | AccessScopeRestrictionBinding
  | AccessScopeRelationshipBinding
  | AccessScopeParentBinding
  | AccessScopeFieldBinding

export type AccessScopeRouteDeclaration = {
  entityId: string
  path: string
  idParam: string
}

export type AccessScopeCommandAction = 'create' | 'update' | 'delete'

export type AccessScopeCommandDeclaration = {
  entityId: string
  commandIds: readonly string[]
  recordId?: (input: unknown) => string | null | undefined
  action?: AccessScopeCommandAction
  writeFeatures?: readonly string[]
}

export type AccessScopeDeclarations = {
  requiredModules?: readonly string[]
  dimensions?: readonly AccessScopeDimension[]
  bindings?: readonly AccessScopeBinding[]
  routes?: readonly AccessScopeRouteDeclaration[]
  commands?: readonly AccessScopeCommandDeclaration[]
}

export type AccessScopeDeclarationEntry = {
  moduleId: string
  declarations: AccessScopeDeclarations
}

export function defineDimension(dimension: AccessScopeDimension): AccessScopeDimension {
  return dimension
}

export function defineRestrictionBinding(
  binding: Omit<AccessScopeRestrictionBinding, 'kind' | 'nullPolicy'> & { nullPolicy?: AccessScopeNullPolicy },
): AccessScopeRestrictionBinding {
  return { ...binding, kind: 'restriction', nullPolicy: binding.nullPolicy ?? 'deny' }
}

export function defineRelationshipBinding(
  binding: Omit<AccessScopeRelationshipBinding, 'kind' | 'mode'> & { mode?: AccessScopeBindingMode },
): AccessScopeRelationshipBinding {
  return { ...binding, kind: 'relationship', mode: binding.mode ?? 'required' }
}

export function defineParentBinding(binding: Omit<AccessScopeParentBinding, 'kind'>): AccessScopeParentBinding {
  return { ...binding, kind: 'parent' }
}

export function defineFieldBinding(binding: Omit<AccessScopeFieldBinding, 'kind'>): AccessScopeFieldBinding {
  return { ...binding, kind: 'field' }
}

export function defineRoute(route: AccessScopeRouteDeclaration): AccessScopeRouteDeclaration {
  return route
}

export function defineCommandBinding(command: AccessScopeCommandDeclaration): AccessScopeCommandDeclaration {
  return command
}

export function defineAccessScopes(declarations: AccessScopeDeclarations): AccessScopeDeclarations {
  return declarations
}
