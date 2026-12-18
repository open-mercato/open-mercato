import type { EntityMetadata } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import { listEntityMetadata } from '@open-mercato/shared/lib/db/entityMetadata'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { getEntityIds, resolveEntityIdFromMetadata } from '@open-mercato/shared/lib/encryption/entityIds'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import {
  getPrivacyDeclarations,
  PLATFORM_PRIVACY_IDENTIFIER_KINDS,
  type ModulePrivacyDeclaration,
  type PrivacyCapability,
  type PrivacyDataClass,
  type PrivacyEraseMode,
  type PrivacyErasePhase,
  type PrivacyErasureHandler,
  type PrivacyHandler,
  type PrivacyIdentifierKindDeclaration,
  type PrivacyIdentifierNormalizeMode,
  type PrivacyPostEraseHandler,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import type { Module } from '@open-mercato/shared/modules/registry'
import { DataExitError } from './tableJsonExporter'

export type RegisteredPrivacyClass = PrivacyDataClass & {
  moduleId: string
}

export type AvailableIdentifierKind = {
  kind: string
  labelKey: string
  label: string
  normalize: PrivacyIdentifierNormalizeMode
  subjectKind?: string
  modules: string[]
}

export type NotCoveredModuleEntry = {
  moduleId: string
  reason: string
  /** Uncovered active ORM table names associated with this coverage gap, when known. */
  tables?: string[]
}

export type SubjectPrivacyCoverageStatus = 'complete' | 'incomplete'

export type ActiveOrmTableDescriptor = {
  tableName: string
  moduleId?: string | null
  entityId?: string | null
}

export type BuildSubjectPrivacyRegistryOptions = {
  /** Active MikroORM / EntityManager metadata source (for example `em` or `orm`). */
  orm?: unknown
  /** Optional DI container used to resolve `em` when `orm` is omitted. */
  container?: AwilixContainer
  /** Explicit active ORM tables (for focused tests or pre-collected inventories). */
  activeTables?: ReadonlyArray<ActiveOrmTableDescriptor>
  /**
   * When true, fail closed if active ORM metadata cannot be inspected
   * (adds `{ moduleId: 'data_exit', reason: 'orm_metadata_unavailable' }`
   * and sets `coverageStatus: 'incomplete'`).
   */
  requireOrmMetadata?: boolean
}

export type SubjectPrivacyRegistry = {
  declarations: ModulePrivacyDeclaration[]
  classes: RegisteredPrivacyClass[]
  subjectKinds?: ReadonlySet<string>
  identifierKinds: AvailableIdentifierKind[]
  normalizeModes: Map<string, PrivacyIdentifierNormalizeMode>
  notCovered: NotCoveredModuleEntry[]
  coverageStatus: SubjectPrivacyCoverageStatus
  ormMetadataChecked: boolean
}

const IGNORED_ORM_TABLES = new Set(['mikro_orm_migrations'])
const MODULE_PATH_SEGMENT = /(?:^|[\\/])modules[\\/]([a-z][a-z0-9_]*)(?:[\\/]|$)/

function safeResolveEntityId(meta: EntityMetadata): string | null {
  try {
    const registered = getEntityIds(false)
    if (!registered || Object.keys(registered).length === 0) return null
    return resolveEntityIdFromMetadata(meta)
  } catch {
    return null
  }
}

function resolveModuleIdFromMetadata(meta: EntityMetadata): { entityId: string | null; moduleId: string } {
  const entityId = safeResolveEntityId(meta)
  if (entityId) {
    const colon = entityId.indexOf(':')
    if (colon > 0) return { entityId, moduleId: entityId.slice(0, colon) }
  }
  const metaLike = meta as unknown as { moduleId?: unknown; path?: unknown }
  if (typeof metaLike.moduleId === 'string' && metaLike.moduleId.trim().length > 0) {
    return { entityId, moduleId: metaLike.moduleId.trim() }
  }
  if (typeof metaLike.path === 'string') {
    const match = MODULE_PATH_SEGMENT.exec(metaLike.path)
    if (match?.[1]) return { entityId, moduleId: match[1] }
  }
  return { entityId, moduleId: '_unmapped' }
}

function extractActiveOrmTables(metadata: readonly EntityMetadata[]): ActiveOrmTableDescriptor[] {
  const byTable = new Map<string, ActiveOrmTableDescriptor>()
  for (const meta of metadata) {
    const metaLike = meta as unknown as {
      tableName?: unknown
      abstract?: boolean
      embeddable?: boolean
      virtual?: boolean
    }
    if (metaLike.abstract || metaLike.embeddable || metaLike.virtual) continue
    if (typeof metaLike.tableName !== 'string' || metaLike.tableName.trim().length === 0) continue
    const tableName = metaLike.tableName.trim()
    if (IGNORED_ORM_TABLES.has(tableName) || byTable.has(tableName)) continue
    const { entityId, moduleId } = resolveModuleIdFromMetadata(meta)
    byTable.set(tableName, { tableName, moduleId, entityId })
  }
  return Array.from(byTable.values()).sort((a, b) => a.tableName.localeCompare(b.tableName))
}

export function isPrivacyCoverageComplete(
  registry: Pick<SubjectPrivacyRegistry, 'notCovered' | 'coverageStatus'>,
): boolean {
  return registry.notCovered.length === 0 && registry.coverageStatus !== 'incomplete'
}

export type SubjectKindSource = {
  subjectKinds?: ReadonlySet<string>
  classes?: ReadonlyArray<Pick<RegisteredPrivacyClass, 'subjectKinds'>>
}

const DEFAULT_IDENTIFIER_LABELS: Record<string, string> = {
  email: 'Email address',
  phone: 'Phone number',
  national_id: 'National ID',
  tax_id: 'Tax ID',
  user_id: 'Staff user ID',
  person_id: 'CRM person ID',
  portal_user_id: 'Portal user ID',
  team_member_id: 'Team member ID',
}

export function buildSubjectPrivacyRegistry(
  modules?: ReadonlyArray<Pick<Module, 'id' | 'privacy'>>,
  translate?: (key: string, fallback?: string) => string,
  options?: BuildSubjectPrivacyRegistryOptions,
): SubjectPrivacyRegistry & { subjectKinds: ReadonlySet<string> } {
  const activeModules = modules ?? getModules()
  const declarations = getPrivacyDeclarations(activeModules)
  const declaredModuleIds = new Set(declarations.map((d) => d.moduleId))
  const coveredTables = new Set<string>()
  for (const decl of declarations) {
    for (const dataClass of decl.dataClasses) {
      for (const table of dataClass.tables) coveredTables.add(table)
    }
    for (const table of Object.keys(decl.exemptTables ?? {})) {
      coveredTables.add(table)
    }
  }

  const classes: RegisteredPrivacyClass[] = declarations
    .flatMap((decl) =>
      decl.dataClasses.map((dataClass) => ({
        ...dataClass,
        moduleId: decl.moduleId,
      })),
    )
    .sort((a, b) => a.id.localeCompare(b.id))

  const kindMetadata = new Map<string, PrivacyIdentifierKindDeclaration>()
  for (const platformKind of PLATFORM_PRIVACY_IDENTIFIER_KINDS) {
    kindMetadata.set(platformKind.kind, platformKind)
  }
  for (const decl of declarations) {
    for (const customKind of decl.identifierKinds ?? []) {
      kindMetadata.set(customKind.kind, customKind)
    }
  }

  const modulesByKind = new Map<string, Set<string>>()
  for (const dataClass of classes) {
    for (const kind of dataClass.identifierKinds ?? []) {
      const set = modulesByKind.get(kind) ?? new Set<string>()
      set.add(dataClass.moduleId)
      modulesByKind.set(kind, set)
    }
  }

  const platformOrder = new Map<string, number>(
    PLATFORM_PRIVACY_IDENTIFIER_KINDS.map((entry, idx) => [entry.kind, idx]),
  )

  const identifierKinds: AvailableIdentifierKind[] = Array.from(modulesByKind.entries())
    .map(([kind, modSet]) => {
      const meta = kindMetadata.get(kind)
      const labelKey = meta?.labelKey ?? `data_exit.subject.identifierKinds.${kind}`
      const fallback = DEFAULT_IDENTIFIER_LABELS[kind] ?? kind
      const label = translate ? translate(labelKey, fallback) : fallback
      return {
        kind,
        labelKey,
        label,
        normalize: meta?.normalize ?? 'trim',
        ...(meta?.subjectKind ? { subjectKind: meta.subjectKind } : {}),
        modules: Array.from(modSet).sort((a, b) => a.localeCompare(b)),
      }
    })
    .sort((a, b) => {
      const orderA = platformOrder.get(a.kind) ?? 1000
      const orderB = platformOrder.get(b.kind) ?? 1000
      if (orderA !== orderB) return orderA - orderB
      return a.kind.localeCompare(b.kind)
    })

  const normalizeModes = new Map<string, PrivacyIdentifierNormalizeMode>(
    identifierKinds.map((entry) => [entry.kind, entry.normalize]),
  )

  let ormMetadataChecked = false
  let activeTables: ActiveOrmTableDescriptor[] = []
  if (options?.activeTables) {
    ormMetadataChecked = true
    activeTables = [...options.activeTables]
  } else {
    const ormSource =
      options?.orm ?? (options?.container ? tryResolve<unknown>(options.container, 'em') : undefined)
    if (ormSource) {
      const metadata = listEntityMetadata(ormSource)
      if (metadata.length > 0) {
        ormMetadataChecked = true
        activeTables = extractActiveOrmTables(metadata)
      }
    }
  }

  const uncoveredTablesByModule = new Map<string, Set<string>>()
  for (const entry of activeTables) {
    const tableName = entry.tableName?.trim()
    if (!tableName || IGNORED_ORM_TABLES.has(tableName) || coveredTables.has(tableName)) continue
    const moduleId = entry.moduleId?.trim() || '_unmapped'
    const bucket = uncoveredTablesByModule.get(moduleId) ?? new Set<string>()
    bucket.add(tableName)
    uncoveredTablesByModule.set(moduleId, bucket)
  }

  const undeclaredModuleIds = new Set(
    activeModules.filter((mod) => !declaredModuleIds.has(mod.id)).map((mod) => mod.id),
  )

  const notCovered: NotCoveredModuleEntry[] = []
  for (const moduleId of undeclaredModuleIds) {
    const tables = Array.from(uncoveredTablesByModule.get(moduleId) ?? []).sort((a, b) =>
      a.localeCompare(b),
    )
    uncoveredTablesByModule.delete(moduleId)
    notCovered.push({
      moduleId,
      reason: 'no_privacy_declaration',
      ...(tables.length > 0 ? { tables } : {}),
    })
  }

  for (const [moduleId, tableSet] of uncoveredTablesByModule.entries()) {
    const tables = Array.from(tableSet).sort((a, b) => a.localeCompare(b))
    if (tables.length === 0) continue
    notCovered.push({
      moduleId,
      reason: 'uncovered_table',
      tables,
    })
  }

  if (options?.requireOrmMetadata && !ormMetadataChecked) {
    notCovered.push({
      moduleId: 'data_exit',
      reason: 'orm_metadata_unavailable',
    })
  }

  notCovered.sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.reason.localeCompare(b.reason))

  const coverageStatus: SubjectPrivacyCoverageStatus =
    notCovered.length === 0 && (!options?.requireOrmMetadata || ormMetadataChecked)
      ? 'complete'
      : 'incomplete'

  const subjectKinds = new Set<string>()
  for (const dataClass of classes) {
    for (const kind of dataClass.subjectKinds ?? []) {
      const trimmed = typeof kind === 'string' ? kind.trim() : ''
      if (trimmed.length > 0) subjectKinds.add(trimmed)
    }
  }

  return {
    declarations,
    classes,
    subjectKinds,
    identifierKinds,
    normalizeModes,
    notCovered,
    coverageStatus,
    ormMetadataChecked,
  }
}

