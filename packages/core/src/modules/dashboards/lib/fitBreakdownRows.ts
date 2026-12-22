export type BreakdownRow = { key: string; label: string; value: number }

export type FittedBreakdown = {
  rows: BreakdownRow[]
  /** Groups left out of `rows` and not folded into a remainder row. */
  hidden: number
}

export const BREAKDOWN_REMAINDER_KEY = '__remainder__'

/**
 * Cuts a breakdown to the number of rows a fixed-height panel holds, largest first. Values that add up
 * (revenue, counts) keep their total: the groups that do not fit are summed into one remainder row. Values
 * that do not add up (averages) cannot be summed, so the extra groups are only counted.
 */
export function fitBreakdownRows(rows: BreakdownRow[], maxRows: number, options: {
  additive: boolean
  remainderLabel: string
  /** Full additive value when the service returned only the largest groups. */
  truncatedTotal?: number
}): FittedBreakdown {
  const ordered = [...rows].sort((left, right) => right.value - left.value)
  if (ordered.length <= maxRows && options.truncatedTotal === undefined) return { rows: ordered, hidden: 0 }
  const kept = ordered.slice(0, maxRows - 1)
  const rest = ordered.slice(maxRows - 1)
  if (!options.additive) return { rows: kept, hidden: rest.length }
  const remainder = options.truncatedTotal === undefined
    ? rest.reduce((sum, row) => sum + row.value, 0)
    : options.truncatedTotal - kept.reduce((sum, row) => sum + row.value, 0)
  return { rows: [...kept, { key: BREAKDOWN_REMAINDER_KEY, label: options.remainderLabel, value: remainder }], hidden: 0 }
}
