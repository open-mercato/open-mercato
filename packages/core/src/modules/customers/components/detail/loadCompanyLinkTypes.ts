import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { normalizeCompanyLinkType, type CompanyLinkTypeOption } from './companyLinkTypes'

export const COMPANY_LINK_TYPES_ENDPOINT = '/api/customers/company-link-types'
export const COMPANY_LINK_TYPES_PAGE_SIZE = 100

type CompanyLinkTypesPage = { items?: unknown[]; totalPages?: number }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Reads every page the server reports, so the callers never work with a silently shortened list. */
export async function loadAllCompanyLinkTypes(options: {
  organizationId?: string | null
  errorMessage: string
}): Promise<CompanyLinkTypeOption[]> {
  const types: CompanyLinkTypeOption[] = []
  for (let page = 1; ; page += 1) {
    const params = new URLSearchParams({ page: String(page), pageSize: String(COMPANY_LINK_TYPES_PAGE_SIZE) })
    if (options.organizationId) params.set('organizationId', options.organizationId)
    const data = await readApiResultOrThrow<CompanyLinkTypesPage>(`${COMPANY_LINK_TYPES_ENDPOINT}?${params.toString()}`, undefined, {
      errorMessage: options.errorMessage,
      fallback: { items: [] },
    })
    const items = Array.isArray(data?.items) ? data.items : []
    types.push(...items.filter(isRecord).map((item) => normalizeCompanyLinkType(item)))
    const totalPages = typeof data?.totalPages === 'number' && Number.isFinite(data.totalPages) ? data.totalPages : 1
    if (items.length === 0 || page >= totalPages) return types
  }
}
