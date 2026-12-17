import type { AwilixContainer } from 'awilix'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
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
}

export type SubjectPrivacyRegistry = {
  declarations: ModulePrivacyDeclaration[]
  classes: RegisteredPrivacyClass[]
  subjectKinds?: ReadonlySet<string>
  identifierKinds: AvailableIdentifierKind[]
  normalizeModes: Map<string, PrivacyIdentifierNormalizeMode>
  notCovered: NotCoveredModuleEntry[]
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
): SubjectPrivacyRegistry & { subjectKinds: ReadonlySet<string> } {
  const activeModules = modules ?? getModules()
  const declarations = getPrivacyDeclarations(activeModules)
  const declaredModuleIds = new Set(declarations.map((d) => d.moduleId))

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

  const notCovered: NotCoveredModuleEntry[] = activeModules
    .filter((mod) => !declaredModuleIds.has(mod.id))
    .map((mod) => ({
      moduleId: mod.id,
      reason: 'no_privacy_declaration',
    }))
    .sort((a, b) => a.moduleId.localeCompare(b.moduleId))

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
