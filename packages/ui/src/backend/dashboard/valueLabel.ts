type Translate = (key: string, fallback: string) => string

const SLUG_PATTERN = /^[a-z0-9]+(?:_[a-z0-9]+)*$/

/** Turns `partially_fulfilled` into `Partially fulfilled` when no translation exists. */
export function humanizeSlug(raw: string): string {
  const words = raw.replace(/_/g, ' ')
  return words.charAt(0).toLocaleUpperCase() + words.slice(1)
}

/**
 * Label for a stored value shown on a dashboard. Status-like slugs kept in dictionaries (`in_fulfillment`,
 * `partial`, `won`) are translated through `dashboards.analytics.values.<slug>` and humanized when no key
 * exists; resolved labels such as customer or product names are returned unchanged.
 */
export function formatGroupValueLabel(value: unknown, t: Translate, unknownLabel: string): string {
  if (value === null || value === undefined || value === '') return unknownLabel
  const raw = String(value)
  if (raw === 'null' || raw === 'undefined') return unknownLabel
  const slug = raw.trim().toLowerCase()
  if (!SLUG_PATTERN.test(slug)) return raw
  return t(`dashboards.analytics.values.${slug}`, humanizeSlug(slug))
}
