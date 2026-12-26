"use client"

import { useCallback } from 'react'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'

type ScheduleMutation = {
  id: string
  onSuccess: () => void | Promise<void>
} & (
  | { method: 'POST' }
  | { method: 'DELETE'; updatedAt: string | null }
  | { method: 'PUT'; updatedAt: string | null; isEnabled: boolean }
)

export function useScheduleMutation() {
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'scheduler.jobs' })
  return useCallback((input: ScheduleMutation) => {
    const { id, method, onSuccess } = input
    const mutationPayload = method === 'PUT' ? { id, isEnabled: input.isEnabled } : { id }
    const headers = method === 'POST' ? {} : buildOptimisticLockHeader(input.updatedAt)
    const endpoint = method === 'POST' ? '/api/scheduler/trigger' : '/api/scheduler/jobs'
    return runMutation({
      context: { recordId: id, entityId: 'scheduler:scheduled_job', retryLastMutation },
      headerMode: 'request-local',
      mutationPayload,
      operation: (requestHeaders) => apiCallOrThrow(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json', ...requestHeaders, ...headers },
        body: JSON.stringify(mutationPayload),
      }),
      onSuccess,
    })
  }, [runMutation, retryLastMutation])
}
