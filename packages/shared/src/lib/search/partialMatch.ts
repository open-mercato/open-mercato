/**
 * Applies the "every query word first, partial matches only when nothing matches fully" rule to a
 * result list whose rows carry `partialMatch` (#11484).
 *
 * The `tokens` strategy returns its full and partial matches together, flagged per row, because it
 * cannot see the per-record visibility filters that run after it. Deciding there would let a full
 * match the viewer may not see suppress every partial match they may see — an empty result that
 * also reveals the hidden record exists. Callers MUST apply this after their last filter.
 */
export function preferFullMatches<T extends { partialMatch?: boolean }>(results: readonly T[]): T[] {
  const full = results.filter((result) => result.partialMatch !== true)
  return full.length > 0 ? full : [...results]
}
