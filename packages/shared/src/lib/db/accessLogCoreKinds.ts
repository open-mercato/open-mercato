const DEFAULT_CORE_ACCESS_LOG_RESOURCE_KINDS_KEY = Symbol.for(
  '@open-mercato/shared.defaultCoreAccessLogResourceKinds',
)

function getStore(): Set<string> {
  const globalStore = globalThis as unknown as Record<symbol, Set<string> | undefined>
  globalStore[DEFAULT_CORE_ACCESS_LOG_RESOURCE_KINDS_KEY] ??= new Set<string>()
  return globalStore[DEFAULT_CORE_ACCESS_LOG_RESOURCE_KINDS_KEY]
}

/**
 * Registers module-contributed resource kinds that should receive core
 * access-log retention by default when the contributing module is loaded.
 */
export function registerDefaultCoreAccessLogResourceKinds(kinds: Iterable<string>): void {
  const store = getStore()
  for (const kind of kinds) {
    const trimmed = kind.trim()
    if (trimmed) store.add(trimmed)
  }
}

/**
 * Returns all module-contributed default core access-log resource kinds.
 */
export function getDefaultCoreAccessLogResourceKinds(): string[] {
  return Array.from(getStore())
}

/**
 * Test-only: clears registered module-contributed default core resource kinds.
 */
export function resetDefaultCoreAccessLogResourceKindsForTests(): void {
  getStore().clear()
}