export function getCanonicalSubjectKinds(registry: SubjectKindSource): ReadonlySet<string> {
  if (registry.subjectKinds) return registry.subjectKinds
  const derived = new Set<string>()
  for (const dataClass of registry.classes ?? []) {
    for (const kind of dataClass.subjectKinds ?? []) {
      const trimmed = typeof kind === 'string' ? kind.trim() : ''
      if (trimmed.length > 0) derived.add(trimmed)
    }
  }
  return derived
}

export function assertKnownSubjectKinds(
  registry: SubjectKindSource,
  subjects: ReadonlyArray<Pick<PrivacySubject, 'kind'>> | undefined,
): void {
  if (!subjects || subjects.length === 0) return
  const knownSubjectKinds = getCanonicalSubjectKinds(registry)
  for (const subject of subjects) {
    if (!knownSubjectKinds.has(subject.kind)) {
      throw new DataExitError('unknown_subject_kind', `Unknown subject kind "${subject.kind}"`)
    }
  }
}

export function getEffectiveErasePhase(
  dataClass: Pick<RegisteredPrivacyClass, 'erasePhase' | 'capabilities'>,
): PrivacyErasePhase {
  if (dataClass.erasePhase) return dataClass.erasePhase
  if (dataClass.capabilities?.includes('post_erase') && !dataClass.capabilities.includes('erase')) {
    return 'post_erase'
  }
  return 'dependant'
}

