export type ProcessBehaviorStatus = 'insufficient' | 'routine' | 'signal' | 'shift'

export type ProcessBehaviorDirection = 'up' | 'down'

export type ProcessBehaviorRule = 'outside-limits' | 'run' | 'near-limit'

export type ProcessBehaviorResult = {
  status: ProcessBehaviorStatus
  direction: ProcessBehaviorDirection | null
  rule: ProcessBehaviorRule | null
  centre: number | null
  upper: number | null
  lower: number | null
  /** Points that justify the status. */
  signalIndexes: number[]
  /** Every point outside the limits, including older ones that no longer drive the status. */
  outsideIndexes: number[]
}

export type ProcessBehaviorOptions = {
  minPoints?: number
  runLength?: number
  nonNegative?: boolean
  /** How many trailing points an outside-the-limits point must fall within to set the status. */
  recentWindow?: number
}

export const XMR_SCALING_FACTOR = 2.66
export const DEFAULT_MIN_POINTS = 7
export const DEFAULT_RUN_LENGTH = 8
export const DEFAULT_RECENT_WINDOW = 3

const INSUFFICIENT: ProcessBehaviorResult = {
  status: 'insufficient',
  direction: null,
  rule: null,
  centre: null,
  upper: null,
  lower: null,
  signalIndexes: [],
  outsideIndexes: [],
}

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function averageMovingRange(values: number[]): number {
  let total = 0
  for (let index = 1; index < values.length; index += 1) {
    total += Math.abs(values[index] - values[index - 1])
  }
  return total / (values.length - 1)
}

function findOutsideLimits(values: number[], lower: number, upper: number): number[] {
  const indexes: number[] = []
  values.forEach((value, index) => {
    if (value > upper || value < lower) indexes.push(index)
  })
  return indexes
}

function findTrailingRun(values: number[], centre: number, runLength: number): { indexes: number[]; direction: ProcessBehaviorDirection } | null {
  let side: ProcessBehaviorDirection | null = null
  let start = values.length
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index]
    if (value === centre) break
    const current: ProcessBehaviorDirection = value > centre ? 'up' : 'down'
    if (side === null) side = current
    if (current !== side) break
    start = index
  }
  if (side === null) return null
  const length = values.length - start
  if (length < runLength) return null
  return { indexes: Array.from({ length }, (_, offset) => start + offset), direction: side }
}

function findTrailingNearLimit(
  values: number[],
  centre: number,
  lower: number,
  upper: number,
  lowerClamped: boolean,
): { indexes: number[]; direction: ProcessBehaviorDirection } | null {
  if (values.length < 4) return null
  const tail = values.slice(-4)
  const offset = values.length - 4
  const upperHalf = (upper - centre) / 2
  const lowerHalf = (centre - lower) / 2
  const high = tail.flatMap((value, index) => (value > centre + upperHalf ? [offset + index] : []))
  if (high.length >= 3) return { indexes: high, direction: 'up' }
  if (lowerClamped) return null
  const low = tail.flatMap((value, index) => (value < centre - lowerHalf ? [offset + index] : []))
  if (low.length >= 3) return { indexes: low, direction: 'down' }
  return null
}

function directionOf(values: number[], indexes: number[], centre: number): ProcessBehaviorDirection {
  const last = values[indexes[indexes.length - 1]]
  return last >= centre ? 'up' : 'down'
}

/**
 * Classifies a time series with XmR (process behaviour chart) rules so a KPI can say whether
 * its latest movement is routine variation or a signal worth attention. Limits are computed
 * from the whole window: centre = mean, natural process limits = centre ± 2.66 × average
 * moving range, recomputed once without the points outside the first-pass limits so a single
 * spike does not inflate the baseline. The status describes the present, so rules look at the tail of the window:
 * a point outside the limits within the last `recentWindow` points,
 * a trailing run of `runLength` points on one side of the centre, and 3 of the last 4 points
 * closer to a limit than to the centre.
 */
export function analyzeProcessBehavior(values: number[], options: ProcessBehaviorOptions = {}): ProcessBehaviorResult {
  const minPoints = Math.max(options.minPoints ?? DEFAULT_MIN_POINTS, 2)
  const runLength = Math.max(options.runLength ?? DEFAULT_RUN_LENGTH, 2)
  const recentWindow = Math.max(options.recentWindow ?? DEFAULT_RECENT_WINDOW, 1)
  const finite = values.filter((value) => Number.isFinite(value))
  if (finite.length !== values.length || values.length < minPoints) return INSUFFICIENT

  const clampLower = (value: number) => (options.nonNegative === false ? value : Math.max(value, 0))
  const limitsFrom = (baseline: number[]) => {
    const baselineCentre = mean(baseline)
    const baselineSpread = XMR_SCALING_FACTOR * averageMovingRange(baseline)
    const rawLower = baselineCentre - baselineSpread
    const lower = clampLower(rawLower)
    return { centre: baselineCentre, spread: baselineSpread, upper: baselineCentre + baselineSpread, lower, lowerClamped: lower !== rawLower }
  }
  const initial = limitsFrom(values)
  const baseline = values.filter((value) => value <= initial.upper && value >= initial.lower)
  const { centre, spread, upper, lower, lowerClamped } = baseline.length >= minPoints && baseline.length < values.length
    ? limitsFrom(baseline)
    : initial
  const base = { centre, upper, lower }

  if (spread === 0) {
    return { ...base, status: 'routine', direction: null, rule: null, signalIndexes: [], outsideIndexes: [] }
  }

  const outsideIndexes = findOutsideLimits(values, lower, upper)
  const recentOutside = outsideIndexes.filter((index) => index >= values.length - recentWindow)
  if (recentOutside.length > 0) {
    return {
      ...base,
      status: 'signal',
      direction: directionOf(values, recentOutside, centre),
      rule: 'outside-limits',
      signalIndexes: recentOutside,
      outsideIndexes,
    }
  }

  const run = findTrailingRun(values, centre, runLength)
  if (run) {
    return { ...base, status: 'shift', direction: run.direction, rule: 'run', signalIndexes: run.indexes, outsideIndexes }
  }

  const nearLimit = findTrailingNearLimit(values, centre, lower, upper, lowerClamped)
  if (nearLimit) {
    return { ...base, status: 'signal', direction: nearLimit.direction, rule: 'near-limit', signalIndexes: nearLimit.indexes, outsideIndexes }
  }

  return { ...base, status: 'routine', direction: null, rule: null, signalIndexes: [], outsideIndexes }
}
