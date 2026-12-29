'use client'

import * as React from 'react'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import type { ApiCallResult } from '@open-mercato/ui/backend/utils/apiCall'
import { extractOptimisticLockConflict, extractRecordLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

type LegalMutationOptions<TResponse extends { error?: string }> = {
  operation: () => Promise<ApiCallResult<TResponse>>
  entityId: string
  recordId?: string
  mutationPayload: Record<string, unknown>
  errorMessage: string
  onConflict?: () => Promise<void>
  onSuccess: (result: TResponse | null) => void | Promise<void>
  setPending?: (pending: boolean) => void
}

export function useLegalDocumentMutation(formId: string) {
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: formId })
  const latestAction = React.useRef<symbol | null>(null)
  React.useEffect(() => () => { latestAction.current = null }, [formId])

  return React.useCallback(async <TResponse extends { error?: string },>({
    operation,
    entityId,
    recordId,
    mutationPayload,
    errorMessage,
    onConflict,
    onSuccess,
    setPending,
  }: LegalMutationOptions<TResponse>) => {
    let result: TResponse | null = null
    const action = Symbol()
    latestAction.current = action
    setPending?.(true)
    try {
      await runMutation({
        operation: async () => {
          const response = await operation()
          if (!response.ok) {
            const message = response.result?.error
            throw new CrudHttpError(response.status, {
              ...response.result,
              error: typeof message === 'string' && message ? message : errorMessage,
            })
          }
          result = response.result
        },
        context: { formId, entityId, recordId, retryLastMutation },
        mutationPayload,
        isCurrent: () => latestAction.current === action,
        onSuccess: async () => {
          if (latestAction.current !== action) return
          latestAction.current = null
          await onSuccess(result)
        },
      })
    } catch (error) {
      if (extractOptimisticLockConflict(error) || extractRecordLockConflict(error)) {
        await onConflict?.()
      } else if (!(error instanceof Error && error.name === 'AbortError')) {
        flash(error instanceof Error && error.message && !error.message.startsWith('[internal]') ? error.message : errorMessage, 'error')
      }
    } finally {
      setPending?.(false)
    }
  }, [formId, retryLastMutation, runMutation])
}
