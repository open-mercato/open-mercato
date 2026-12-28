export const DEFAULT_CRUD_PAGE_SIZE = 100
export const DEFAULT_PAGINATION_MAX_PAGES = 20

export type PaginatedPageResult<T> = {
  items: T[]
  pageSize?: number | null
  totalPages?: number | null
  totalIsCapped?: boolean | null
}

export type CollectPaginatedPagesOptions = {
  pageSize?: number
  maxPages?: number
}

export type CollectedPages<T> = {
  items: T[]
  pagesLoaded: number
  truncated: boolean
  complete: boolean
}

/**
 * Collects all pages from a page-number CRUD list API while handling
 * `totalIsCapped` (where `totalPages` is only a lower bound) and effective
 * server-side pageSize clamping (for example when a caller asks for 200 and
 * the server clamps to 100).
 *
 * Termination rules:
 * - Empty page (`items.length === 0`): complete.
 * - Uncapped response with known `totalPages` (`!totalIsCapped && totalPages !== null`):
 *   walks up to the first uncapped response's `totalPages` (bounded by `maxPages`).
 * - Capped (`totalIsCapped === true`) or unknown-total (`totalPages === null`) response:
 *   continues on full pages (`items.length >= effectivePageSize`) and stops on a short page.
 * - Reached `maxPages` before completion is established: incomplete (`truncated: true, complete: false`).
 *
 * Errors thrown by `fetchPage` propagate so callers never treat an unreadable
 * later page as a complete dataset.
 */
export async function collectPaginatedPages<T>(
  fetchPage: (page: number) => Promise<PaginatedPageResult<T>>,
  options: CollectPaginatedPagesOptions = {},
): Promise<CollectedPages<T>> {
  const requestedPageSize =
    typeof options.pageSize === 'number' && Number.isFinite(options.pageSize) && options.pageSize > 0
      ? Math.floor(options.pageSize)
      : DEFAULT_CRUD_PAGE_SIZE
  const maxPages =
    typeof options.maxPages === 'number' && Number.isFinite(options.maxPages) && options.maxPages > 0
      ? Math.floor(options.maxPages)
      : DEFAULT_PAGINATION_MAX_PAGES

  const items: T[] = []
  let pagesLoaded = 0
  let boundedTotalPages: number | null = null

  for (let page = 1; page <= maxPages; page += 1) {
    const result = await fetchPage(page)
    pagesLoaded = page
    const pageItems = Array.isArray(result.items) ? result.items : []
    items.push(...pageItems)

    if (pageItems.length === 0) {
      return { items, pagesLoaded, truncated: false, complete: true }
    }

    const effectivePageSize =
      typeof result.pageSize === 'number' && Number.isFinite(result.pageSize) && result.pageSize > 0
        ? Math.floor(result.pageSize)
        : requestedPageSize

    const totalIsCapped = result.totalIsCapped === true
    const reportedTotalPages =
      typeof result.totalPages === 'number' && Number.isFinite(result.totalPages)
        ? Math.max(0, Math.floor(result.totalPages))
        : null

    if (!totalIsCapped && reportedTotalPages !== null) {
      if (boundedTotalPages === null) {
        boundedTotalPages = reportedTotalPages
      }
      if (page >= boundedTotalPages) {
        return { items, pagesLoaded, truncated: false, complete: true }
      }
      continue
    }

    if (pageItems.length < effectivePageSize) {
      return { items, pagesLoaded, truncated: false, complete: true }
    }
  }

  return { items, pagesLoaded, truncated: true, complete: false }
}
