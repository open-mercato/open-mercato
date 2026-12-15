import type { EntityManager, EntityName, FilterQuery } from '@mikro-orm/postgresql'
import { findWithDecryption } from '../encryption/find'
import type {
  AgentReferenceResolver,
  ReferenceLookup,
  ReferenceResolution,
  ReferenceResolverPrincipal,
  ReferenceResolverScope,
} from './referenceResolver'

const API_KEY_SUBJECT_PREFIX = 'api_key:'
const CANONICAL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const DEFAULT_ALTERNATE_ID_MAX_LENGTH = 255

/**
 * Minimal structural contract satisfied by `RbacService` so OSS/shared helpers
 * enforce feature + organization ACLs without importing the `auth` module.
 */
export type ReferenceResolverRbacService = {
  userHasAllFeatures(
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<boolean>
}

export type EntityReferenceResolverOptions<TEntity extends object> = {
  id: string
  entity: EntityName<TEntity>
  em: EntityManager
  rbacService?: ReferenceResolverRbacService | null
  requiredFeatures: readonly string[]
  /** Extra static predicate merged into the batched WHERE clause (e.g. `{ kind: 'company' }`). */
  extraWhere?: Record<string, unknown>
  /** Soft-delete property name on the entity. Defaults to `'deletedAt'`. */
  softDeleteField?: string
  /**
   * Optional secondary unique string identifier column (for example `'ruleId'`
   * on `BusinessRule`) accepted alongside the canonical UUID primary key `id`
   * in the same batched query.
   */
  alternateIdField?: string
  /** Maximum accepted string length for `alternateIdField` lookups. Defaults to 255. */
  alternateIdMaxLength?: number
  /** Columns selected by the batched query. Defaults to `['id', 'updatedAt']` (plus `alternateIdField` when set). */
  fields?: readonly string[]
  /** Derives the stable version token for a matched row. Defaults to `updatedAt.toISOString()`. */
  getVersion?: (row: TEntity) => string | null
}

/**
 * Returns true for exact lowercase canonical UUID strings so non-UUID values
 * never reach PostgreSQL `uuid` `IN (...)` predicates (preventing `22P02`
 * errors) and case mismatches fail closed per the exact-id contract.
 */
export function isCanonicalUuid(value: string): boolean {
  return CANONICAL_UUID_PATTERN.test(value)
}

/**
 * Maps a `ReferenceResolverPrincipal` to the RBAC subject evaluated by
 * `RbacService.userHasAllFeatures`. When an `apiKeyId` is present (for example
 * an OpenCode per-run session key), authorization evaluates the API key
 * (`api_key:<id>`) rather than the backing user directly so key role and org
 * restrictions remain enforced. Returns `null` when no authenticated principal
 * is present.
 */
export function resolveReferencePrincipalSubject(
  principal: ReferenceResolverPrincipal | undefined,
): string | null {
  if (!principal) return null
  const apiKeyId = typeof principal.apiKeyId === 'string' ? principal.apiKeyId.trim() : ''
  if (apiKeyId.length > 0) {
    return apiKeyId.startsWith(API_KEY_SUBJECT_PREFIX)
      ? apiKeyId
      : `${API_KEY_SUBJECT_PREFIX}${apiKeyId}`
  }
  const userId = typeof principal.userId === 'string' ? principal.userId.trim() : ''
  return userId.length > 0 ? userId : null
}

export function defaultEntityReferenceVersion(row: { updatedAt?: Date | string | null }): string | null {
  if (row.updatedAt instanceof Date && !Number.isNaN(row.updatedAt.getTime())) {
    return row.updatedAt.toISOString()
  }
  if (typeof row.updatedAt === 'string' && row.updatedAt.length > 0) {
    return row.updatedAt
  }
  return null
}

function markAllNotFound(refs: readonly ReferenceLookup[], resolutions: Map<string, ReferenceResolution>): Map<string, ReferenceResolution> {
  for (const lookup of refs) {
    resolutions.set(lookup.id, { status: 'not_found' })
  }
  return resolutions
}

/**
 * Factory for standard read-only, tenant/organization-scoped, soft-delete-aware,
 * RBAC-enforcing entity reference resolvers used by `reference_exists`.
 *
 * Security & performance guarantees:
 * - Requires non-empty `tenantId` and `organizationId` (throws `[internal]` otherwise).
 * - Fails closed as `not_found` (zero entity DB queries, no version leakage)
 *   when no principal is supplied or `rbacService.userHasAllFeatures` denies access.
 * - Throws `[internal]` when `rbacService` is unavailable so the orchestrator
 *   applies `onResolverMissing` rather than silently accepting or hiding misconfiguration.
 * - Answers the entire batch in at most one `findWithDecryption` query using `$in`.
 */
export function createEntityReferenceResolver<TEntity extends object>(
  options: EntityReferenceResolverOptions<TEntity>,
): AgentReferenceResolver {
  if (!options.requiredFeatures.length) {
    throw new Error(`[internal] ${options.id} reference resolver must declare at least one required RBAC feature`)
  }

  const softDeleteField = options.softDeleteField ?? 'deletedAt'
  const alternateIdField = options.alternateIdField
  const alternateIdMaxLength = options.alternateIdMaxLength ?? DEFAULT_ALTERNATE_ID_MAX_LENGTH
  const fields = options.fields
    ? [...options.fields]
    : alternateIdField
      ? ['id', alternateIdField, 'updatedAt']
      : ['id', 'updatedAt']
  const getVersion = options.getVersion
    ?? ((row: TEntity) => defaultEntityReferenceVersion(row as { updatedAt?: Date | string | null }))
  const requiredFeatures = [...options.requiredFeatures]

  return {
    id: options.id,
    contractVersion: 1,
    async resolve(refs: ReferenceLookup[], scope: ReferenceResolverScope): Promise<Map<string, ReferenceResolution>> {
      if (!scope.tenantId || !scope.organizationId) {
        throw new Error(`[internal] ${options.id} reference resolver requires a tenant and organization scope`)
      }

      const resolutions = new Map<string, ReferenceResolution>()
      if (refs.length === 0) return resolutions

      const subject = resolveReferencePrincipalSubject(scope.principal)
      if (!subject) {
        return markAllNotFound(refs, resolutions)
      }

      if (!options.rbacService) {
        throw new Error(`[internal] ${options.id} reference resolver requires rbacService`)
      }

      const allowed = await options.rbacService.userHasAllFeatures(subject, requiredFeatures, {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
      if (!allowed) {
        return markAllNotFound(refs, resolutions)
      }

      const uuidIds = new Set<string>()
      const altIds = new Set<string>()
      for (const lookup of refs) {
        if (typeof lookup.id !== 'string' || lookup.id.length === 0) continue
        if (isCanonicalUuid(lookup.id)) {
          uuidIds.add(lookup.id)
        }
        if (alternateIdField && lookup.id.length <= alternateIdMaxLength) {
          altIds.add(lookup.id)
        }
      }

      if (uuidIds.size === 0 && altIds.size === 0) {
        return markAllNotFound(refs, resolutions)
      }

      const scopeFilter = { tenantId: scope.tenantId, organizationId: scope.organizationId }
      const idWhere: Record<string, unknown> = alternateIdField
        ? uuidIds.size > 0 && altIds.size > 0
          ? { $or: [{ id: { $in: Array.from(uuidIds) } }, { [alternateIdField]: { $in: Array.from(altIds) } }] }
          : uuidIds.size > 0
            ? { id: { $in: Array.from(uuidIds) } }
            : { [alternateIdField]: { $in: Array.from(altIds) } }
        : { id: { $in: Array.from(uuidIds) } }

      const where: Record<string, unknown> = {
        ...(options.extraWhere ?? {}),
        ...idWhere,
        ...scopeFilter,
        [softDeleteField]: null,
      }

      const rows = await findWithDecryption(
        options.em,
        options.entity,
        where as FilterQuery<TEntity>,
        { fields: fields as never },
        scopeFilter,
      )

      const versionsById = new Map<string, string | null>()
      const versionsByAltId = alternateIdField ? new Map<string, string | null>() : null

      for (const row of rows) {
        const record = row as Record<string, unknown>
        const version = getVersion(row)
        if (typeof record.id === 'string' && !versionsById.has(record.id)) {
          versionsById.set(record.id, version)
        }
        if (versionsByAltId && alternateIdField) {
          const altValue = record[alternateIdField]
          if (typeof altValue === 'string' && !versionsByAltId.has(altValue)) {
            versionsByAltId.set(altValue, version)
          }
        }
      }

      for (const lookup of refs) {
        const hasIdMatch = versionsById.has(lookup.id)
        const hasAltMatch = !hasIdMatch && versionsByAltId ? versionsByAltId.has(lookup.id) : false
        if (!hasIdMatch && !hasAltMatch) {
          resolutions.set(lookup.id, { status: 'not_found' })
          continue
        }
        const currentVersion = hasIdMatch
          ? versionsById.get(lookup.id) ?? null
          : versionsByAltId!.get(lookup.id) ?? null
        if (lookup.version && lookup.version !== currentVersion) {
          resolutions.set(lookup.id, { status: 'version_mismatch', currentVersion })
        } else {
          resolutions.set(lookup.id, { status: 'exists', version: currentVersion })
        }
      }

      return resolutions
    },
  }
}
