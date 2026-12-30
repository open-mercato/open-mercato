import type {
  AccessScopeBinding,
  AccessScopeDeclarationEntry,
  AccessScopeFieldBinding,
  AccessScopeParentBinding,
  AccessScopeRelationshipBinding,
  AccessScopeRestrictionBinding,
} from './declarations'
import { compareCodeUnits } from './resolution'
import {
  ACCESS_SCOPE_CUSTOM_DIMENSION_PREFIX as CUSTOM_DIMENSION_PREFIX,
  ACCESS_SCOPE_DIMENSION_CODE_PATTERN as DIMENSION_CODE_PATTERN,
  ACCESS_SCOPE_FIELD_NAME_PATTERN as FIELD_NAME_PATTERN,
} from '../data/validators'

export type AccessScopeDeclarationIssueCode =
  | 'invalid_entry'
  | 'duplicate_dimension'
  | 'invalid_dimension_code'
  | 'unknown_dimension'
  | 'invalid_restriction_target'
  | 'invalid_derivation'
  | 'invalid_relationship'
  | 'duplicate_binding'
  | 'missing_derived_from'
  | 'invalid_field_binding'
  | 'derived_cycle'
  | 'parent_cycle'
  | 'invalid_route'
  | 'invalid_command'
  | 'unknown_entity'
  | 'missing_column'
  | 'undeclared_via'

export type AccessScopeDeclarationIssue = {
  moduleId: string
  code: AccessScopeDeclarationIssueCode
  message: string
  entityId?: string
}

export type AccessScopeMetadataContext = {
  hasEntity: (entityId: string) => boolean
  columnsOf: (entityId: string) => ReadonlySet<string> | null
  hasExtension: (baseEntityId: string, extensionEntityId: string) => boolean
}

const CUSTOM_FIELD_PREFIX = 'cf:'
const NULL_POLICIES: ReadonlySet<string> = new Set(['deny', 'allow'])
const COMMAND_ACTIONS: ReadonlySet<string> = new Set(['create', 'update', 'delete'])
const TEAM_SOURCE_KINDS: ReadonlySet<string> = new Set(['owner_team', 'record_team', 'assignments'])
const FIELD_SENSITIVITIES: ReadonlySet<string> = new Set(['internal', 'confidential', 'restricted'])
export const ACCESS_SCOPE_ORGANIZATION_COLUMN = 'organization_id'

type IssueSink = (moduleId: string, code: AccessScopeDeclarationIssueCode, message: string, entityId?: string) => void

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function collectDimensions(entries: readonly AccessScopeDeclarationEntry[], report: IssueSink): Set<string> {
  const owners = new Map<string, string>()
  for (const entry of entries) {
    for (const dimension of entry.declarations.dimensions ?? []) {
      if (!isNonEmptyString(dimension.code) || !DIMENSION_CODE_PATTERN.test(dimension.code)) {
        report(entry.moduleId, 'invalid_dimension_code', `Dimension code "${String(dimension.code)}" is not a lowercase dotted identifier`)
        continue
      }
      if (dimension.code.startsWith(CUSTOM_DIMENSION_PREFIX)) {
        report(entry.moduleId, 'invalid_dimension_code', `Dimension code "${dimension.code}" uses the reserved "${CUSTOM_DIMENSION_PREFIX}" prefix of admin-defined dimensions`)
        continue
      }
      const owner = owners.get(dimension.code)
      if (owner) {
        report(entry.moduleId, 'duplicate_dimension', `Dimension "${dimension.code}" is already declared by module "${owner}"`)
        continue
      }
      owners.set(dimension.code, entry.moduleId)
    }
  }
  return new Set(owners.keys())
}

