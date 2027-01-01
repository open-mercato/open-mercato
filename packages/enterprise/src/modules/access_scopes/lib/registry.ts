import { didBootstrapRegistrationsFail } from '@open-mercato/shared/lib/bootstrap/bootstrapRegistrations'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { getEntityFields } from '@open-mercato/shared/lib/encryption/entityFields'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import type {
  AccessScopeCommandDeclaration,
  AccessScopeDeclarationEntry,
  AccessScopeDimension,
  AccessScopeFieldBinding,
  AccessScopeParentBinding,
  AccessScopeRelationshipBinding,
  AccessScopeRestrictionBinding,
  AccessScopeRouteDeclaration,
} from './declarations'
import { compareCodeUnits } from './resolution'
import {
  formatAccessScopeDeclarationIssues,
  validateAccessScopeDeclarations,
  type AccessScopeMetadataContext,
} from './validation'

type Owned<T> = T & { moduleId: string }

export type AccessScopeEntityBindings = {
  entityId: string
  restrictions: readonly Owned<AccessScopeRestrictionBinding>[]
  relationship: Owned<AccessScopeRelationshipBinding> | null
  parent: Owned<AccessScopeParentBinding> | null
  fields: readonly Owned<AccessScopeFieldBinding>[]
}

export type AccessScopeRegistry = {
  invalid: boolean
  failedEntityIds: ReadonlySet<string>
  dimensions: ReadonlyMap<string, Owned<AccessScopeDimension>>
  entities: ReadonlyMap<string, AccessScopeEntityBindings>
  routes: readonly Owned<AccessScopeRouteDeclaration>[]
  commands: ReadonlyMap<string, Owned<AccessScopeCommandDeclaration>>
}

type RegistryState = {
  registry: AccessScopeRegistry
  entries: readonly AccessScopeDeclarationEntry[]
  metadataChecked: boolean
}

const logger = createLogger('access_scopes.registry')

const GLOBAL_KEY = '__openMercatoAccessScopesDeclarationRegistry__'

function createRegistry(invalid: boolean): AccessScopeRegistry {
  return Object.freeze({
    invalid,
    failedEntityIds: new Set<string>(),
    dimensions: new Map(),
    entities: new Map(),
    routes: Object.freeze([]),
    commands: new Map(),
  })
}

const emptyRegistry = createRegistry(false)
const invalidRegistry = createRegistry(true)

function readState(): RegistryState | undefined {
  return (globalThis as Record<string, unknown>)[GLOBAL_KEY] as RegistryState | undefined
}

function writeState(state: RegistryState): void {
  ;(globalThis as Record<string, unknown>)[GLOBAL_KEY] = state
}

function buildRegistry(entries: readonly AccessScopeDeclarationEntry[]): AccessScopeRegistry {
  const dimensions = new Map<string, Owned<AccessScopeDimension>>()
  const entities = new Map<string, {
    entityId: string
    restrictions: Owned<AccessScopeRestrictionBinding>[]
    relationship: Owned<AccessScopeRelationshipBinding> | null
    parent: Owned<AccessScopeParentBinding> | null
    fields: Owned<AccessScopeFieldBinding>[]
  }>()
  const routes: Owned<AccessScopeRouteDeclaration>[] = []
  const commands = new Map<string, Owned<AccessScopeCommandDeclaration>>()
  const entityBindings = (entityId: string) => {
    let bindings = entities.get(entityId)
    if (!bindings) {
      bindings = { entityId, restrictions: [], relationship: null, parent: null, fields: [] }
      entities.set(entityId, bindings)
    }
    return bindings
  }

  for (const { moduleId, declarations } of entries) {
    for (const dimension of declarations.dimensions ?? []) {
      dimensions.set(dimension.code, Object.freeze({ ...dimension, moduleId }))
    }
    for (const binding of declarations.bindings ?? []) {
      const target = entityBindings(binding.entityId)
      if (binding.kind === 'restriction') target.restrictions.push(Object.freeze({ ...binding, moduleId }))
      else if (binding.kind === 'relationship') target.relationship = Object.freeze({ ...binding, moduleId })
      else if (binding.kind === 'parent') target.parent = Object.freeze({ ...binding, moduleId })
      else target.fields.push(Object.freeze({ ...binding, moduleId }))
    }
    for (const route of declarations.routes ?? []) routes.push(Object.freeze({ ...route, moduleId }))
    for (const command of declarations.commands ?? []) {
      const owned = Object.freeze({ ...command, moduleId })
      for (const commandId of command.commandIds) commands.set(commandId, owned)
    }
  }

  const frozenEntities = new Map<string, AccessScopeEntityBindings>()
  for (const [entityId, bindings] of entities) {
    frozenEntities.set(entityId, Object.freeze({
      ...bindings,
      restrictions: Object.freeze(bindings.restrictions),
      fields: Object.freeze(bindings.fields),
    }))
  }
  return Object.freeze({
    invalid: false,
    failedEntityIds: new Set<string>(),
    dimensions,
    entities: frozenEntities,
    routes: Object.freeze(routes),
    commands,
  })
}

function hasRequiredModules(entry: AccessScopeDeclarationEntry, enabledModuleIds: ReadonlySet<string> | null): boolean {
  const requiredModules = entry?.declarations?.requiredModules
  if (!enabledModuleIds || !Array.isArray(requiredModules)) return true
  return requiredModules.every((moduleId) => enabledModuleIds.has(moduleId))
}

