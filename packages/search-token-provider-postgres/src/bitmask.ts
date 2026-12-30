import { sql, type RawBuilder } from 'kysely'

/**
 * Word slots 0..61 stay within strictly non-negative signed bigint bit positions (1::bigint << 0..61),
 * enabling PostgreSQL HashAggregate via bit_or + bit_count instead of external Sort + GroupAggregate.
 */
export const MAX_BITMASK_WORD_SLOTS = 62

export function buildCompactWordSlotCountExpr(
  wordSlotExpr: RawBuilder<unknown>,
  wordSlotCount: number,
): RawBuilder<string> {
  if (wordSlotCount <= MAX_BITMASK_WORD_SLOTS) {
    return sql<string>`coalesce(bit_count((bit_or(1::bigint << ${wordSlotExpr}))::bit(64)), 0)`
  }
  return sql<string>`count(distinct ${wordSlotExpr})`
}

export function buildCompactWordSlotHavingSql(
  wordSlotExpr: RawBuilder<unknown>,
  requiredCount: number,
  wordSlotCount: number = requiredCount,
): RawBuilder<boolean> {
  return sql<boolean>`${buildCompactWordSlotCountExpr(wordSlotExpr, wordSlotCount)} >= ${requiredCount}`
}
