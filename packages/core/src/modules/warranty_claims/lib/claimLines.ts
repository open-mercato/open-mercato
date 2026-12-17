import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { collectPaginatedPages } from '@open-mercato/shared/lib/crud/pagination'

type ClaimLinesPage = {
  items?: unknown[]
  pageSize?: number
  totalPages?: number
  totalIsCapped?: boolean
}

export const CLAIM_LINES_PAGE_SIZE = 100
export const CLAIM_LINES_MAX_PAGES = 50

export async function loadClaimLines(
  claimId: string,
  errorMessage: string,
  options: { maxPages?: number } = {},
): Promise<{ items: unknown[]; truncated?: boolean }> {
  const readPage = async (page: number) => {
    const payload = await readApiResultOrThrow<ClaimLinesPage>(
      `/api/warranty_claims/lines?claimId=${encodeURIComponent(claimId)}&page=${page}&pageSize=${CLAIM_LINES_PAGE_SIZE}&sortField=lineNo&sortDir=asc`,
      undefined,
      { fallback: { items: [] }, errorMessage },
    )
    return {
      items: Array.isArray(payload.items) ? payload.items : [],
      pageSize: typeof payload.pageSize === 'number' ? payload.pageSize : null,
      totalPages: typeof payload.totalPages === 'number' ? payload.totalPages : null,
      totalIsCapped: payload.totalIsCapped === true,
    }
  }
  const collected = await collectPaginatedPages(readPage, {
    pageSize: CLAIM_LINES_PAGE_SIZE,
    maxPages: options.maxPages ?? CLAIM_LINES_MAX_PAGES,
  })
  return collected.truncated ? { items: collected.items, truncated: true } : { items: collected.items }
}
