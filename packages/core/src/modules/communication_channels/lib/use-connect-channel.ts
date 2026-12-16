'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

type InitiateResponse = { authorizeUrl?: string; error?: string; code?: string }

/**
 * Shared OAuth "connect" flow for email channel provider widgets (Gmail and
 * other OAuth providers). Wraps the guarded-mutation contract + `/oauth/<provider>/initiate`
 * call + redirect, so each provider widget only supplies its own button chrome.
 */
export function useConnectChannel(options: {
  providerKey: string
  returnUrl?: string
  reconnectChannelId?: string | null
  loginHint?: string | null
  onNotConfigured?: () => void
}): { connect: () => Promise<void>; pending: boolean } {
  const { providerKey, reconnectChannelId, loginHint, onNotConfigured } = options
  const returnUrl = options.returnUrl ?? '/backend/profile/communication-channels'
  const t = useT()
  const [pending, setPending] = React.useState(false)
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: `channel-${providerKey}-connect`,
    blockedMessage: t('communication_channels.profile.connect.blocked', 'Connection blocked by validation'),
  })
  const mutationContext = React.useMemo(
    () => ({ providerKey, retryLastMutation }),
    [providerKey, retryLastMutation],
  )

  const connect = React.useCallback(async () => {
    if (pending) return
    setPending(true)
    try {
      const payload: Record<string, string> = { returnUrl }
      if (reconnectChannelId) payload.reconnectChannelId = reconnectChannelId
      if (typeof loginHint === 'string') {
        const trimmedHint = loginHint.trim()
        if (trimmedHint.length > 0 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedHint)) {
          payload.loginHint = trimmedHint
        }
      }
      const response = await runMutation({
        context: mutationContext,
        mutationPayload: { providerKey, ...(reconnectChannelId ? { reconnectChannelId } : {}) },
        operation: () =>
          apiCall<InitiateResponse>(`/api/communication_channels/oauth/${providerKey}/initiate`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          }),
      })
      const body = response.result as InitiateResponse | undefined
      if (!response.ok || !body?.authorizeUrl) {
        if (body?.code === 'missing_secret') {
          flash(
            t(
              'communication_channels.profile.connect.notAvailable',
              'Mailbox connection is not available. Ask an administrator to configure the OAuth state key.',
            ),
            'error',
          )
          return
        }
        if (body?.code === 'oauth_client_not_configured') {
          if (onNotConfigured) {
            onNotConfigured()
            return
          }
          flash(
            t(
              'communication_channels.profile.connect.notConfigured',
              'This provider is not configured yet. Ask an administrator to add the OAuth Client ID and Secret under Integrations before connecting a mailbox.',
            ),
            'error',
          )
          return
        }
        const message = {
          organization_mismatch: t('communication_channels.profile.connect.organizationMismatch'),
          missing_required_feature: t('communication_channels.profile.connect.permissionDenied'),
          provider_disabled: t('communication_channels.profile.connect.providerDisabled'),
          provider_status_unavailable: t('communication_channels.profile.connect.providerUnavailable'),
          reconnect_target_invalid: t('communication_channels.profile.connect.reconnectInvalid'),
        }
        flash(body?.code && Object.hasOwn(message, body.code)
          ? message[body.code as keyof typeof message]
          : t('communication_channels.profile.connect.oauthFailed'), 'error')
        return
      }
      window.location.assign(body.authorizeUrl)
    } finally {
      setPending(false)
    }
  }, [loginHint, mutationContext, onNotConfigured, pending, providerKey, reconnectChannelId, returnUrl, runMutation, t])

  return { connect, pending }
}
