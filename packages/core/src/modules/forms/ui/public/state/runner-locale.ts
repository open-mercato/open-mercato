function normalizeLocaleTag(value: string): string {
  return value.trim().toLowerCase().replace(/_/g, '-')
}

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
  const normalized = normalizeLocaleTag(preferred)
  if (!normalized) return null
  const exact = supportedLocales.find((entry) => normalizeLocaleTag(entry) === normalized)
  if (exact) return exact
  const language = normalized.split('-')[0]
  if (!language) return null
  return supportedLocales.find((entry) => normalizeLocaleTag(entry) === language) ?? null
}
