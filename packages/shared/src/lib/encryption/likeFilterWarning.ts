import type { EntityManager, EntityName } from '@mikro-orm/postgresql'
import {
  isCiphertextEqualityComparison,
  warnOnCiphertextEqualityFilter,
  warnOnCiphertextLikeFallback,
} from '../query/ciphertext-search-warning'
import { resolveTenantEncryptionService } from './customFieldValues'
import { resolveEntityIdFromMetadata } from './entityIds'
import type { TenantDataEncryptionService } from './tenantDataEncryptionService'

const LIKE_OPERATORS = new Set(['$like', '$ilike', '$re', '$fulltext'])
const LOGICAL_OPERATORS = new Set(['$and', '$or', '$not', '$every', '$some', '$none'])

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)

// An operator object holds only `$`-prefixed keys. Anything else is a nested
// relation filter, whose property names belong to another entity's encryption
// map — attributing them to the root entity would produce false warnings.
const isOperatorObject = (value: unknown): value is Record<string, unknown> => {
  if (!isPlainObject(value)) return false
  const keys = Object.keys(value)
  return keys.length > 0 && keys.every((key) => key.startsWith('$'))
}

function walkFilter(node: unknown, field: string | null, likeFields: Set<string>, equalityFields?: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) walkFilter(item, field, likeFields, equalityFields)
    return
  }
  if (!isPlainObject(node)) return
  for (const [key, value] of Object.entries(node)) {
    if (LIKE_OPERATORS.has(key)) {
      if (field) likeFields.add(field)
      continue
    }
    if (LOGICAL_OPERATORS.has(key)) {
      walkFilter(value, field, likeFields, equalityFields)
      continue
    }
    if (key.startsWith('$')) {
      if (field && isCiphertextEqualityComparison(key.slice(1), value)) equalityFields?.add(field)
      continue
    }
    if (isOperatorObject(value)) walkFilter(value, key, likeFields, field ? undefined : equalityFields)
    else if (!field && equalityFields && isImplicitEqualityComparison(value)) equalityFields.add(key)
  }
}

function isImplicitEqualityComparison(value: unknown): boolean {
  const isScalar = (item: unknown) => item != null && (typeof item !== 'object' || item instanceof Date)
  return Array.isArray(value) ? value.some(isScalar) : isScalar(value)
}

/**
 * Lists the root-entity properties a filter targets with a string-matching
 * operator (`$like`, `$ilike`, `$re`, `$fulltext`), including inside
 * `$and`/`$or`/`$not` branches.
 */
export function collectLikeFilterFields(where: unknown): string[] {
  const found = new Set<string>()
  walkFilter(where, null, found)
  return Array.from(found)
}

// The map lookup behind the warning issues an uncached read against
// `encryption_maps`, and this path runs on every matching query rather than in a
// rare fallback branch — so the check stays out of production entirely.
const isWarningEnabled = (): boolean => process.env.NODE_ENV !== 'production'

function resolveEntityId(em: EntityManager, entityName: EntityName<any>): string | null {
  const metadata = (em as any)?.getMetadata?.()
  if (!metadata || typeof metadata.find !== 'function') return null
  const name = typeof entityName === 'string' ? entityName : (entityName as any)?.name
  if (!name) return null
  return resolveEntityIdFromMetadata(metadata.find(name) ?? undefined)
}

/**
 * Warn, outside production, when a `where` clause matches an encrypted-at-rest
 * column with a text or equality comparison.
 *
 * Decryption happens after filtering. A plaintext predicate on that column
 * compares against ciphertext. This covers the raw-ORM path that does not
 * reach the query engines. Issues #5051 and #11151.
 *
 * A caller whose predicate the walker cannot read — a `raw()` fragment keyed by
 * a symbol, say, which `Object.entries` never yields — passes the matched
 * properties as `likeFields` instead, so wrapping a filter in raw SQL does not
 * silently opt it out of the diagnostic.
 *
 * Never throws and never blocks the query.
 */
export async function warnOnEncryptedLikeFilter(params: {
  em: EntityManager
  entityName: EntityName<any>
  where?: unknown
  likeFields?: readonly string[]
  tenantId?: string | null
  encryptionService?: TenantDataEncryptionService | null
}): Promise<void> {
  if (!isWarningEnabled()) return
  try {
    const likeFields = new Set(params.likeFields)
    const equalityFields = new Set<string>()
    walkFilter(params.where, null, likeFields, equalityFields)
    if (params.em.isInTransaction?.()) equalityFields.clear()
    if (!likeFields.size && !equalityFields.size) return
    const entity = resolveEntityId(params.em, params.entityName)
    if (!entity) return
    const service = params.encryptionService ?? resolveTenantEncryptionService(params.em)
    const target = { entity, tenantId: params.tenantId ?? null, service }
    if (likeFields.size) {
      await warnOnCiphertextLikeFallback({ ...target, fields: [...likeFields], reason: 'raw-orm-filter' })
    }
    if (equalityFields.size) {
      await warnOnCiphertextEqualityFilter({ ...target, fields: [...equalityFields] })
    }
  } catch {
    // A diagnostic must never break the query it is diagnosing.
  }
}
