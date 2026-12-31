const RESERVED_SYSTEM_ENTITY_TYPES = new Set<string>([
  'entities:custom_entity',
  'entities:custom_entity_storage',
  'entities:custom_field_def',
  'entities:custom_field_value',
  'query_index:entity_index_row',
  'query_index:entity_index_coverage',
  'query_index:entity_index_job',
  'query_index:indexer_error_log',
  'query_index:indexer_status_log',
  'query_index:search_token',
  'query_index:search_token_entity_type',
  'query_index:search_token_field',
  'query_index:search_token_backfill_state',
])

export function isSystemEntitySelectable(entityId: string): boolean {
  if (!entityId) return false
  return !RESERVED_SYSTEM_ENTITY_TYPES.has(entityId)
}

export function flattenSystemEntityIds(
  allEntities: Record<string, Record<string, string>>,
  options?: { predicate?: (entityType: string) => boolean },
): string[] {
  if (!allEntities) return []
  const predicate = options?.predicate || isSystemEntitySelectable
  const seen = new Set<string>()
  for (const bucket of Object.values(allEntities)) {
    for (const id of Object.values(bucket ?? {})) {
      if (typeof id !== 'string' || id.length === 0) continue
      if (!predicate(id)) continue
      seen.add(id)
    }
  }
  return Array.from(seen).sort((a, b) => a.localeCompare(b))
}

export function filterSelectableSystemEntityIds(entityIds: Iterable<string>): string[] {
  const selected: string[] = []
  for (const id of entityIds) {
    if (isSystemEntitySelectable(id)) selected.push(id)
  }
  return selected
}

export function isReservedSystemEntityType(entityId: string): boolean {
  return RESERVED_SYSTEM_ENTITY_TYPES.has(entityId)
}

export function getReservedSystemEntityTypes(): readonly string[] {
  return Array.from(RESERVED_SYSTEM_ENTITY_TYPES)
}
