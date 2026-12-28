import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

const pageSize = 100
type Page<T> = { items: T[]; totalPages?: number; totalIsCapped?: boolean }

async function loadPage<T>(path: string, params: URLSearchParams, signal?: AbortSignal): Promise<Page<T>> {
  params.set('pageSize', String(pageSize))
  const call = await apiCall<Page<T>>(`/api/eudr/${path}?${params}`, {
    signal,
    headers: { 'x-om-forbidden-redirect': '0', 'x-om-unauthorized-redirect': '0' },
  })
  if (!call.ok || !Array.isArray(call.result?.items)) throw new Error('Failed to load linked records')
  return call.result
}

export async function loadStatementEvidence<T>(statementId: string, signal?: AbortSignal): Promise<T[]> {
  const rows: T[] = []
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ statementId, sortField: 'id', sortDir: 'asc', page: String(page) })
    const result = await loadPage<T>('evidence-submissions', params, signal)
    rows.push(...result.items)
    if (result.totalIsCapped ? result.items.length < pageSize : page >= (result.totalPages ?? 1)) return rows
    if (!result.items.length) throw new Error('Incomplete statement evidence page')
  }
}

export async function loadLinkedRecords<T>(
  path: 'plots' | 'product-mappings', ids: string[], signal?: AbortSignal,
): Promise<T[]> {
  const unique = [...new Set(ids)]
  const rows: T[] = []
  for (let i = 0; i < unique.length; i += pageSize) {
    const params = new URLSearchParams({ ids: unique.slice(i, i + pageSize).join(',') })
    const result = await loadPage<T>(path, params, signal)
    rows.push(...result.items)
  }
  return rows
}
