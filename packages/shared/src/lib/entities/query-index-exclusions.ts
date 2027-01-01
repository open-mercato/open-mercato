/**
 * Entity types the query index must never project, even when an operator requests a
 * reindex of them by name.
 *
 * Every registered ORM entity is otherwise reindexable, so a module whose rows would copy
 * encrypted personal data into `entity_indexes` and `search_tokens` with no index consumer
 * opts out here. Call it during module registration (a module's `di.ts` is the usual
 * place), before any reindex job runs. `reindexEntity` refuses a declared type with the
 * `excluded-entity-type` reason, the batch and single-record writers skip it, and the
 * status listing, coverage warmup and every all-entity sweep (CLI rebuild-all, reindex and
 * purge, onboarding provisioning) leave it out through `withoutQueryIndexExcludedEntityTypes`.
 */
const EXCLUDED_ENTITY_TYPES_KEY = Symbol.for('@open-mercato/query-index/excluded-entity-types')

type GlobalWithExcludedEntityTypes = typeof globalThis & {
  [EXCLUDED_ENTITY_TYPES_KEY]?: Set<string>
}

function getExcludedEntityTypes(): Set<string> {
  const scope = globalThis as GlobalWithExcludedEntityTypes
  if (!scope[EXCLUDED_ENTITY_TYPES_KEY]) scope[EXCLUDED_ENTITY_TYPES_KEY] = new Set<string>()
  return scope[EXCLUDED_ENTITY_TYPES_KEY]
}

function normalize(entityType: string): string {
  return String(entityType || '').trim()
}

export function registerQueryIndexExcludedEntityTypes(...entityTypes: string[]): void {
  const excludedEntityTypes = getExcludedEntityTypes()
  for (const entityType of entityTypes) {
    const normalized = normalize(entityType)
    if (normalized) excludedEntityTypes.add(normalized)
  }
}

export function isQueryIndexExcludedEntityType(entityType: string): boolean {
  return getExcludedEntityTypes().has(normalize(entityType))
}

export function withoutQueryIndexExcludedEntityTypes(entityTypes: readonly string[]): string[] {
  return entityTypes.filter((entityType) => !isQueryIndexExcludedEntityType(entityType))
}
