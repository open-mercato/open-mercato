/**
 * Match a preferred locale (for example a personal invitation's) against the
 * locales a form supports: the exact tag first, then its base language
 * (`pl-PL` → `pl`). Returns `null` when the form supports neither.
 */
export function resolveRunnerLocale(
  preferred: string | null | undefined,
  supportedLocales: readonly string[] | null | undefined,
): string | null {
  if (!preferred || !supportedLocales?.length) return null
  if (supportedLocales.includes(preferred)) return preferred
  const language = preferred.split('-')[0]
  if (language && supportedLocales.includes(language)) return language
  return null
}
