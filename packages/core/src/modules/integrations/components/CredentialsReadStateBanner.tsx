"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert } from '@open-mercato/ui/primitives/alert'

export type CredentialsReadState = 'undecryptable' | 'sealed-while-disabled' | 'unavailable'

export function resolveCredentialsReadState(call: {
  ok: boolean
  status: number
  result?: {
    storedCredentialsUnreadable?: boolean
    storedCredentialsUnreadableReason?: 'undecryptable' | 'sealed-while-disabled'
  } | null
}): CredentialsReadState | null {
  if (call.status === 503) return 'unavailable'
  if (!call.ok || !call.result?.storedCredentialsUnreadable) return null
  return call.result.storedCredentialsUnreadableReason ?? 'undecryptable'
}

export function CredentialsReadStateBanner({ state }: { state: CredentialsReadState | null }) {
  const t = useT()
  if (!state) return null
  const messages: Record<CredentialsReadState, string> = {
    undecryptable: t('integrations.detail.credentials.unreadable.undecryptable'),
    'sealed-while-disabled': t('integrations.detail.credentials.unreadable.sealedWhileDisabled'),
    unavailable: t('integrations.detail.credentials.unavailable'),
  }
  return (
    <Alert status="warning" data-testid="integration-credentials-read-state-banner">
      {messages[state]}
    </Alert>
  )
}