function validateBindingShape(
  moduleId: string,
  binding: AccessScopeBinding,
  dimensions: ReadonlySet<string>,
  report: IssueSink,
): void {
  if (!isNonEmptyString(binding.entityId)) {
    report(moduleId, 'invalid_entry', `A ${binding.kind} binding has no entityId`)
    return
  }
  if (binding.kind === 'restriction') {
    if (!dimensions.has(binding.dimension)) {
      report(moduleId, 'unknown_dimension', `Restriction binding on "${binding.entityId}" names undeclared dimension "${binding.dimension}"`)
    }
    const hasColumn = isNonEmptyString(binding.column)
    const hasVia = !!binding.via
    if (hasColumn === hasVia) {
      report(moduleId, 'invalid_restriction_target', `Restriction binding on "${binding.entityId}" for "${binding.dimension}" must declare exactly one of column or via`)
    }
    if (!NULL_POLICIES.has(binding.nullPolicy)) {
      report(moduleId, 'invalid_restriction_target', `Restriction binding on "${binding.entityId}" for "${binding.dimension}" has nullPolicy "${String(binding.nullPolicy)}" (expected "deny" or "allow")`)
    }
    if (binding.via && (!isNonEmptyString(binding.via.extensionEntityId) || !isNonEmptyString(binding.via.field) || !isNonEmptyString(binding.via.joinOn))) {
      report(moduleId, 'invalid_restriction_target', `Restriction binding on "${binding.entityId}" has an incomplete via (extensionEntityId, field and joinOn are required)`)
    }
    validateDerivations(moduleId, binding, report)
    return
  }
  if (binding.kind === 'relationship') {
    validateRelationshipShape(moduleId, binding, report)
    return
  }
  if (binding.kind === 'field') {
    validateFieldBindingShape(moduleId, binding, report)
    return
  }
  if (binding.kind === 'parent') {
    if (!isNonEmptyString(binding.parent?.entityId) || !isNonEmptyString(binding.parent?.column)) {
      report(moduleId, 'invalid_entry', `Parent binding on "${binding.entityId}" needs parent.entityId and parent.column`)
    }
  }
}

function isFieldName(value: unknown): value is string {
  return isNonEmptyString(value) && FIELD_NAME_PATTERN.test(value)
}

function validateFieldBindingShape(moduleId: string, binding: AccessScopeFieldBinding, report: IssueSink): void {
  const where = `Field binding on "${binding.entityId}"`
  const fields = binding.fields
  if (!Array.isArray(fields) || fields.length === 0 || !fields.every(isFieldName)) {
    report(moduleId, 'invalid_field_binding', `${where} needs fields to be a non-empty list of column names or cf:<key> custom fields`)
  }
  const declared = new Set(Array.isArray(fields) ? fields : [])
  const derived = binding.derived ?? {}
  if (typeof derived !== 'object' || derived === null) {
    report(moduleId, 'invalid_field_binding', `${where} needs derived to be an object of computed fields`)
    return
  }
  for (const [field, definition] of Object.entries(derived)) {
    if (!isFieldName(field)) {
      report(moduleId, 'invalid_field_binding', `${where} has computed field "${field}" that is not a valid field name`)
    } else if (declared.has(field)) {
      report(moduleId, 'invalid_field_binding', `${where} declares "${field}" both as a field and as a computed field`)
    }
    const sources = definition?.derivedFrom
    if (!Array.isArray(sources) || sources.length === 0 || !sources.every(isNonEmptyString)) {
      report(moduleId, 'missing_derived_from', `Computed field "${field}" of "${binding.entityId}" has no derivedFrom sources`)
    } else if (!sources.every(isFieldName)) {
      report(moduleId, 'invalid_field_binding', `Computed field "${field}" of "${binding.entityId}" names a derivedFrom source that is not a valid field name`)
    } else if (sources.includes(field)) {
      report(moduleId, 'derived_cycle', `Computed field "${field}" of "${binding.entityId}" derives from itself`)
    }
  }
  if (binding.readFeature !== undefined && !isNonEmptyString(binding.readFeature)) {
    report(moduleId, 'invalid_field_binding', `${where} needs readFeature to be a non-empty feature id`)
  }
  const sensitivity = binding.sensitivity
  if (sensitivity === undefined) return
  if (typeof sensitivity !== 'object' || sensitivity === null) {
    report(moduleId, 'invalid_field_binding', `${where} needs sensitivity to map fields to internal, confidential or restricted`)
    return
  }
  for (const [field, level] of Object.entries(sensitivity)) {
    if (!declared.has(field) && !Object.prototype.hasOwnProperty.call(derived, field)) {
      report(moduleId, 'invalid_field_binding', `${where} classifies "${field}", which it does not declare`)
    }
    if (!FIELD_SENSITIVITIES.has(level)) {
      report(moduleId, 'invalid_field_binding', `${where} gives "${field}" sensitivity "${String(level)}" (expected internal, confidential or restricted)`)
    }
  }
}

