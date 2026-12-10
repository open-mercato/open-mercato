import type { AwilixContainer } from 'awilix'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import {
  getPrivacyDeclarations,
  PLATFORM_PRIVACY_IDENTIFIER_KINDS,
  type ModulePrivacyDeclaration,
  type PrivacyDataClass,
  type PrivacyHandler,
  type PrivacyIdentifierKindDeclaration,
  type PrivacyIdentifierNormalizeMode,
} from '@open-mercato/shared/modules/privacy'
import type { Module } from '@open-mercato/shared/modules/registry'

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
  identifierKinds: AvailableIdentifierKind[]
  normalizeModes: Map<string, PrivacyIdentifierNormalizeMode>
  notCovered: NotCoveredModuleEntry[]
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
): SubjectPrivacyRegistry {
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

  return {
    declarations,
    classes,
    identifierKinds,
    normalizeModes,
    notCovered,
  }
}

export function resolvePrivacyHandler(
  container: AwilixContainer,
  dataClass: Pick<RegisteredPrivacyClass, 'handler'>,
): PrivacyHandler | null {
  const candidate = tryResolve<PrivacyHandler>(container, dataClass.handler)
  if (!candidate || typeof candidate.exportSubject !== 'function') return null
  return candidate
}
