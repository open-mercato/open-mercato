export function parseBucketDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value !== 'string') return null
  const calendarDay = /^(\d{4}-\d{2}-\d{2})(?:$|[T ]\d{2}:)/.exec(value)
  const date = new Date(calendarDay ? calendarDay[1] + 'T00:00:00Z' : value)
  return Number.isNaN(date.getTime()) ? null : date
}
