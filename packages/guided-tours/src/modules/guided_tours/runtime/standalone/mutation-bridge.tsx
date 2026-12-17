"use client"

import * as React from 'react'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { STANDALONE_MUTATION_CONTEXT_ID, type GuardedRunMutation } from './persistence'

export type StandaloneMutationBridgeProps = {
  onReady: (runMutation: GuardedRunMutation | null) => void
}

export function StandaloneMutationBridge({ onReady }: StandaloneMutationBridgeProps) {
  const { runMutation, retryLastMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: STANDALONE_MUTATION_CONTEXT_ID,
  })

  React.useEffect(() => {
    const run: GuardedRunMutation = (input) =>
      runMutation({ ...input, context: { ...input.context, retryLastMutation } })
    onReady(run)
    return () => onReady(null)
  }, [onReady, retryLastMutation, runMutation])

  return null
}
