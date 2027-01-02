import { AsyncLocalStorage } from 'node:async_hooks'
import { defaultLocale, locales, type Locale } from './config'
import type { Dict } from './context'
import { resolveForcedLocale, resolveLocaleFromAcceptLanguage } from './locale'
import { createFallbackTranslator, createTranslator } from './translate'
import { tryGetModules } from '../modules/registry'
import { loadAppDictionary } from './app-dictionaries'
import { getCachedDictionary, getPendingDictionaryLoads, setCachedDictionary } from './dictionary-cache'
import { getSupportedLocales, resolveSupportedLocalesForRequest } from './locale-registry'

// Re-export for backwards compatibility
export { registerModules, getModules } from '../modules/registry'
export { registerAppDictionaryLoader } from './app-dictionaries'
export { invalidateDictionaryCache } from './dictionary-cache'
export {
  registerLocales,
  restrictLocales,
  getSupportedLocales,
  registerSupportedLocalesResolver,
  resolveSupportedLocalesForRequest,
} from './locale-registry'

function flattenDictionary(source: unknown, prefix = ''): Dict {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {}
  const result: Dict = {}
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (!key) continue
    const nextKey = prefix ? `${prefix}.${key}` : key
    if (typeof value === 'string') {
      result[nextKey] = value
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(result, flattenDictionary(value, nextKey))
    }
  }
  return result
}

// A standalone HTTP server has no Next.js headers. Keep its negotiated locale
// local to one request, including previews and route handlers loaded by other bundles.
const requestLocaleKey = Symbol.for('@open-mercato/shared/i18n/request-locale')
const scope = globalThis as typeof globalThis & { [requestLocaleKey]?: AsyncLocalStorage<Locale> }
const requestLocale = scope[requestLocaleKey] ??= new AsyncLocalStorage<Locale>()

export function withRequestLocale<T>(locale: Locale, run: () => T): T {
  return requestLocale.run(locale, run)
}

export type DetectLocaleOptions = {
  /**
   * Restrict detection to this set — typically the current tenant's selection,
   * resolved by the caller via `resolveSupportedLocalesForRequest()`. Omitted,
   * detection uses the process-wide supported set, which is the prior behaviour.
   */
  supportedLocales?: readonly Locale[]
}

export async function detectLocale(options?: DetectLocaleOptions): Promise<Locale> {
  // Ops-level override: pin the whole app to one locale (default: unset).
  const forced = resolveForcedLocale(process.env)
  if (forced) return forced
  const supported = options?.supportedLocales ?? getSupportedLocales()
  const requested = requestLocale.getStore()
  if (requested && supported.includes(requested)) return requested
  // Dynamic import to avoid requiring Next.js in non-Next.js contexts (CLI, tests)
  try {
    const { cookies, headers } = await import('next/headers')
    try {
      const c = (await cookies()).get('locale')?.value
      if (c && supported.includes(c as Locale)) return c as Locale
    } catch {
      // cookies() may not be available outside request context (e.g., in tests)
    }
    try {
      const accept = (await headers()).get('accept-language') || ''
      // Matched against the served set rather than the process-wide one, so a
      // header like `de, en` on a tenant that serves only `en` picks `en`
      // instead of matching `de` first and then discarding the whole header.
      const match = resolveLocaleFromAcceptLanguage(accept, supported)
      if (match) return match
    } catch {
      // headers() may not be available outside request context (e.g., in tests)
    }
  } catch {
    // next/headers not available (CLI context)
  }
  // The caller may have narrowed the set past the default locale, and returning
  // a locale outside the served set would render a page whose own language
  // switcher does not offer the language it is written in.
  // `resolveSupportedLocalesForRequest` keeps `defaultLocale` in the set for
  // exactly this reason; the `supported[0]` arm covers a caller that narrowed by
  // hand and did not.
  if (supported.includes(defaultLocale)) return defaultLocale
  return supported[0] ?? defaultLocale
}

export async function loadDictionary(locale: Locale): Promise<Dict> {
  // Locale dictionaries are immutable at runtime, so the flatten+merge below
  // only needs to run once per locale. The cache is invalidated whenever
  // modules or the app dictionary loader are (re)registered.
  const cached = getCachedDictionary(locale)
  if (cached) return cached
  const pending = getPendingDictionaryLoads()
  const current = pending.get(locale)
  if (current) return current

  const load = Promise.withResolvers<Dict>()
  pending.set(locale, load.promise)
  try {
    // A locale the platform does not ship has no dictionaries of its own yet, and
    // roughly a quarter of `t()` call sites pass no inline fallback — without a
    // base layer those render as raw keys. Layering the default locale underneath
    // makes an app- or operator-added locale degrade to English instead, which is
    // what every comparable platform does. Shipped locales skip this entirely and
    // keep their previous merge semantics byte for byte.
    const needsDefaultLocaleBase =
      locale !== defaultLocale && !(locales as readonly string[]).includes(locale)
    const merged: Dict = needsDefaultLocaleBase ? { ...(await loadDictionary(defaultLocale)) } : {}
    // Load from registry instead of @/ import (works in standalone packages).
    // Awaited BEFORE tryGetModules() below: the host app's dictionary loader
    // (see apps/mercato/src/lib/i18n/register-dictionary-loader.ts) lazily
    // imports this locale's per-module translation bundle and registers it via
    // `registerModules()` as a side effect of resolving — reading the module
    // registry first would race a locale's first-ever load and permanently
    // cache a dictionary missing every lazily-registered module's translations
    // for it (the registration event that would normally invalidate the cache
    // fires too early, before this call has anything cached to invalidate).
    const baseRaw = await loadAppDictionary(locale)
    mergeDictionary(locale, merged, baseRaw)
    if (pending.get(locale) === load.promise) setCachedDictionary(locale, merged)
    load.resolve(merged)
  } catch (error) {
    load.reject(error)
  } finally {
    if (pending.get(locale) === load.promise) pending.delete(locale)
  }
  return load.promise
}

function mergeDictionary(locale: Locale, merged: Dict, baseRaw: Record<string, unknown>): void {
  // Route handlers translate their responses, so they resolve a dictionary even
  // when they are exercised in isolation without a bootstrapped registry. Module
  // dictionaries are layered first so the host app dictionary — merged last,
  // below — is always the final word and can override any module-defined key.
  const modules = tryGetModules() ?? []
  for (const entry of modules) {
    const dict = entry.translations?.[locale]
    if (dict) Object.assign(merged, flattenDictionary(dict))
  }
  Object.assign(merged, flattenDictionary(baseRaw))
}

/**
 * Detect the locale and load its dictionary in one step.
 *
 * `options` is forwarded to `detectLocale`, so a caller that has already
 * resolved the request's served set (a layout mounting its own `I18nProvider`)
 * detects against that set instead of the process-wide one. Omitted — which is
 * every route handler — behaviour is unchanged and no tenant lookup is made.
 */
export async function resolveTranslations(options?: DetectLocaleOptions) {
  const locale = await detectLocale(options)
  const dict = await loadDictionary(locale)
  const t = createTranslator(dict)
  const translate = createFallbackTranslator(dict)
  return { locale, dict, t, translate }
}
// Hint Next.js to keep this server-only; ignore if unavailable when running scripts outside Next.
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  require('server-only')
} catch {
  // noop: allows running generator scripts without Next's server-only package
}
