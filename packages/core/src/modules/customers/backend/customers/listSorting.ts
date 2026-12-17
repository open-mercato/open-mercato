import type { SortingState } from '@tanstack/react-table'

const CUSTOMER_LIST_SORT_FIELDS: Record<string, string> = {
  name: 'name',
  email: 'primaryEmail',
  status: 'status',
  lifecycleStage: 'lifecycleStage',
  source: 'source',
  nextInteractionAt: 'nextInteractionAt',
  createdAt: 'createdAt',
}

const CUSTOMER_LIST_SORT_FIELD_TO_COLUMN: Record<string, string> = {
  name: 'name',
  displayName: 'name',
  display_name: 'name',
  email: 'email',
  primaryEmail: 'email',
  primary_email: 'email',
  status: 'status',
  lifecycleStage: 'lifecycleStage',
  lifecycle_stage: 'lifecycleStage',
  source: 'source',
  nextInteractionAt: 'nextInteractionAt',
  next_interaction_at: 'nextInteractionAt',
  createdAt: 'createdAt',
  created_at: 'createdAt',
}

const CUSTOM_FIELD_SORT_KEY_PATTERN = /^[a-zA-Z0-9_-]+$/
const MAX_CUSTOMER_LIST_PAGE = 100_000

export function resolveCustomerListSortField(columnId: string): string | null {
  const normalized = columnId.trim()
  if (!normalized) return null
  if (normalized.startsWith('cf:')) {
    const key = normalized.slice(3)
    return CUSTOM_FIELD_SORT_KEY_PATTERN.test(key) ? `cf:${key}` : null
  }
  if (normalized.startsWith('cf_')) {
    const key = normalized.slice(3)
    return CUSTOM_FIELD_SORT_KEY_PATTERN.test(key) ? `cf:${key}` : null
  }
  return CUSTOMER_LIST_SORT_FIELDS[normalized] ?? null
}

export function isCustomerListColumnSortable(columnId: string): boolean {
  return resolveCustomerListSortField(columnId) !== null
}

export function applyCustomerListColumnSorting<
  TColumn extends { id?: string; accessorKey?: unknown; enableSorting?: boolean },
>(columns: TColumn[]): TColumn[] {
  return columns.map((column) => {
    if (column.enableSorting === false) return column
    const rawId = typeof column.id === 'string' && column.id.trim().length > 0
      ? column.id
      : 'accessorKey' in column && typeof column.accessorKey === 'string'
        ? column.accessorKey
        : ''
    return {
      ...column,
      enableSorting: isCustomerListColumnSortable(rawId),
    }
  })
}

export function parseCustomerListSortParams(
  searchParams: { get(name: string): string | null } | null | undefined,
): SortingState {
  if (!searchParams) return []
  const rawField = searchParams.get('sortField')?.trim() ?? ''
  if (!rawField) return []
  const rawDir = searchParams.get('sortDir')?.trim()
  if (rawDir !== undefined && rawDir !== null && rawDir !== '' && rawDir !== 'asc' && rawDir !== 'desc') {
    return []
  }
  let columnId = CUSTOMER_LIST_SORT_FIELD_TO_COLUMN[rawField] ?? null
  if (!columnId && (rawField.startsWith('cf:') || rawField.startsWith('cf_'))) {
    const key = rawField.slice(3)
    if (CUSTOM_FIELD_SORT_KEY_PATTERN.test(key)) {
      columnId = `cf_${key}`
    }
  }
  if (!columnId) return []
  return [{ id: columnId, desc: rawDir === 'desc' }]
}

export function parseCustomerListPageParam(
  searchParams: { get(name: string): string | null } | null | undefined,
): number {
  if (!searchParams) return 1
  const rawPage = searchParams.get('page')?.trim() ?? ''
  if (!/^[1-9]\d*$/.test(rawPage)) return 1
  const parsed = Number.parseInt(rawPage, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_CUSTOMER_LIST_PAGE) return 1
  return parsed
}

export function appendCustomerListSortParams(params: URLSearchParams, sorting: SortingState): void {
  const activeSort = sorting[0]
  if (!activeSort) return
  const sortField = resolveCustomerListSortField(activeSort.id)
  if (!sortField) return
  params.set('sortField', sortField)
  params.set('sortDir', activeSort.desc ? 'desc' : 'asc')
}
