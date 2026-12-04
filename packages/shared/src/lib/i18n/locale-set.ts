import { defaultLocale, locales, type Locale } from './config'

// The read side of the locale registry, kept in its own module with no imports
// beyond `./config` so it is safe — and cheap — to pull into a client bundle.
// `context.tsx` is a "use client" module and needs `getSupportedLocales()`; if it
// reached for `./locale-registry` instead it would drag the logger facade, the
// dictionary cache and the ISO 639 table into every route that mounts
// `I18nProvider`, because `./locale-registry` has module-level side effects that
// no bundler can tree-shake away.
//
// Registration pattern for publishable packages.
// Use globalThis to survive tsx/esbuild module duplication where the same file
// can be loaded as multiple module instances when mixing dynamic and static
// imports. The registry and the dictionary cache it invalidates must stay
// coherent across those instances. Mirrors `../modules/registry.ts` and
// `./dictionary-cache.ts`.
const GLOBAL_KEY = '__openMercatoI18nLocaleRegistry__'
const CACHE_KEY = '__openMercatoI18nSupportedLocales__'
const RESTRICTION_KEY = '__openMercatoI18nLocaleRestriction__'

type LocaleSetGlobalScope = typeof globalThis & {
  [GLOBAL_KEY]?: Set<string>
  [CACHE_KEY]?: readonly Locale[] | null
  [RESTRICTION_KEY]?: ReadonlySet<string> | null
}

function globalScope(): LocaleSetGlobalScope {
  return globalThis as LocaleSetGlobalScope
}

function getRegistered(): Set<string> {
  const scope = globalScope()
  if (!scope[GLOBAL_KEY]) {
    scope[GLOBAL_KEY] = new Set<string>()
  }
  return scope[GLOBAL_KEY]
}

/** `pt_BR` → `pt-br`. Applied on both sides of every comparison. */
export function normalizeLocaleCode(value: string): string {
  return value.trim().toLowerCase().replace(/_/g, '-')
}

/**
 * Every locale this application can serve: the platform baseline plus anything
 * registered by the app, narrowed to the app's allow-list when it set one with
 * `restrictLocales`. The single runtime authority on the locale set — prefer it
 * over importing `locales` directly anywhere a user-supplied value is being
 * validated or a locale list is being rendered.
 *
 * The allow-list never removes `defaultLocale`: `detectLocale` falls back to it,
 * so it has to stay servable. Filtering keeps the platform's ordering.
 *
 * Memoized so the returned array keeps a stable identity between mutations.
 * `useSupportedLocales()` hands this straight to callers, and a fresh array on
 * every render would re-fire any `useEffect`/`useMemo` that depends on it.
 */
export function getSupportedLocales(): readonly Locale[] {
  const scope = globalScope()
  const cached = scope[CACHE_KEY]
  if (cached) return cached

  const registered = getRegistered()
  // With nothing registered or restricted this is `locales` itself, not a copy,
  // so the common case allocates nothing and callers can compare by identity.
  const available = registered.size === 0 ? locales : ([...locales, ...registered] as Locale[])
  const restriction = scope[RESTRICTION_KEY]
  const resolved = restriction
    ? available.filter((locale) => locale === defaultLocale || restriction.has(locale))
    : available
  scope[CACHE_KEY] = resolved
  return resolved
}

/** True when `code` is a locale this application serves. */
export function isSupportedLocale(code: string): boolean {
  return (getSupportedLocales() as readonly string[]).includes(normalizeLocaleCode(code))
}

/** Locales registered by the app, excluding the platform baseline. Test seam. */
export function getRegisteredLocales(): readonly string[] {
  return [...getRegistered()]
}

/**
 * Add one already-normalized, already-validated code. Returns whether the set
 * actually changed, so the caller knows when to invalidate what it derived.
 * Internal to `./locale-registry` — applications call `registerLocales`.
 */
export function addRegisteredLocale(normalized: string): boolean {
  const registered = getRegistered()
  if (registered.has(normalized)) return false
  registered.add(normalized)
  globalScope()[CACHE_KEY] = null
  return true
}

/**
 * Drop every app-registered locale. Returns whether the set actually changed.
 * Internal to `./locale-registry` — tests call `clearRegisteredLocales`.
 */
export function clearRegisteredLocaleSet(): boolean {
  const registered = getRegistered()
  if (registered.size === 0) return false
  registered.clear()
  globalScope()[CACHE_KEY] = null
  return true
}

/** The app's locale allow-list, or `null` when it set none. Test seam. */
export function getLocaleRestriction(): readonly string[] | null {
  const restriction = globalScope()[RESTRICTION_KEY]
  return restriction ? [...restriction] : null
}

/**
 * Replace the app's locale allow-list with already-normalized, already-validated
 * codes, or lift it with `null`. Returns whether the allow-list actually changed.
 * Internal to `./locale-registry` — applications call `restrictLocales`.
 */
export function setLocaleRestriction(normalized: readonly string[] | null): boolean {
  const scope = globalScope()
  const current = scope[RESTRICTION_KEY] ?? null
  const next = normalized ? new Set(normalized) : null
  const unchanged =
    current === next ||
    (current !== null && next !== null && current.size === next.size && [...next].every((code) => current.has(code)))
  if (unchanged) return false
  scope[RESTRICTION_KEY] = next
  scope[CACHE_KEY] = null
  return true
}
