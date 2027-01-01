import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'

type Page<T> = { items?: T[]; total?: number; totalPages?: number }

// Never publish a partial schedule. A weekly replacement includes every day,
// including weeks whose source rules appeared on a later page.
export async function loadAvailability<T extends { id: string }>(
  subjectType: string,
  subjectId: string,
  errorMessage: string,
): Promise<T[]> {
  const params = new URLSearchParams({ pageSize: '100', subjectType, subjectIds: subjectId })
  const items = new Map<string, T>()
  for (let page = 1; ; page += 1) {
    params.set('page', String(page))
    const { result } = await apiCallOrThrow<Page<T>>('/api/planner/availability?' + params, undefined, { errorMessage })
    if (!Array.isArray(result?.items)) throw new Error(errorMessage)
    for (const row of result.items) {
      if (!row.id || items.has(row.id)) throw new Error(errorMessage)
      items.set(row.id, row)
    }
    const lastPage = typeof result.totalPages === 'number' ? page >= result.totalPages
      : typeof result.total === 'number' ? items.size >= result.total : result.items.length < 100
    if (lastPage) {
      if (typeof result.total === 'number' && items.size !== result.total) throw new Error(errorMessage)
      return Array.from(items.values())
    }
    if (!result.items.length) throw new Error(errorMessage)
  }
}