function detectDerivedCycles(
  derivedByEntity: ReadonlyMap<string, { moduleId: string; derived: Map<string, readonly string[]> }>,
  report: IssueSink,
): void {
  for (const [entityId, { moduleId, derived }] of derivedByEntity) {
    const state = new Map<string, 'visiting' | 'done'>()
    const reported = new Set<string>()
    const visit = (field: string, path: string[]): void => {
      if (state.get(field) === 'done') return
      if (state.get(field) === 'visiting') {
        const cycle = path.slice(path.indexOf(field))
        const key = [...cycle].sort(compareCodeUnits).join('|')
        if (!reported.has(key) && cycle.length > 1) {
          reported.add(key)
          report(moduleId, 'derived_cycle', `Computed fields of "${entityId}" form a cycle: ${[...cycle, field].join(' -> ')}`)
        }
        return
      }
      state.set(field, 'visiting')
      for (const source of derived.get(field) ?? []) visit(source, [...path, field])
      state.set(field, 'done')
    }
    for (const field of [...derived.keys()].sort(compareCodeUnits)) visit(field, [])
  }
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isNonEmptyString)
}

function validateDerivations(moduleId: string, binding: AccessScopeRestrictionBinding, report: IssueSink): void {
  if (binding.derive === undefined) return
  const where = `Restriction binding on "${binding.entityId}" for "${binding.dimension}"`
  if (!isNonEmptyString(binding.column)) {
    report(moduleId, 'invalid_derivation', `${where} declares derive but no base column (derive applies to column bindings only)`)
    return
  }
  if (!Array.isArray(binding.derive) || binding.derive.length === 0) {
    report(moduleId, 'invalid_derivation', `${where} needs derive to be a non-empty list`)
    return
  }
  for (const derivation of binding.derive) {
    if (!isNonEmptyString(derivation?.input) || !isNonEmptyString(derivation?.lookup?.entityId) || !isNonEmptyString(derivation?.lookup?.column)) {
      report(moduleId, 'invalid_derivation', `${where} has a derive entry without input, lookup.entityId and lookup.column`)
    } else if (derivation.input === binding.column) {
      report(moduleId, 'invalid_derivation', `${where} derives "${binding.column}" from itself`)
    }
  }
}

