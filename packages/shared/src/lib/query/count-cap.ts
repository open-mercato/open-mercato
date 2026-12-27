import { parseNumberWithDefault } from '../number'

export const DEFAULT_LIST_COUNT_CAP = 10_000

/**
 * Cap on how many matching rows a list COUNT may visit before reporting
 * `total: cap` with `meta.listCountCapWarning` (surfaced to clients as
 * `totalIsCapped`). Returns the cap as a number, or `null` when capping is
 * disabled.
 *
 * Resolution of `OM_LIST_COUNT_CAP`:
 * - unset / blank / unparseable → `DEFAULT_LIST_COUNT_CAP` (the cap is on by
 *   default, and bad input must not silently disable it)
 * - `0` (or negative) → `null` — capping disabled, exact counts everywhere
 */
export function resolveListCountCap(): number | null {
  const parsed = parseNumberWithDefault(process.env.OM_LIST_COUNT_CAP, DEFAULT_LIST_COUNT_CAP, { integer: true })
  return parsed <= 0 ? null : parsed
}

export const LIST_COUNT_ALIAS = '__om_list_count'

/** Strip the private scalar before decryption, extensions or response serialization. */
export function takeListCount(rows: Record<string, unknown>[]): number | undefined {
  const value = rows[0]?.[LIST_COUNT_ALIAS]
  for (const row of rows) delete row[LIST_COUNT_ALIAS]
  return value == null ? undefined : Number(value)
}
