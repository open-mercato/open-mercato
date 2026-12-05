'use client'

import * as React from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { applyPutawayLockTokenFromConflict } from './putawayQueueOptimisticLock'

type PagedResponse<T> = {
  items: T[]
  total: number
  totalPages: number
}

export function useScopedTaskPost(queryKeyRoot: string) {
  const t = useT()
  const queryClient = useQueryClient()
  const lockTokensRef = React.useRef<Record<string, string>>({})
  const [lockOverrides, setLockOverrides] = React.useState<Record<string, string>>({})
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: queryKeyRoot,
  })
  const mutationContext = React.useMemo(
    () => ({ retryLastMutation }),
    [retryLastMutation],
  )

  const applyLockTokenFromConflict = React.useCallback(
    (taskId: string, status: number, body: unknown) => {
      const refreshed = applyPutawayLockTokenFromConflict(lockTokensRef.current, taskId, {
        status,
        body,
      })
      if (!refreshed) return
      setLockOverrides((prev) => ({ ...prev, [taskId]: refreshed }))
      queryClient.setQueriesData<PagedResponse<{ id: string; updated_at?: string | null }>>(
        { queryKey: [queryKeyRoot] },
        (previous) => {
          if (!previous?.items) return previous
          return {
            ...previous,
            items: previous.items.map((row) =>
              row.id === taskId ? { ...row, updated_at: refreshed } : row,
            ),
          }
        },
      )
    },
    [queryClient, queryKeyRoot],
  )

  const post = React.useCallback(
    async (
      taskId: string,
      path: string,
      body: Record<string, unknown>,
      updatedAt: string | null | undefined,
      errorMessage: string,
    ): Promise<'ok' | 'conflict'> => {
      if (typeof updatedAt === 'string' && updatedAt.trim()) {
        lockTokensRef.current[taskId] = updatedAt.trim()
      }
      let conflictHandled = false
      await runMutation({
        operation: async () => {
          const call = await apiCall<{ ok?: boolean }>(path, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...buildOptimisticLockHeader(lockTokensRef.current[taskId]),
            },
            body: JSON.stringify(body),
          })
          if (!call.ok) {
            const refreshLockFromConflict = () => {
              applyLockTokenFromConflict(taskId, call.status, call.result)
              void queryClient.invalidateQueries({ queryKey: [queryKeyRoot] })
            }
            if (
              surfaceRecordConflict({ status: call.status, body: call.result }, t, {
                onRefresh: refreshLockFromConflict,
              })
            ) {
              refreshLockFromConflict()
              conflictHandled = true
              return {}
            }
            await raiseCrudError(call.response, errorMessage)
          }
          return call.result ?? {}
        },
        context: mutationContext,
        mutationPayload: body,
      })
      if (conflictHandled) return 'conflict'
      await queryClient.invalidateQueries({ queryKey: [queryKeyRoot] })
      return 'ok'
    },
    [applyLockTokenFromConflict, mutationContext, queryClient, queryKeyRoot, runMutation, t],
  )

  const resolveUpdatedAt = React.useCallback(
    (taskId: string, updatedAt: string | null | undefined) => lockOverrides[taskId] ?? updatedAt ?? null,
    [lockOverrides],
  )

  return { post, resolveUpdatedAt }
}
