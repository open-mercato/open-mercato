import { apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import {
  buildUpsertOptimisticLockHeader,
  extractOptimisticLockConflict,
  extractRecordLockConflict,
} from '@open-mercato/ui/backend/utils/optimisticLock'

export function writeRuntimeOverride(
  method: 'PUT' | 'DELETE',
  body: Record<string, unknown>,
  updatedAt: string | null | undefined,
  errorMessage: string,
) {
  return withScopedApiRequestHeaders(buildUpsertOptimisticLockHeader(updatedAt), () =>
    apiCallOrThrow('/api/ai_assistant/settings', {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, { errorMessage }),
  )
}

export function isRuntimeOverrideConflict(error: unknown): boolean {
  return Boolean(extractOptimisticLockConflict(error) || extractRecordLockConflict(error))
}
