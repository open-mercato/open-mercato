import { buildAccessSubject, systemAccessSubject } from '@open-mercato/shared/lib/access/subject'
import type { AccessScopeQueryHook, AccessSubject } from '@open-mercato/shared/lib/access/types'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type {
  SearchAccessRestriction,
  SearchOptions,
  SearchResult,
  SearchStrategy,
} from '@open-mercato/shared/modules/search'

export type SearchAccessPlan = {
  restrictions: SearchAccessRestriction[]
  deniedEntityTypes: ReadonlySet<string>
  restrictedEntityTypes: ReadonlySet<string>
  universe: readonly string[]
}

export type PlanSearchAccessInput = {
  options: SearchOptions
  queryHook: AccessScopeQueryHook
  subject: AccessSubject | null
  resolveEntityTable?: (entityId: EntityId) => string | null
  resolveSearchableEntityTypes?: () => EntityId[]
}

export function resolveSearchAccessSubject(options: SearchOptions): AccessSubject | null {
  if (options.accessSubject) return options.accessSubject
  if (!options.viewer) return null
  return buildAccessSubject({ auth: options.viewer.auth })
}

function registeredEntityTypes(): string[] {
  const registry = getEntityIds(false)
  return Object.values(registry).flatMap((entities) => Object.values(entities))
}

export function listSearchUniverse(resolveSearchableEntityTypes?: () => EntityId[]): string[] {
  const configured = resolveSearchableEntityTypes ? resolveSearchableEntityTypes() : []
  return Array.from(new Set([...configured.map(String), ...registeredEntityTypes()]))
}

/**
 * Decides row access for every governed entity type a search can return. Returns `null` when no
 * governed type is restricted, so the search runs exactly as without a hook.
 */
export async function planSearchAccess(input: PlanSearchAccessInput): Promise<SearchAccessPlan | null> {
  const { options, queryHook, subject } = input
  const universe = options.entityTypes?.length
    ? options.entityTypes.map(String)
    : listSearchUniverse(input.resolveSearchableEntityTypes)
  const governed = universe.filter((entityType) => queryHook.governs(entityType))
  if (governed.length === 0) return null

  const restrictions: SearchAccessRestriction[] = []
  for (const entityType of governed) {
    const entityId = entityType as EntityId
    if (!subject) {
      restrictions.push({ kind: 'deny', entityId })
      continue
    }
    const decision = await queryHook.decide(entityType, subject)
    if (decision.kind === 'unrestricted') continue
    if (decision.kind === 'deny') {
      restrictions.push({ kind: 'deny', entityId })
      continue
    }
    const table = input.resolveEntityTable ? input.resolveEntityTable(entityId) : null
    if (!table) {
      restrictions.push({ kind: 'deny', entityId })
      continue
    }
    restrictions.push({ kind: 'terms', entityId, table, terms: decision.terms, fingerprint: decision.fingerprint })
  }
  if (restrictions.length === 0) return null

  return {
    restrictions,
    deniedEntityTypes: new Set(restrictions.filter((entry) => entry.kind === 'deny').map((entry) => String(entry.entityId))),
    restrictedEntityTypes: new Set(restrictions.filter((entry) => entry.kind === 'terms').map((entry) => String(entry.entityId))),
    universe,
  }
}

/**
 * The options one strategy receives under an access plan, or `null` when nothing it could return
 * is readable. Strategies with `supportsAccessTerms` get the restrictions; any other strategy only
 * gets the entity types that are neither denied nor restricted.
 */
export function strategyOptionsForAccess(
  strategy: SearchStrategy,
  options: SearchOptions,
  plan: SearchAccessPlan,
): SearchOptions | null {
  const requested = options.entityTypes?.length ? options.entityTypes : null
  if (strategy.supportsAccessTerms === true) {
    if (!requested) return { ...options, accessRestrictions: plan.restrictions }
    const entityTypes = requested.filter((entityType) => !plan.deniedEntityTypes.has(entityType))
    if (entityTypes.length === 0) return null
    const accessRestrictions = plan.restrictions.filter(
      (entry) => entry.kind === 'terms' && entityTypes.includes(entry.entityId),
    )
    return { ...options, entityTypes, accessRestrictions }
  }
  const base = requested ?? (plan.universe as EntityId[])
  const entityTypes = base.filter(
    (entityType) => !plan.deniedEntityTypes.has(entityType) && !plan.restrictedEntityTypes.has(entityType),
  )
  if (entityTypes.length === 0) return null
  const narrowed: SearchOptions = { ...options, entityTypes }
  delete narrowed.accessRestrictions
  return narrowed
}

export function isResultReadableUnderAccess(
  result: SearchResult,
  strategy: SearchStrategy,
  plan: SearchAccessPlan,
): boolean {
  if (plan.deniedEntityTypes.has(result.entityId)) return false
  if (strategy.supportsAccessTerms === true) return true
  return !plan.restrictedEntityTypes.has(result.entityId)
}

export function searchIndexAccessSubject(tenantId: string | null | undefined): AccessSubject {
  return systemAccessSubject(tenantId ?? null, 'search-reindex')
}
