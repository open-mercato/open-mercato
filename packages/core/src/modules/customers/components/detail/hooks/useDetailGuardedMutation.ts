"use client"

import * as React from 'react'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('customers').child({ component: 'useDetailGuardedMutation' })
const warnedComponents = new Set<string>()

export type DetailGuardedMutationRunner = <T,>(
  operation: () => Promise<T>,
  mutationPayload?: Record<string, unknown>,
  onSuccess?: () => void | Promise<void>,
) => Promise<T>

type UseDetailGuardedMutationOptions = {
  runGuardedMutation?: DetailGuardedMutationRunner
  componentName: string
  contextId: string
  resourceKind: string
  resourceId?: string | null
}

/**
 * Compatibility bridge for exported CRM detail components whose `runGuardedMutation`
 * prop remains optional during deprecation (earliest-removal=0.14.0).
 *
 * When a caller passes `runGuardedMutation`, this hook delegates directly and keeps
 * the fallback `useGuardedMutation` disabled. When omitted by a legacy consumer,
 * every write still executes through an internal `useGuardedMutation` instance so
 * global mutation guards and conflict handling are never bypassed.
 */
export function useDetailGuardedMutation({
  runGuardedMutation,
  componentName,
  contextId,
  resourceKind,
  resourceId,
}: UseDetailGuardedMutationOptions): DetailGuardedMutationRunner {
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId?: string
    retryLastMutation?: () => Promise<boolean>
  }>({
    contextId,
    enabled: !runGuardedMutation,
  })

  React.useEffect(() => {
    if (runGuardedMutation || warnedComponents.has(componentName)) return
    warnedComponents.add(componentName)
    logger.warn(
      `${componentName} rendered without runGuardedMutation; using internal useGuardedMutation compatibility bridge. Pass runGuardedMutation from the parent detail page (earliest-removal=0.14.0).`,
      { componentName, contextId, resourceKind },
    )
  }, [componentName, contextId, resourceKind, runGuardedMutation])

  const fallbackRunner = React.useCallback<DetailGuardedMutationRunner>(
    async <T,>(operation: () => Promise<T>, mutationPayload?: Record<string, unknown>, onSuccess?: () => void | Promise<void>): Promise<T> => {
      const resolvedResourceId =
        (typeof resourceId === 'string' && resourceId.length > 0 ? resourceId : undefined) ??
        (typeof mutationPayload?.id === 'string' ? mutationPayload.id : undefined) ??
        (typeof mutationPayload?.entityId === 'string' ? mutationPayload.entityId : undefined)
      return runMutation({
        operation,
        context: {
          formId: contextId,
          resourceKind,
          ...(resolvedResourceId ? { resourceId: resolvedResourceId } : {}),
          retryLastMutation,
        },
        mutationPayload,
        onSuccess,
      })
    },
    [contextId, resourceId, resourceKind, retryLastMutation, runMutation],
  )

  return runGuardedMutation ?? fallbackRunner
}
