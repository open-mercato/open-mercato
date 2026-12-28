'use client'

import * as React from 'react'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { useT } from '@open-mercato/shared/lib/i18n/context'

const endpoint = '/api/auth/users/consents/withdrawal'

export function MarketingConsentWithdrawal({ userId, onWithdrawn }: {
  userId?: string
  onWithdrawn?: () => void
}) {
  const t = useT()
  const [isGranted, setIsGranted] = React.useState<boolean | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(false)
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'marketing-consent-withdrawal' })

  React.useEffect(() => {
    if (userId) return
    const controller = new AbortController()
    async function load() {
      try {
        const { ok, result } = await apiCall<{ isGranted: boolean }>(endpoint, { signal: controller.signal })
        if (!controller.signal.aborted) {
          if (ok && result) setIsGranted(result.isGranted)
          else setError(true)
        }
      } catch {
        if (!controller.signal.aborted) setError(true)
      }
    }
    void load()
    return () => controller.abort()
  }, [userId])

  async function withdraw() {
    setBusy(true)
    setError(false)
    try {
      await runMutation({
        context: { userId, retryLastMutation },
        operation: () => apiCallOrThrow(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(userId ? { userId } : {}),
        }),
        onSuccess: () => {
          setIsGranted(false)
          setError(false)
          onWithdrawn?.()
        },
      })
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2">
      {userId ? (
        <Button type="button" variant="outline" size="sm" disabled={busy || isGranted === false} onClick={withdraw}>
          {t('auth.consents.withdrawal.record', 'Record withdrawal')}
        </Button>
      ) : isGranted !== null ? (
        <label className="flex items-center gap-3 text-sm">
          <Switch checked={isGranted} disabled={busy || !isGranted} onCheckedChange={withdraw} />
          {t('auth.consents.types.marketing_email', 'Marketing email')}
        </label>
      ) : !error ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Spinner className="size-4" />
          <span>{t('auth.profile.form.loading', 'Loading profile...')}</span>
        </div>
      ) : null}
      {error && <p role="alert" className="text-sm text-status-error-text">{t('auth.consents.withdrawal.error', 'Could not load or update marketing email consent.')}</p>}
    </div>
  )
}
