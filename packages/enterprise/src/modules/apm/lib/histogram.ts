export const APM_HISTOGRAM_BOUNDS_SEC = [
  0.005,
  0.01,
  0.025,
  0.05,
  0.1,
  0.15,
  0.2,
  0.25,
  0.3,
  0.4,
  0.5,
  0.75,
  1,
  1.5,
  2,
  3,
  5,
  10,
  30,
  60,
  300,
  Number.POSITIVE_INFINITY,
] as const

export const APM_HISTOGRAM_BUCKET_COUNT = APM_HISTOGRAM_BOUNDS_SEC.length

export function createEmptyHistogram(): number[] {
  return new Array<number>(APM_HISTOGRAM_BUCKET_COUNT).fill(0)
}

export function observeHistogramSeconds(buckets: number[], durationSec: number): void {
  const safeValue = Number.isFinite(durationSec) && durationSec >= 0 ? durationSec : 0
  for (let i = 0; i < APM_HISTOGRAM_BUCKET_COUNT; i += 1) {
    if (safeValue <= APM_HISTOGRAM_BOUNDS_SEC[i]) {
      buckets[i] = (buckets[i] ?? 0) + 1
      return
    }
  }
  buckets[APM_HISTOGRAM_BUCKET_COUNT - 1] = (buckets[APM_HISTOGRAM_BUCKET_COUNT - 1] ?? 0) + 1
}

export function observeHistogramMs(buckets: number[], durationMs: number): void {
  const safeMs = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0
  observeHistogramSeconds(buckets, safeMs / 1000)
}

export function mergeHistograms(target: number[], source: readonly number[]): number[] {
  for (let i = 0; i < APM_HISTOGRAM_BUCKET_COUNT; i += 1) {
    target[i] = (target[i] ?? 0) + (Number.isFinite(source[i]) ? source[i] : 0)
  }
  return target
}

export function normalizeHistogramArray(raw: unknown): number[] {
  const result = createEmptyHistogram()
  if (!Array.isArray(raw)) return result
  const limit = Math.min(raw.length, APM_HISTOGRAM_BUCKET_COUNT)
  for (let i = 0; i < limit; i += 1) {
    const num = Number(raw[i])
    result[i] = Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0
  }
  return result
}

export function sumHistogramCount(buckets: readonly number[]): number {
  let total = 0
  for (let i = 0; i < Math.min(buckets.length, APM_HISTOGRAM_BUCKET_COUNT); i += 1) {
    const count = Number(buckets[i])
    if (Number.isFinite(count) && count > 0) total += count
  }
  return total
}

export type PercentileResult = {
  valueMs: number | null
  sampleCount: number
  lowConfidence: boolean
}

export function computeHistogramPercentileMs(
  buckets: readonly number[],
  quantile: number,
  options?: { minSamples?: number; lowConfidenceBelow?: number },
): PercentileResult {
  const sampleCount = sumHistogramCount(buckets)
  const minSamples = options?.minSamples ?? (quantile >= 0.99 ? 100 : quantile >= 0.95 ? 20 : 1)
  const lowConfidenceBelow = options?.lowConfidenceBelow ?? (quantile >= 0.99 ? 500 : quantile >= 0.95 ? 100 : 0)

  if (sampleCount < minSamples || sampleCount === 0) {
    return {
      valueMs: null,
      sampleCount,
      lowConfidence: sampleCount > 0 && sampleCount < lowConfidenceBelow,
    }
  }

  const targetRank = sampleCount * quantile
  let cumulative = 0
  let lowerBoundSec = 0

  for (let i = 0; i < APM_HISTOGRAM_BUCKET_COUNT; i += 1) {
    const count = Number(buckets[i])
    const safeCount = Number.isFinite(count) && count > 0 ? count : 0
    const upperBoundSec = APM_HISTOGRAM_BOUNDS_SEC[i]
    if (cumulative + safeCount >= targetRank) {
      if (!Number.isFinite(upperBoundSec)) {
        // +Inf bucket: return the highest finite boundary (300s = 300_000 ms)
        const maxFiniteSec = APM_HISTOGRAM_BOUNDS_SEC[APM_HISTOGRAM_BUCKET_COUNT - 2]
        return {
          valueMs: Math.round(maxFiniteSec * 1000 * 10) / 10,
          sampleCount,
          lowConfidence: sampleCount < lowConfidenceBelow,
        }
      }
      const fraction = safeCount > 0 ? Math.min(1, Math.max(0, (targetRank - cumulative) / safeCount)) : 1
      const interpolatedSec = lowerBoundSec + fraction * (upperBoundSec - lowerBoundSec)
      return {
        valueMs: Math.round(interpolatedSec * 1000 * 10) / 10,
        sampleCount,
        lowConfidence: sampleCount < lowConfidenceBelow,
      }
    }
    cumulative += safeCount
    if (Number.isFinite(upperBoundSec)) {
      lowerBoundSec = upperBoundSec
    }
  }

  const maxFiniteSec = APM_HISTOGRAM_BOUNDS_SEC[APM_HISTOGRAM_BUCKET_COUNT - 2]
  return {
    valueMs: Math.round(maxFiniteSec * 1000 * 10) / 10,
    sampleCount,
    lowConfidence: sampleCount < lowConfidenceBelow,
  }
}