export function registerAccessScopeDeclarationEntries(allEntries: readonly AccessScopeDeclarationEntry[]): void {
  writeState({ registry: invalidRegistry, entries: [], metadataChecked: true })
  const modules = tryGetModules()
  const enabledModuleIds = modules ? new Set(modules.map((moduleEntry) => moduleEntry.id)) : null
  const entries = allEntries.filter((entry) => hasRequiredModules(entry, enabledModuleIds))
  const issues = validateAccessScopeDeclarations(entries)
  if (issues.length > 0) {
    const formatted = formatAccessScopeDeclarationIssues(issues)
    logger.error('Invalid access scope declarations reached runtime; the registry is invalid', { issues: formatted })
    throw new Error(`[internal] Invalid access scope declarations:\n${formatted}`)
  }
  writeState({ registry: buildRegistry(entries), entries: [...entries], metadataChecked: false })
}

export function registeredEntityColumns(fieldNames: readonly string[]): Set<string> {
  const columns = new Set(fieldNames)
  for (const name of fieldNames) {
    if (!name.endsWith('_id')) columns.add(`${name}_id`)
  }
  return columns
}

export function buildRuntimeAccessScopeMetadataContext(): AccessScopeMetadataContext | null {
  const entityIdMap = getEntityIds(false)
  const entityIds = new Set<string>()
  for (const moduleEntities of Object.values(entityIdMap)) {
    for (const entityId of Object.values(moduleEntities ?? {})) entityIds.add(entityId)
  }
  if (entityIds.size === 0) return null
  const extensionPairs = new Set<string>()
  for (const moduleEntry of tryGetModules() ?? []) {
    for (const extension of moduleEntry.entityExtensions ?? []) {
      extensionPairs.add(`${extension.base}=>${extension.extension}`)
    }
  }
  return {
    hasEntity: (entityId) => entityIds.has(entityId),
    columnsOf: (entityId) => {
      const slug = entityId.slice(entityId.indexOf(':') + 1)
      const fields = getEntityFields(slug)
      return fields ? registeredEntityColumns(Object.values(fields)) : null
    },
    hasExtension: (baseEntityId, extensionEntityId) => extensionPairs.has(`${baseEntityId}=>${extensionEntityId}`),
  }
}

export function assertAccessScopeDeclarationsAgainstMetadata(context: AccessScopeMetadataContext): void {
  const state = readState()
  if (!state || state.metadataChecked) return
  writeState({ ...state, metadataChecked: true })
  const issues = validateAccessScopeDeclarations(state.entries, context)
  if (issues.length === 0) return
  const failedEntityIds = new Set(issues.map((issue) => issue.entityId).filter((entityId): entityId is string => !!entityId))
  if (failedEntityIds.size > 0) {
    let added = true
    while (added) {
      added = false
      for (const [entityId, bindings] of state.registry.entities) {
        if (failedEntityIds.has(entityId)) continue
        if (bindings.parent && failedEntityIds.has(bindings.parent.parent.entityId)) {
          failedEntityIds.add(entityId)
          added = true
        }
      }
    }
    writeState({ ...state, metadataChecked: true, registry: Object.freeze({ ...state.registry, failedEntityIds }) })
  }
  logger.error('Access scope declarations do not match entity metadata; affected bindings fail closed per entity', {
    issues: formatAccessScopeDeclarationIssues(issues),
    failedEntityIds: [...failedEntityIds],
  })
}

export function getAccessScopeRegistry(): AccessScopeRegistry {
  if (didBootstrapRegistrationsFail()) return invalidRegistry
  const state = readState()
  if (!state) return emptyRegistry
  if (!state.metadataChecked) {
    const context = buildRuntimeAccessScopeMetadataContext()
    if (context) assertAccessScopeDeclarationsAgainstMetadata(context)
  }
  return readState()?.registry ?? invalidRegistry
}

/**
 * Why principals must be denied on `entityId` regardless of grants: the registry could not be loaded
 * (bootstrap failure or invalid declarations) or the entity's bindings failed the first-use metadata
 * check. Null when the entity's declarations are usable.
 */
export function accessScopeRegistryDenialFor(entityId: string): string | null {
  const registry = getAccessScopeRegistry()
  if (registry.invalid) return 'access_scopes.invalid_registry'
  if (registry.failedEntityIds.has(entityId)) return 'access_scopes.invalid_binding'
  return null
}

export function getAccessScopeEntityBindings(entityId: string): AccessScopeEntityBindings | null {
  return getAccessScopeRegistry().entities.get(entityId) ?? null
}

export type AccessScopeDeclaredDimension = Owned<AccessScopeDimension>

export function getAccessScopeDimension(code: string): AccessScopeDeclaredDimension | null {
  return getAccessScopeRegistry().dimensions.get(code) ?? null
}

export function listAccessScopeDimensions(): AccessScopeDeclaredDimension[] {
  return [...getAccessScopeRegistry().dimensions.values()].sort((left, right) => compareCodeUnits(left.code, right.code))
}

export function resetAccessScopeRegistryForTests(): void {
  delete (globalThis as Record<string, unknown>)[GLOBAL_KEY]
}
