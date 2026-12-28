import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { readScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

type Translate = (key: string, fallback?: string) => string

export function salesDocumentMutationVersion(
  document: { kind: 'order' | 'quote'; id: string | null; updatedAt?: string | null },
  t: Translate,
): string | null | undefined {
  const headers = readScopedApiRequestHeaders()
  if (
    !document.id
    || headers['x-om-record-lock-resolution'] !== 'accept_mine'
    || headers['x-om-record-lock-kind'] !== `sales.${document.kind}`
    || headers['x-om-record-lock-resource-id'] !== document.id
  ) return document.updatedAt

  const reviewedUpdatedAt = headers[OPTIMISTIC_LOCK_HEADER_NAME]
  if (!headers['x-om-record-lock-conflict-id'] || !reviewedUpdatedAt || !Number.isFinite(Date.parse(reviewedUpdatedAt))) {
    throw createCrudFormError(t(
      'record_locks.conflict.refresh_required',
      'Could not confirm conflict details. Save again to refresh conflict data.',
    ))
  }
  return reviewedUpdatedAt
}

export function rowOptimisticVersion(row: { updatedAt?: string | null } | null | undefined): string | undefined {
  const value = row?.updatedAt
  return typeof value === 'string' && value.length ? value : undefined
}

/**
 * Read a row's `updated_at` / `updatedAt` version from an untyped API record
 * without `any`. Returns `null` when neither key holds a non-empty string.
 */
export function readRowUpdatedAt(source: unknown): string | null {
  if (!source || typeof source !== 'object') return null
  const record = source as Record<string, unknown>
  const snake = record.updated_at
  if (typeof snake === 'string' && snake.length) return snake
  const camel = record.updatedAt
  if (typeof camel === 'string' && camel.length) return camel
  return null
}

export function handleSectionMutationError(
  err: unknown,
  t: Translate,
  refresh: () => void,
  options?: { eagerRefresh?: boolean },
): boolean {
  if (surfaceRecordConflict(err, t, { onRefresh: refresh })) {
    if (options?.eagerRefresh !== false) {
      refresh()
    }
    return true
  }
  return false
}
