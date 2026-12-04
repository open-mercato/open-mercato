import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import {
  CONTACT_IMPORTS_PATH,
  CONTACTS_LIST_PATH,
  CONTACTS_PAGE_SIZE,
  CONTACTS_STATUS_PATH,
  type ApiErrorBody,
  type ContactsImportStatus,
  type ContactsImportSummary,
  type ContactsPageResponse,
  type ImportRecord,
  type ImportRequestItem,
  type ImportStatus,
} from './types'

export class ContactsImportApiError extends Error {
  readonly status: number
  readonly code: string | null
  readonly body: ApiErrorBody

  constructor(status: number, body: ApiErrorBody | null) {
    super(body?.error ?? `[internal] Request failed (${status})`)
    this.name = 'ContactsImportApiError'
    this.status = status
    this.body = body ?? {}
    this.code = typeof body?.code === 'string' ? body.code : null
  }
}

export function isContactsImportApiError(error: unknown): error is ContactsImportApiError {
  return error instanceof ContactsImportApiError
}

function retryAfterHeaderMs(response: Response | undefined): number | null {
  const raw = response?.headers?.get?.('Retry-After')
  if (!raw) return null
  const seconds = Number(raw)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const call = await apiCall<T | ApiErrorBody>(path, init)
  if (!call.ok || call.result == null) {
    const body = (call.result as ApiErrorBody | null) ?? null
    const headerRetryMs = retryAfterHeaderMs(call.response)
    const withRetry = headerRetryMs !== null && typeof body?.retryAfterMs !== 'number'
      ? { ...(body ?? {}), retryAfterMs: headerRetryMs }
      : body
    throw new ContactsImportApiError(call.status, withRetry)
  }
  return call.result as T
}

export function fetchContactsStatus(): Promise<ContactsImportStatus> {
  return requestJson<ContactsImportStatus>(CONTACTS_STATUS_PATH)
}

export function fetchContactsSummary(): Promise<ContactsImportSummary> {
  return requestJson<ContactsImportSummary>(`${CONTACTS_STATUS_PATH}?summary=1`)
}

export function buildContactsUrl(cursor: string | null, pageSize: number = CONTACTS_PAGE_SIZE): string {
  const params = new URLSearchParams({ pageSize: String(pageSize) })
  if (cursor) params.set('cursor', cursor)
  return `${CONTACTS_LIST_PATH}?${params.toString()}`
}

export async function fetchContactsPage(cursor: string | null): Promise<ContactsPageResponse> {
  const payload = await requestJson<Partial<ContactsPageResponse>>(buildContactsUrl(cursor))
  return {
    items: Array.isArray(payload.items) ? payload.items : [],
    pageSize: typeof payload.pageSize === 'number' ? payload.pageSize : CONTACTS_PAGE_SIZE,
    hasMore: payload.hasMore === true,
    nextCursor: typeof payload.nextCursor === 'string' ? payload.nextCursor : null,
  }
}

export function importRecordPath(importId: string): string {
  return `${CONTACT_IMPORTS_PATH}/${encodeURIComponent(importId)}`
}

export async function fetchImportRecord(importId: string): Promise<ImportRecord> {
  const payload = await requestJson<Partial<ImportRecord> & { id: string }>(importRecordPath(importId))
  const status: ImportStatus = payload.status ?? 'queued'
  return {
    id: payload.id,
    status,
    effectiveStatus: payload.effectiveStatus ?? status,
    itemCount: payload.itemCount ?? 0,
    createdCount: payload.createdCount ?? 0,
    skippedCount: payload.skippedCount ?? 0,
    failedCount: payload.failedCount ?? 0,
    errorCode: payload.errorCode ?? null,
    effectiveErrorCode: payload.effectiveErrorCode !== undefined ? payload.effectiveErrorCode : payload.errorCode ?? null,
    progressJobId: payload.progressJobId ?? null,
    createdAt: payload.createdAt ?? null,
    updatedAt: payload.updatedAt ?? null,
    completedAt: payload.completedAt ?? null,
    recheckAfterMs: typeof payload.recheckAfterMs === 'number' ? payload.recheckAfterMs : null,
    results: Array.isArray(payload.results) ? payload.results : [],
  }
}

export function startContactsImport(items: ImportRequestItem[]): Promise<{ importId: string; progressJobId: string | null }> {
  return requestJson<{ importId: string; progressJobId: string | null }>(CONTACT_IMPORTS_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items }),
  })
}

export function cancelContactsImport(importId: string): Promise<{ id: string; status: ImportStatus; effectiveStatus: ImportStatus }> {
  return requestJson<{ id: string; status: ImportStatus; effectiveStatus: ImportStatus }>(importRecordPath(importId), {
    // optimistic-lock-exempt: cancels a background import job (a job-state transition on a non-editable job record, not a collaborative edit)
    method: 'DELETE',
  })
}
