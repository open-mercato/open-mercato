export const DEAL_TYPE_ROUTE_KIND = 'deal_types'
export const DEAL_TYPE_KIND = 'deal_type'
export const DEAL_TYPE_FILTER_FIELD = 'deal_type'
export const DEAL_TYPE_MAX_LENGTH = 150
export const DEAL_TYPE_FILTER_MAX_VALUES = 32
export const DEAL_TYPE_SCALAR_FILTER_OPERATORS: ReadonlySet<string> = new Set(['is', 'equals', 'is_not', 'not_equals'])

export const DEAL_TYPE_DEFAULTS = [
  { value: 'new_business', label: 'New business', color: '#2563eb', icon: 'lucide:sparkles' },
  { value: 'upsell', label: 'Upsell', color: '#16a34a', icon: 'lucide:trending-up' },
  { value: 'cross_sell', label: 'Cross-sell', color: '#7c3aed', icon: 'lucide:layers' },
  { value: 'renewal', label: 'Renewal', color: '#0f766e', icon: 'lucide:calendar-check' },
] as const

export type DealTypeTokenResult =
  | { ok: true; token: string | null }
  | { ok: false; reason: 'too_long' | 'nul' }

export function normalizeDealTypeToken(value: string): DealTypeTokenResult {
  const token = value.trim()
  if (token.includes('\u0000')) return { ok: false, reason: 'nul' }
  if (token.length > DEAL_TYPE_MAX_LENGTH) return { ok: false, reason: 'too_long' }
  return { ok: true, token: token || null }
}

export function parseDealTypeFilterValues(raw: unknown):
  | { ok: true; tokens: string[] }
  | { ok: false; reason: 'invalid_type' | 'too_many' | 'too_long' | 'nul' } {
  const values: unknown[] = Array.isArray(raw) ? raw : [raw]
  if (values.length > DEAL_TYPE_FILTER_MAX_VALUES) return { ok: false, reason: 'too_many' }
  const tokens = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string') return { ok: false, reason: 'invalid_type' }
    const result = normalizeDealTypeToken(value)
    if (!result.ok) return result
    if (result.token !== null) tokens.add(result.token)
  }
  return { ok: true, tokens: [...tokens] }
}

export function keepScalarDealTypeFilterValuesLiteral(query: Record<string, unknown>): void {
  for (const [key, field] of Object.entries(query)) {
    if (field !== DEAL_TYPE_FILTER_FIELD || !key.startsWith('filter[') || !key.endsWith('[field]')) continue
    const prefix = key.slice(0, -'[field]'.length)
    const value = query[`${prefix}[value]`]
    if (typeof value === 'string' && DEAL_TYPE_SCALAR_FILTER_OPERATORS.has(String(query[`${prefix}[op]`]))) {
      query[`${prefix}[value]`] = JSON.stringify([value])
    }
  }
}
