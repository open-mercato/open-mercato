export type OrmEntityOwnershipSource = 'app' | 'package'

export interface OrmEntityOwnershipEntry {
  moduleId: string
  exportName: string
  entity: unknown
  source: OrmEntityOwnershipSource
}

// Use globalThis so standalone apps survive duplicated shared package module instances.
const GLOBAL_ENTITY_OWNERSHIP_KEY = '__openMercatoOrmEntityOwnership__'

export function registerOrmEntityOwnership(
  entries: readonly OrmEntityOwnershipEntry[] | null | undefined,
): void {
  const globals = globalThis as Record<string, unknown>
  if (!entries) {
    delete globals[GLOBAL_ENTITY_OWNERSHIP_KEY]
    return
  }
  globals[GLOBAL_ENTITY_OWNERSHIP_KEY] = entries.map((entry) => ({
    moduleId: entry.moduleId,
    exportName: entry.exportName,
    entity: entry.entity,
    source: entry.source,
  }))
}

export function getOrmEntityOwnership(): readonly OrmEntityOwnershipEntry[] | null {
  const stored = (globalThis as Record<string, unknown>)[GLOBAL_ENTITY_OWNERSHIP_KEY]
  return Array.isArray(stored) ? (stored as readonly OrmEntityOwnershipEntry[]) : null
}

export function clearOrmEntityOwnershipForTests(): void {
  delete (globalThis as Record<string, unknown>)[GLOBAL_ENTITY_OWNERSHIP_KEY]
}
