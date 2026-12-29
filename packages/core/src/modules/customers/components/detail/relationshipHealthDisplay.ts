import {
  RELATIONSHIP_HEALTH_LEGACY_CF_KEY,
  RELATIONSHIP_HEALTH_MAX_LENGTH,
  normalizeRelationshipHealth,
  relationshipHealthEquals,
} from '../../lib/relationshipHealthConstants'
import type { CustomerDictionaryMap } from '../../lib/dictionaries'

const legacyKeys = [
  RELATIONSHIP_HEALTH_LEGACY_CF_KEY,
  `cf_${RELATIONSHIP_HEALTH_LEGACY_CF_KEY}`,
  `cf:${RELATIONSHIP_HEALTH_LEGACY_CF_KEY}`,
]

export type LegacyRelationshipHealth = { value: string; promotable: boolean }

function legacyTokens(value: unknown): string[] {
  const tokens: string[] = []
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (typeof entry === 'number' && Number.isFinite(entry)) tokens.push(String(entry))
    else if (typeof entry === 'string' && entry.trim()) tokens.push(entry.trim())
  }
  return tokens
}

function describeLegacyRelationshipHealth(value: unknown): LegacyRelationshipHealth | null {
  const tokens = legacyTokens(value)
  if (!tokens.length) return null
  const display = tokens.join(', ')
  return { value: display, promotable: tokens.length === 1 && display.length <= RELATIONSHIP_HEALTH_MAX_LENGTH }
}

export function readLegacyRelationshipHealthState(values?: Record<string, unknown> | null): LegacyRelationshipHealth | null {
  if (!values) return null
  const key = legacyKeys.find((candidate) => Object.hasOwn(values, candidate))
  return key ? describeLegacyRelationshipHealth(values[key]) : null
}

export function readLegacyRelationshipHealth(values?: Record<string, unknown> | null): string | null {
  return readLegacyRelationshipHealthState(values)?.value ?? null
}

export function withoutLegacyRelationshipHealth(values: Record<string, unknown>): Record<string, unknown> {
  const cleaned = { ...values }
  for (const key of legacyKeys) delete cleaned[key]
  return cleaned
}

export function resolveEffectiveRelationshipHealth({ native, legacy }: { native?: unknown; legacy?: unknown }): {
  value: string | null
  source: 'native' | 'legacy' | null
} {
  const current = normalizeRelationshipHealth(native)
  if (current) return { value: current, source: 'native' }
  const fallback = describeLegacyRelationshipHealth(legacy)?.value ?? null
  return { value: fallback, source: fallback ? 'legacy' : null }
}

export function findRelationshipHealthEntry(map: CustomerDictionaryMap | undefined, value: string) {
  if (!map) return undefined
  if (Object.hasOwn(map, value)) return map[value]
  return Object.values(map).find((entry) => relationshipHealthEquals(entry.value, value))
}