export function getEffectiveEraseOrder(dataClass: Pick<RegisteredPrivacyClass, 'eraseOrder'>): number {
  return typeof dataClass.eraseOrder === 'number' && Number.isFinite(dataClass.eraseOrder)
    ? dataClass.eraseOrder
    : 100
}

export function getSupportedEraseModes(
  dataClass: Pick<RegisteredPrivacyClass, 'supportedEraseModes' | 'eraseMode' | 'erasePhase' | 'capabilities'>,
): PrivacyEraseMode[] {
  if (dataClass.supportedEraseModes && dataClass.supportedEraseModes.length > 0) {
    return Array.from(new Set(dataClass.supportedEraseModes))
  }
  if (getEffectiveErasePhase(dataClass) === 'post_erase') {
    return ['anonymize', 'hard_delete']
  }
  return dataClass.eraseMode === 'delete' ? ['hard_delete', 'anonymize'] : ['anonymize']
}

export function classDeclaresCapability(
  dataClass: Pick<RegisteredPrivacyClass, 'capabilities'>,
  capability: PrivacyCapability,
): boolean {
  if (!dataClass.capabilities || dataClass.capabilities.length === 0) return true
  return dataClass.capabilities.includes(capability)
}

export function compareErasureClasses(a: RegisteredPrivacyClass, b: RegisteredPrivacyClass): number {
  const orderDiff = getEffectiveEraseOrder(a) - getEffectiveEraseOrder(b)
  if (orderDiff !== 0) return orderDiff
  return a.id.localeCompare(b.id)
}