function validateRelationshipShape(moduleId: string, binding: AccessScopeRelationshipBinding, report: IssueSink): void {
  const where = `Relationship binding on "${binding.entityId}"`
  const owner = binding.owner ?? []
  const assignee = binding.assignee ?? []
  if (!isStringList(owner) || !isStringList(assignee)) {
    report(moduleId, 'invalid_relationship', `${where} needs owner and assignee to be lists of column names`)
    return
  }
  const team = binding.team
  if (team !== undefined) {
    if (!team || !TEAM_SOURCE_KINDS.has(team.kind)) {
      report(moduleId, 'invalid_relationship', `${where} has an unknown team source (expected owner_team, record_team or assignments)`)
    } else if (team.kind === 'owner_team' && owner.length === 0) {
      report(moduleId, 'invalid_relationship', `${where} uses team source owner_team without owner columns`)
    } else if (team.kind === 'record_team' && !isNonEmptyString(team.column)) {
      report(moduleId, 'invalid_relationship', `${where} uses team source record_team without a column`)
    }
  }
  if (owner.length === 0 && assignee.length === 0 && team?.kind !== 'assignments') {
    report(moduleId, 'invalid_relationship', `${where} needs owner or assignee columns, or the assignments team source`)
  }
  if (binding.hierarchy !== undefined && typeof binding.hierarchy !== 'boolean') {
    report(moduleId, 'invalid_relationship', `${where} needs hierarchy to be a boolean`)
  }
  if (binding.sharing !== undefined && typeof binding.sharing !== 'boolean') {
    report(moduleId, 'invalid_relationship', `${where} needs sharing to be a boolean`)
  }
  const broadGrant = binding.broadGrant
  if (broadGrant !== undefined && (!broadGrant || typeof broadGrant !== 'object'
    || (broadGrant.read !== undefined && !isNonEmptyString(broadGrant.read))
    || (broadGrant.write !== undefined && !isNonEmptyString(broadGrant.write)))) {
    report(moduleId, 'invalid_relationship', `${where} needs broadGrant.read and broadGrant.write to be feature ids`)
  }
  const recordFeatures = binding.recordFeatures
  if (recordFeatures !== undefined && (!recordFeatures || typeof recordFeatures !== 'object'
    || !isNonEmptyString(recordFeatures.read) || !isNonEmptyString(recordFeatures.write))) {
    report(moduleId, 'invalid_relationship', `${where} needs recordFeatures.read and recordFeatures.write to be feature ids`)
  }
  if (recordFeatures === undefined && (binding.sharing === true || team?.kind === 'assignments')) {
    report(moduleId, 'invalid_relationship', `${where} enables sharing or record assignments and needs recordFeatures, so their record checks keep the company scope`)
  }
  if (binding.mode !== 'required') {
    report(moduleId, 'invalid_relationship', `${where} has mode "${String(binding.mode)}" (only "required" is supported)`)
  }
}

function detectParentCycles(
  parents: ReadonlyMap<string, { moduleId: string; binding: AccessScopeParentBinding }>,
  report: IssueSink,
): void {
  const reported = new Set<string>()
  for (const start of parents.keys()) {
    const path: string[] = []
    const onPath = new Set<string>()
    let current: string | undefined = start
    while (current && parents.has(current)) {
      if (onPath.has(current)) {
        const cycle = path.slice(path.indexOf(current))
        const key = [...cycle].sort(compareCodeUnits).join('|')
        if (!reported.has(key)) {
          reported.add(key)
          report(parents.get(current)!.moduleId, 'parent_cycle', `Parent bindings form a cycle: ${[...cycle, current].join(' -> ')}`)
        }
        break
      }
      onPath.add(current)
      path.push(current)
      current = parents.get(current)!.binding.parent.entityId
    }
  }
}

