import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'

export const CURRENT_ORGANIZATION_CONNECTIONS_URL = '/api/calendar_sync/connections?scope=organization'

export function requestConnectionSync(
  connection: { id: string; updatedAt: string },
  mode: 'incremental' | 'full',
  requestHeaders?: Readonly<Record<string, string>>,
) {
  return apiCallOrThrow('/api/calendar_sync/connections/run', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...requestHeaders,
      ...buildOptimisticLockHeader(connection.updatedAt),
    },
    body: JSON.stringify({ id: connection.id, mode }),
  }, { inheritScopedHeaders: false })
}
