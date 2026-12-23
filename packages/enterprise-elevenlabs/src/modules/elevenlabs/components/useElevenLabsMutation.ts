'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

export type ElevenLabsMutationResult<T> = { ok: boolean; status: number; result: T | null }

/** Guarded POST helper shared by the ElevenLabs widgets and pages. */
export function useElevenLabsMutation(contextId: string) {
  const t = useT()
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId,
    blockedMessage: t('elevenlabs.errors.blocked', 'The change was blocked by validation.'),
  })
  const context = React.useMemo(() => ({ providerKey: 'elevenlabs', retryLastMutation }), [retryLastMutation])

  const post = React.useCallback(
    async <T,>(url: string, body: Record<string, unknown>, payload?: Record<string, unknown>): Promise<ElevenLabsMutationResult<T>> => {
      const response = await runMutation({
        context,
        mutationPayload: { providerKey: 'elevenlabs', ...(payload ?? body) },
        operation: (requestHeaders) =>
          apiCall<T>(url, {
            method: 'POST',
            headers: { ...(requestHeaders ?? {}), 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
      })
      return { ok: response.ok, status: response.status, result: (response.result ?? null) as T | null }
    },
    [context, runMutation],
  )

  return { post }
}
