import type { Locale } from './config'
import type { Dict } from './context'

// Process-level cache of flattened, module-merged translation dictionaries
// keyed by locale. Locale dictionaries are immutable at runtime, so the
// flatten+merge work in loadDictionary() only needs to run once per locale.
//
// Stored on globalThis for the same reason the module registry is: tsx/esbuild
// can load this file as multiple module instances when mixing dynamic and
// static imports, and the cache plus its invalidation must stay coherent across
// those instances. See ../modules/registry.ts for the original workaround.
const GLOBAL_KEY = '__openMercatoI18nDictionaryCache__'

const PENDING_KEY = '__openMercatoI18nPendingDictionaries__'

type DictionaryGlobals = typeof globalThis & {
  [GLOBAL_KEY]?: Map<Locale, Dict>
  [PENDING_KEY]?: Map<Locale, Promise<Dict>>
}

function getCache(): Map<Locale, Dict> {
  const scope = globalThis as DictionaryGlobals
  return scope[GLOBAL_KEY] ??= new Map()
}

export function getPendingDictionaryLoads(): Map<Locale, Promise<Dict>> {
  const scope = globalThis as DictionaryGlobals
  return scope[PENDING_KEY] ??= new Map()
}

export function getCachedDictionary(locale: Locale): Dict | undefined {
  return getCache().get(locale)
}

export function setCachedDictionary(locale: Locale, dict: Dict): void {
  getCache().set(locale, dict)
}

// Invalidate every cached locale dictionary. Called whenever the inputs to a
// dictionary build change: module registration (module translations) and the
// app dictionary loader registration (base translations).
export function invalidateDictionaryCache(): void {
  getCache().clear()
  getPendingDictionaryLoads().clear()
}

// Locale bundles register during the app loader. In-flight builds read the
// updated registry synchronously after that loader resolves.
export function invalidateDictionaryCacheLocales(locales: readonly Locale[]): void {
  const cache = getCache()
  for (const locale of locales) cache.delete(locale)
}