export type OrderedErasureClasses = {
  dependants: RegisteredPrivacyClass[]
  roots: RegisteredPrivacyClass[]
  postErase: RegisteredPrivacyClass[]
}

export function getOrderedErasureClasses(registry: SubjectPrivacyRegistry): OrderedErasureClasses {
  const dependants: RegisteredPrivacyClass[] = []
  const roots: RegisteredPrivacyClass[] = []
  const postErase: RegisteredPrivacyClass[] = []
  for (const dataClass of registry.classes) {
    const phase = getEffectiveErasePhase(dataClass)
    if (phase === 'post_erase') postErase.push(dataClass)
    else if (phase === 'root') roots.push(dataClass)
    else dependants.push(dataClass)
  }
  dependants.sort(compareErasureClasses)
  roots.sort(compareErasureClasses)
  postErase.sort(compareErasureClasses)
  return { dependants, roots, postErase }
}

export type PrivacyOperationHandler = Partial<PrivacyHandler>

export function resolveAnyPrivacyHandler(
  container: AwilixContainer,
  dataClass: Pick<RegisteredPrivacyClass, 'handler'>,
): PrivacyOperationHandler | null {
  return tryResolve<PrivacyOperationHandler>(container, dataClass.handler) ?? null
}

export function resolvePrivacyHandler(
  container: AwilixContainer,
  dataClass: Pick<RegisteredPrivacyClass, 'handler' | 'capabilities'>,
): PrivacyHandler | null {
  if (!classDeclaresCapability(dataClass, 'export')) return null
  const candidate = tryResolve<PrivacyHandler>(container, dataClass.handler)
  if (!candidate || typeof candidate.exportSubject !== 'function') return null
  return candidate
}

export function resolveErasureHandler(
  container: AwilixContainer,
  dataClass: Pick<RegisteredPrivacyClass, 'handler' | 'capabilities'>,
): PrivacyErasureHandler | null {
  if (!classDeclaresCapability(dataClass, 'erase')) return null
  const candidate = resolveAnyPrivacyHandler(container, dataClass)
  if (!candidate || typeof candidate.eraseSubject !== 'function') return null
  return candidate as PrivacyErasureHandler
}

export function resolvePostEraseHandler(
  container: AwilixContainer,
  dataClass: Pick<RegisteredPrivacyClass, 'handler' | 'capabilities'>,
): PrivacyPostEraseHandler | null {
  if (!classDeclaresCapability(dataClass, 'post_erase')) return null
  const candidate = resolveAnyPrivacyHandler(container, dataClass)
  if (!candidate || typeof candidate.postErase !== 'function') return null
  return candidate as PrivacyPostEraseHandler
}
