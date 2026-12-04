export type DateGranularity = 'day' | 'week' | 'month' | 'quarter' | 'year'

const validGranularities: readonly DateGranularity[] = ['day', 'week', 'month', 'quarter', 'year']

export function isValidGranularity(value: unknown): value is DateGranularity {
  return typeof value === 'string' && validGranularities.includes(value as DateGranularity)
}
