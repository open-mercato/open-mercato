function isAccessExcludedKey(key: string, excluded: ReadonlySet<string>): boolean {
  if (excluded.has(key)) return true
  if (!key.startsWith('cf:') && !key.startsWith('cf_')) return false
  const bare = key.slice(3)
  return excluded.has(bare) || excluded.has(`cf:${bare}`) || excluded.has(`cf_${bare}`)
}

/**
 * Removes the fields the record access hook keeps out of every index
 * (`AccessScopeQueryHook.excludedIndexFields`). Custom field keys match bare, `cf:` and `cf_` forms.
 */
export function withoutAccessExcludedFields(
  values: Record<string, unknown>,
  excluded: ReadonlySet<string>,
  customFieldKeys: boolean,
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    if (isAccessExcludedKey(customFieldKeys ? `cf:${key}` : key, excluded)) continue
    filtered[key] = value
  }
  return filtered
}
