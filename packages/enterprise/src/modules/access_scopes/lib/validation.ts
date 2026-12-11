import type {
  AccessScopeBinding,
  AccessScopeDeclarationEntry,
  AccessScopeParentBinding,
} from './declarations'
import { compareCodeUnits } from './resolution'
import {
  ACCESS_SCOPE_CUSTOM_DIMENSION_PREFIX as CUSTOM_DIMENSION_PREFIX,
  ACCESS_SCOPE_DIMENSION_CODE_PATTERN as DIMENSION_CODE_PATTERN,
} from '../data/validators'

export type AccessScopeDeclarationIssueCode =
  | 'invalid_entry'
  | 'duplicate_dimension'
  | 'invalid_dimension_code'
  | 'unknown_dimension'
  | 'invalid_restriction_target'
  | 'duplicate_binding'
  | 'missing_derived_from'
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
}

export type AccessScopeMetadataContext = {
  hasEntity: (entityId: string) => boolean
  columnsOf: (entityId: string) => ReadonlySet<string> | null
  hasExtension: (baseEntityId: string, extensionEntityId: string) => boolean
}

const CUSTOM_FIELD_PREFIX = 'cf:'
const NULL_POLICIES: ReadonlySet<string> = new Set(['deny', 'allow'])
const COMMAND_ACTIONS: ReadonlySet<string> = new Set(['create', 'update', 'delete'])

type IssueSink = (moduleId: string, code: AccessScopeDeclarationIssueCode, message: string) => void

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
    return
  }
  if (binding.kind === 'field') {
    for (const [field, derived] of Object.entries(binding.derived ?? {})) {
      const sources = derived?.derivedFrom
      if (!Array.isArray(sources) || sources.length === 0 || !sources.every(isNonEmptyString)) {
        report(moduleId, 'missing_derived_from', `Computed field "${field}" of "${binding.entityId}" has no derivedFrom sources`)
      }
    }
    return
  }
  if (binding.kind === 'parent') {
    if (!isNonEmptyString(binding.parent?.entityId) || !isNonEmptyString(binding.parent?.column)) {
      report(moduleId, 'invalid_entry', `Parent binding on "${binding.entityId}" needs parent.entityId and parent.column`)
    }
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

  for (const entry of entries) {
    const { moduleId, declarations } = entry
    for (const binding of declarations.bindings ?? []) {
      validateBindingShape(moduleId, binding, dimensions, report)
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
}

function validateAgainstMetadata(
  entries: readonly AccessScopeDeclarationEntry[],
  context: AccessScopeMetadataContext,
  report: IssueSink,
): void {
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
      const where = `${binding.kind} binding on "${binding.entityId}"`
      if (!requireEntity(moduleId, binding.entityId, where)) continue
      if (binding.kind === 'restriction') {
        if (isNonEmptyString(binding.column)) requireColumns(moduleId, binding.entityId, [binding.column], where)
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
        requireColumns(moduleId, binding.entityId, columns, where)
      } else if (binding.kind === 'parent') {
        requireColumns(moduleId, binding.entityId, [binding.parent.column], where)
        requireEntity(moduleId, binding.parent.entityId, `${where} parent`)
      } else {
        const declared = new Set(binding.fields)
        const sources = Object.values(binding.derived ?? {})
          .flatMap((derived) => derived?.derivedFrom ?? [])
          .filter((source) => !declared.has(source))
        requireColumns(moduleId, binding.entityId, [...binding.fields, ...sources], where)
      }
    }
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
  const report: IssueSink = (moduleId, code, message) => issues.push({ moduleId, code, message })
  const wellFormed = entries.filter((entry) => {
    if (isNonEmptyString(entry?.moduleId) && entry.declarations && typeof entry.declarations === 'object') return true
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