function validateStructure(entries: readonly AccessScopeDeclarationEntry[], report: IssueSink): void {
  const dimensions = collectDimensions(entries, report)
  const relationshipOwners = new Map<string, string>()
  const restrictionOwners = new Map<string, string>()
  const parents = new Map<string, { moduleId: string; binding: AccessScopeParentBinding }>()
  const routeKeys = new Set<string>()
  const commandOwners = new Map<string, string>()
  const fieldOwners = new Map<string, string>()
  const fieldReadByEntity = new Map<string, Array<{ moduleId: string; readFeature?: string }>>()
  const relationshipReadByEntity = new Map<string, string>()
  const derivedByEntity = new Map<string, { moduleId: string; derived: Map<string, readonly string[]> }>()

  for (const entry of entries) {
    const { moduleId, declarations } = entry
    for (const binding of declarations.bindings ?? []) {
      validateBindingShape(moduleId, binding, dimensions, report)
      if (binding.kind === 'field' && isNonEmptyString(binding.entityId)) {
        const list = fieldReadByEntity.get(binding.entityId) ?? []
        list.push({ moduleId, readFeature: isNonEmptyString(binding.readFeature) ? binding.readFeature : undefined })
        fieldReadByEntity.set(binding.entityId, list)
        const derived = binding.derived && typeof binding.derived === 'object' ? binding.derived : {}
        const names = [...(Array.isArray(binding.fields) ? binding.fields : []), ...Object.keys(derived)]
        for (const field of names.filter(isNonEmptyString)) {
          const key = `${binding.entityId}\u0000${field}`
          const owner = fieldOwners.get(key)
          if (owner) report(moduleId, 'duplicate_binding', `Field "${field}" of "${binding.entityId}" is already declared by module "${owner}"`)
          else fieldOwners.set(key, moduleId)
        }
        const target = derivedByEntity.get(binding.entityId) ?? { moduleId, derived: new Map<string, readonly string[]>() }
        for (const [field, definition] of Object.entries(derived)) {
          if (Array.isArray(definition?.derivedFrom)) target.derived.set(field, definition.derivedFrom.filter(isNonEmptyString))
        }
        derivedByEntity.set(binding.entityId, target)
      }
      if (binding.kind === 'restriction' && isNonEmptyString(binding.dimension)) {
        const key = `${binding.entityId}\u0000${binding.dimension}`
        const owner = restrictionOwners.get(key)
        if (owner) report(moduleId, 'duplicate_binding', `Restriction binding of "${binding.entityId}" by "${binding.dimension}" is already declared by module "${owner}"`)
        else restrictionOwners.set(key, moduleId)
      }
      if (binding.kind === 'relationship') {
        const owner = relationshipOwners.get(binding.entityId)
        if (owner) report(moduleId, 'duplicate_binding', `Relationship binding for "${binding.entityId}" is already declared by module "${owner}"`)
        else relationshipOwners.set(binding.entityId, moduleId)
        if (isNonEmptyString(binding.recordFeatures?.read)) {
          relationshipReadByEntity.set(binding.entityId, binding.recordFeatures.read)
        }
      }
      if (binding.kind === 'parent' && isNonEmptyString(binding.parent?.entityId)) {
        const existing = parents.get(binding.entityId)
        if (existing) report(moduleId, 'duplicate_binding', `Parent binding for "${binding.entityId}" is already declared by module "${existing.moduleId}"`)
        else parents.set(binding.entityId, { moduleId, binding })
      }
    }
    for (const route of declarations.routes ?? []) {
      if (!isNonEmptyString(route.entityId) || !isNonEmptyString(route.path) || !route.path.startsWith('/api/')
        || !isNonEmptyString(route.idParam) || !route.path.includes(`[${route.idParam}]`)) {
        report(moduleId, 'invalid_route', `Route "${String(route.path)}" must start with /api/ and contain its idParam segment "[${String(route.idParam)}]"`)
        continue
      }
      if (routeKeys.has(route.path)) {
        report(moduleId, 'invalid_route', `Route "${route.path}" is declared more than once`)
        continue
      }
      routeKeys.add(route.path)
    }
    for (const command of declarations.commands ?? []) {
      if (!isNonEmptyString(command.entityId) || !Array.isArray(command.commandIds) || command.commandIds.length === 0
        || !command.commandIds.every(isNonEmptyString)) {
        report(moduleId, 'invalid_command', `Command declaration for "${String(command.entityId)}" needs an entityId and at least one command id`)
        continue
      }
      if (command.action !== undefined && !COMMAND_ACTIONS.has(command.action)) {
        report(moduleId, 'invalid_command', `Command declaration for "${command.entityId}" has an unknown action "${String(command.action)}"`)
      }
      if (command.writeFeatures !== undefined
        && (!Array.isArray(command.writeFeatures) || !command.writeFeatures.every(isNonEmptyString))) {
        report(moduleId, 'invalid_command', `Command declaration for "${command.entityId}" needs writeFeatures to be a list of feature ids`)
      }
      for (const commandId of command.commandIds) {
        const owner = commandOwners.get(commandId)
        if (owner && owner !== command.entityId) {
          report(moduleId, 'invalid_command', `Command "${commandId}" is bound to both "${owner}" and "${command.entityId}"`)
          continue
        }
        commandOwners.set(commandId, command.entityId)
      }
    }
  }
  detectParentCycles(parents, report)
  detectDerivedCycles(derivedByEntity, report)
  for (const [entityId, entriesForEntity] of fieldReadByEntity) {
    const relationshipRead = relationshipReadByEntity.get(entityId)
    const declaredReads = Array.from(new Set(
      entriesForEntity.map((entry) => entry.readFeature).filter((feature): feature is string => !!feature),
    ))
    const allReads = Array.from(new Set([
      ...(relationshipRead ? [relationshipRead] : []),
      ...declaredReads,
    ]))
    if (allReads.length === 0) {
      report(
        entriesForEntity[0].moduleId,
        'invalid_field_binding',
        `Field binding on "${entityId}" needs readFeature (or a relationship binding with recordFeatures.read) so field reveal can verify record read access`,
        entityId,
      )
    } else if (allReads.length > 1) {
      report(
        entriesForEntity[0].moduleId,
        'invalid_field_binding',
        `Field binding on "${entityId}" declares conflicting readFeature values (${allReads.sort(compareCodeUnits).join(', ')})`,
        entityId,
      )
    }
  }
}

