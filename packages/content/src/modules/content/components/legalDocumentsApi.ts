import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import type { LegalDocumentLocalesMap } from '../data/entities'

export type LegalDocumentRow = {
  id: string
  kind: string
  version: number
  status: 'draft' | 'published'
  contentHash: string | null
  effectiveAt: string | null
  publishedAt: string | null
  updatedAt: string
}

export type LegalDocumentDetail = LegalDocumentRow & {
  locales: LegalDocumentLocalesMap
  publishedLocales: LegalDocumentLocalesMap | null
}

export type LegalDocumentsListResponse = {
  items: LegalDocumentRow[]
  total: number
  totalIsCapped?: boolean
  page: number
  pageSize: number
  totalPages: number
  isInstanceScope?: boolean
  canManagePublicAccess?: boolean
}

export function publishLegalDocumentRequest(params: {
  id: string
  updatedAt: string
  effectiveAt?: string
  isInstanceScope?: boolean
}) {
  return withScopedApiRequestHeaders(buildOptimisticLockHeader(params.updatedAt), () =>
    apiCall<{ ok?: boolean; error?: string }>(`/api/content/legal-documents/${params.id}/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedUpdatedAt: params.updatedAt,
        ...(params.effectiveAt ? { effectiveAt: params.effectiveAt } : {}),
        ...(params.isInstanceScope ? { scope: 'instance' } : {}),
      }),
    }),
  )
}

export function createNewVersionFromDocumentRequest(params: {
  kind: string
  sourceDocumentId: string
  isInstanceScope?: boolean
}) {
  return apiCall<{ id?: string; version?: number; error?: string }>('/api/content/legal-documents', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: params.kind,
      sourceDocumentId: params.sourceDocumentId,
      ...(params.isInstanceScope ? { scope: 'instance' } : {}),
    }),
  })
}

export function deleteLegalDocumentRequest(params: {
  id: string
  updatedAt: string
  isInstanceScope?: boolean
}) {
  const url = `/api/content/legal-documents?id=${encodeURIComponent(params.id)}${params.isInstanceScope ? '&scope=instance' : ''}`
  return withScopedApiRequestHeaders(buildOptimisticLockHeader(params.updatedAt), () =>
    apiCall<{ ok?: boolean; error?: string }>(url, { method: 'DELETE' }),
  )
}
