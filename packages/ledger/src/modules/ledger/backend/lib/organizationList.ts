import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

export type OrganizationListPage<T> = {
  ok: boolean
  items: T[]
  total: number
  totalPages: number
  totalIsCapped: boolean
}

type PagedPayload<T> = { items?: T[]; total?: number; totalPages?: number; totalIsCapped?: boolean }

const FULL_PAGE_SIZE = 100
const MAX_PAGES = 50

export async function loadOrganizationListPage<T extends { organizationId?: string }>(
  path: string,
  params: URLSearchParams,
  organizationId: string | null,
  page: number,
  pageSize: number,
): Promise<OrganizationListPage<T>> {
  if (organizationId === null) {
    const query = new URLSearchParams(params)
    query.set('page', String(page))
    query.set('pageSize', String(pageSize))
    const call = await apiCall<PagedPayload<T>>(`${path}?${query.toString()}`)
    if (!call.ok) return { ok: false, items: [], total: 0, totalPages: 1, totalIsCapped: false }
    return {
      ok: true,
      items: Array.isArray(call.result?.items) ? call.result.items : [],
      total: call.result?.total ?? 0,
      totalPages: call.result?.totalPages ?? 1,
      totalIsCapped: call.result?.totalIsCapped === true,
    }
  }
  const rows: T[] = []
  let truncated = true
  for (let current = 1; current <= MAX_PAGES; current += 1) {
    const query = new URLSearchParams(params)
    query.set('page', String(current))
    query.set('pageSize', String(FULL_PAGE_SIZE))
    const call = await apiCall<PagedPayload<T>>(`${path}?${query.toString()}`)
    if (!call.ok) return { ok: false, items: [], total: 0, totalPages: 1, totalIsCapped: false }
    const items = Array.isArray(call.result?.items) ? call.result.items : []
    rows.push(...items.filter((item) => item.organizationId === organizationId))
    if (current >= (call.result?.totalPages ?? 1)) {
      truncated = false
      break
    }
  }
  const start = (page - 1) * pageSize
  return {
    ok: true,
    items: rows.slice(start, start + pageSize),
    total: rows.length,
    totalPages: Math.max(1, Math.ceil(rows.length / pageSize)),
    totalIsCapped: truncated,
  }
}