function computedFieldsOf(bindings: readonly AccessScopeBinding[], entityId: string): Set<string> {
  const computed = new Set<string>()
  for (const binding of bindings) {
    if (binding.kind !== 'field' || binding.entityId !== entityId) continue
    for (const field of Object.keys(binding.derived ?? {})) computed.add(field)
  }
  return computed
}

function validateAgainstMetadata(
  entries: readonly AccessScopeDeclarationEntry[],
  context: AccessScopeMetadataContext,
  reportIssue: IssueSink,
): void {
  let boundEntityId: string | undefined
  const report: IssueSink = (moduleId, code, message) => reportIssue(moduleId, code, message, boundEntityId)
  const requireEntity = (moduleId: string, entityId: string, where: string): boolean => {
    if (context.hasEntity(entityId)) return true
    report(moduleId, 'unknown_entity', `${where} names unknown entity "${entityId}"`)
    return false
  }
  const requireColumns = (moduleId: string, entityId: string, columns: readonly string[], where: string): void => {
    const known = context.columnsOf(entityId)
    if (!known) return
    for (const column of columns) {
      if (column.startsWith(CUSTOM_FIELD_PREFIX)) continue
      if (!known.has(column)) report(moduleId, 'missing_column', `${where} names column "${column}" missing on "${entityId}"`)
    }
  }

  for (const { moduleId, declarations } of entries) {
    for (const dimension of declarations.dimensions ?? []) {
      if (dimension.valueSource?.kind !== 'entity') continue
      const source = dimension.valueSource
      if (!requireEntity(moduleId, source.entityId, `Dimension "${dimension.code}"`)) continue
      requireColumns(moduleId, source.entityId, [source.labelField, ...(source.valueField ? [source.valueField] : [])], `Dimension "${dimension.code}"`)
    }
    for (const binding of declarations.bindings ?? []) {
      if (!isNonEmptyString(binding.entityId)) continue
      boundEntityId = binding.entityId
      const where = `${binding.kind} binding on "${binding.entityId}"`
      if (!requireEntity(moduleId, binding.entityId, where)) continue
      if (binding.kind === 'restriction') {
        if (isNonEmptyString(binding.column)) requireColumns(moduleId, binding.entityId, [binding.column], where)
        for (const derivation of binding.derive ?? []) {
          if (!isNonEmptyString(derivation?.input) || !isNonEmptyString(derivation?.lookup?.entityId)
            || !isNonEmptyString(derivation.lookup.column)) continue
          requireColumns(moduleId, binding.entityId, [derivation.input], `${where} derive`)
          if (requireEntity(moduleId, derivation.lookup.entityId, `${where} derive lookup`)) {
            requireColumns(moduleId, derivation.lookup.entityId, [derivation.lookup.column], `${where} derive lookup`)
          }
        }
        if (binding.via && isNonEmptyString(binding.via.extensionEntityId)) {
          if (!requireEntity(moduleId, binding.via.extensionEntityId, `${where} via`)) continue
          if (!context.hasExtension(binding.entityId, binding.via.extensionEntityId)) {
            report(moduleId, 'undeclared_via', `${where} uses via "${binding.via.extensionEntityId}" which no data/extensions.ts declares as an extension of "${binding.entityId}"`)
          }
          requireColumns(moduleId, binding.via.extensionEntityId, [binding.via.field, binding.via.joinOn], `${where} via`)
        }
      } else if (binding.kind === 'relationship') {
        const columns = [...(binding.owner ?? []), ...(binding.assignee ?? [])]
        if (binding.team?.kind === 'record_team') columns.push(binding.team.column)
        if (binding.broadGrant?.read || binding.broadGrant?.write) columns.push(ACCESS_SCOPE_ORGANIZATION_COLUMN)
        requireColumns(moduleId, binding.entityId, columns, where)
      } else if (binding.kind === 'parent') {
        requireColumns(moduleId, binding.entityId, [binding.parent.column], where)
        requireEntity(moduleId, binding.parent.entityId, `${where} parent`)
      } else {
        const computed = computedFieldsOf(declarations.bindings ?? [], binding.entityId)
        const declared = new Set(binding.fields)
        const sources = Object.values(binding.derived ?? {})
          .flatMap((derived) => derived?.derivedFrom ?? [])
          .filter((source) => !declared.has(source) && !computed.has(source))
        requireColumns(moduleId, binding.entityId, [...binding.fields, ...sources], where)
      }
    }
    boundEntityId = undefined
    for (const route of declarations.routes ?? []) {
      if (isNonEmptyString(route.entityId)) requireEntity(moduleId, route.entityId, `Route "${route.path}"`)
    }
    for (const command of declarations.commands ?? []) {
      if (isNonEmptyString(command.entityId)) requireEntity(moduleId, command.entityId, 'Command declaration')
    }
  }
}

