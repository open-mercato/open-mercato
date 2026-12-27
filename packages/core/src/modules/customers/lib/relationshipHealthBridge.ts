import {
  RELATIONSHIP_HEALTH_MAX_LENGTH,
  normalizeRelationshipHealth,
  relationshipHealthEquals,
} from './relationshipHealthConstants'

type CompanyRelationshipHealthInput = {
  nativePresent: boolean
  nativeValue: string | null | undefined
  legacyPresent: boolean
  legacyValue: unknown
  storedMirror: unknown
  legacyDefinitionPresent: boolean
  allowedLegacyOptions: readonly string[] | null
}

type CompanyRelationshipHealthBridge = {
  native: { write: false } | { write: true; value: string | null }
  legacy: { action: 'drop' } | { action: 'keep' } | { action: 'set'; value: string | null }
}

function isEmptyLegacyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (Array.isArray(value)) return value.length === 0
  return typeof value === 'string' && value.trim() === ''
}

function legacyTokens(value: unknown): string[] | null {
  if (isEmptyLegacyValue(value)) return []
  const tokens: string[] = []
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (typeof entry === 'number' || typeof entry === 'boolean') tokens.push(String(entry))
    else if (typeof entry !== 'string' || !entry.trim()) return null
    else tokens.push(entry.trim().toLowerCase())
  }
  return tokens.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

function legacyValuesEqual(left: unknown, right: unknown): boolean {
  const leftTokens = legacyTokens(left)
  const rightTokens = legacyTokens(right)
  if (leftTokens === null || rightTokens === null || leftTokens.length !== rightTokens.length) return false
  return leftTokens.every((token, index) => token === rightTokens[index])
}

function legacyValueAsNative(value: unknown): { mappable: false } | { mappable: true; value: string | null } {
  if (isEmptyLegacyValue(value)) return { mappable: true, value: null }
  const normalized = normalizeRelationshipHealth(value)
  if (normalized === null || normalized.length > RELATIONSHIP_HEALTH_MAX_LENGTH) return { mappable: false }
  return { mappable: true, value: normalized }
}

export function resolveCompanyRelationshipHealthBridge(input: CompanyRelationshipHealthInput): CompanyRelationshipHealthBridge {
  if (!input.nativePresent) {
    if (!input.legacyPresent || input.legacyValue === undefined) return { native: { write: false }, legacy: { action: 'keep' } }
    if (legacyValuesEqual(input.legacyValue, input.storedMirror)) return { native: { write: false }, legacy: { action: 'drop' } }
    const mapped = legacyValueAsNative(input.legacyValue)
    return {
      native: mapped.mappable ? { write: true, value: mapped.value } : { write: false },
      legacy: { action: 'keep' },
    }
  }

  const value = normalizeRelationshipHealth(input.nativeValue)
  const native = { write: true, value } as const
  if (!input.legacyDefinitionPresent) return { native, legacy: { action: 'drop' } }
  if (value === null) return { native, legacy: { action: 'set', value: null } }
  const option = input.allowedLegacyOptions?.find((token) => relationshipHealthEquals(token, value))
  return {
    native,
    legacy: option === undefined ? { action: 'drop' } : { action: 'set', value: option },
  }
}
