export function percentile(sortedValues, fraction) {
  if (!sortedValues.length) return null
  if (sortedValues.length === 1) return sortedValues[0]
  const position = (sortedValues.length - 1) * fraction
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  const weight = position - lower
  return sortedValues[lower] + (sortedValues[upper] - sortedValues[lower]) * weight
}

export const SAMPLE_RULES = { p95MinSamples: 20, p99MinSamples: 100, slowCallMs: 10000, censorFraction: 0.01, defaultTimeoutMs: 60000 }

export function hasEnoughSamples(count, quantile) {
  const minimum = quantile === 'p99' ? SAMPLE_RULES.p99MinSamples : SAMPLE_RULES.p95MinSamples
  return typeof count === 'number' && count >= minimum
}

export function runRtt(run) {
  const samples = [run?.rtt, run?.rttAfter].filter((sample) => sample && Number.isFinite(sample.p50))
  if (!samples.length) return null
  const p95s = samples.map((sample) => sample.p95).filter((value) => Number.isFinite(value))
  return {
    p50: samples.reduce((total, sample) => total + sample.p50, 0) / samples.length,
    p95: p95s.length ? Math.max(...p95s) : null,
  }
}

export const RTT_SHIFT_RULE = { absoluteMs: 3, relative: 0.1 }

export function rttShiftExceeds(left, right) {
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false
  return Math.abs(left - right) > Math.max(RTT_SHIFT_RULE.absoluteMs, RTT_SHIFT_RULE.relative * Math.min(left, right))
}

export function gatedQuantile(row, quantile) {
  if (!row) return null
  const value = row[quantile]
  if (value === null || value === undefined) return null
  if (typeof row.count !== 'number') return value
  return hasEnoughSamples(row.count, quantile) ? value : null
}

export function summarize(values) {
  const sorted = Float64Array.from(values).sort()
  if (!sorted.length) return { count: 0, min: null, avg: null, p50: null, p95: null, p99: null, max: null }
  let total = 0
  for (const value of sorted) total += value
  return {
    count: sorted.length,
    min: sorted[0],
    avg: total / sorted.length,
    p50: percentile(sorted, 0.5),
    p95: hasEnoughSamples(sorted.length, 'p95') ? percentile(sorted, 0.95) : null,
    p99: hasEnoughSamples(sorted.length, 'p99') ? percentile(sorted, 0.99) : null,
    max: sorted[sorted.length - 1],
  }
}

export function countAbove(values, threshold) {
  let count = 0
  for (const value of values) if (value > threshold) count += 1
  return count
}

export function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null
}

export function relativeDelta(current, previous) {
  if (current === null || previous === null || previous === undefined || current === undefined || previous === 0) return null
  return (current - previous) / previous
}

export function round(value, digits = 1) {
  if (value === null || value === undefined || Number.isNaN(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}