export function validateAccessScopeDeclarations(
  entries: readonly AccessScopeDeclarationEntry[],
  context?: AccessScopeMetadataContext,
): AccessScopeDeclarationIssue[] {
  const issues: AccessScopeDeclarationIssue[] = []
  const report: IssueSink = (moduleId, code, message, entityId) => issues.push({ moduleId, code, message, ...(entityId ? { entityId } : {}) })
  const wellFormed = entries.filter((entry) => {
    if (isNonEmptyString(entry?.moduleId) && entry.declarations && typeof entry.declarations === 'object') {
      const requiredModules = entry.declarations.requiredModules
      if (requiredModules === undefined || isStringList(requiredModules)) return true
      report(entry.moduleId, 'invalid_entry', 'requiredModules must be a list of module ids')
      return false
    }
    report(isNonEmptyString(entry?.moduleId) ? entry.moduleId : 'unknown', 'invalid_entry', 'Declaration entry needs a moduleId and a declarations object')
    return false
  })
  validateStructure(wellFormed, report)
  if (context) validateAgainstMetadata(wellFormed, context, report)
  return issues
}

export function formatAccessScopeDeclarationIssues(issues: readonly AccessScopeDeclarationIssue[]): string {
  return issues.map((issue) => `  - [${issue.moduleId}] ${issue.code}: ${issue.message}`).join('\n')
}
