'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { raiseCrudError } from '@open-mercato/ui/backend/utils/serverErrors'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useOptionalSudoChallenge } from './useSudoChallenge'

export function useMfaMutation(contextId = 'security-mfa-self-management') {
  const t = useT()
  const sudo = useOptionalSudoChallenge()
  const { runMutation, retryLastMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  return React.useCallback(async <T,>(url: string, init: RequestInit, mutationPayload?: Record<string, unknown>): Promise<T> => {
    return runMutation({
      context: { ...mutationPayload, retryLastMutation },
      mutationPayload,
      operation: async () => {
        if (!sudo) {
          return readApiResultOrThrow<T>(url, init)
        }
        const requestHeaders = new Headers(init.headers)
        requestHeaders.set('x-om-forbidden-redirect', '0')
        const response = await apiCall<T & { error?: string }>(url, { ...init, headers: requestHeaders })
        if (response.status === 403 && response.result?.error === 'sudo_required') {
          const token = await sudo.requireSudo('security.mfa.self.manage')
          if (!token) throw new Error(t('security.admin.sudo.flash.cancelled'))
          const headers = new Headers(init.headers)
          headers.set('x-sudo-token', token)
          return readApiResultOrThrow<T>(url, { ...init, headers })
        }
        if (!response.ok) await raiseCrudError(response.response)
        if (response.result == null) throw new Error('[internal] Missing MFA mutation response')
        return response.result
      },
    })
  }, [retryLastMutation, runMutation, sudo, t])
}
