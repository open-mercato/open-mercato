export const PICK_TASK_STATUSES = new Set(['open', 'in_progress', 'done', 'short', 'cancelled'])
export const PACKING_TASK_STATUSES = new Set(['open', 'in_progress', 'done', 'shipped'])

export function buildListedStatusFilter<T extends string>(
  statusQuery: string | undefined,
  allowed: ReadonlySet<T>,
): { $eq: T } | { $in: T[] } | undefined {
  if (typeof statusQuery !== 'string' || statusQuery.trim().length === 0) return undefined
  const statuses = [
    ...new Set(
      statusQuery
        .split(',')
        .map((value) => value.trim())
        .filter((value): value is T => allowed.has(value as T)),
    ),
  ]
  if (statuses.length === 0) return undefined
  if (statuses.length === 1) return { $eq: statuses[0]! }
  return { $in: statuses }
}
