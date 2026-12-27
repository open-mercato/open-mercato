'use client'

import * as React from 'react'
import { RefreshCw } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { describeApiError, describeWarning } from './messages'
import { useElevenLabsMutation } from './useElevenLabsMutation'
import type { ApiErrorBody, DriftReport } from './types'

type Props = {
  bindingId: string
  bindingUpdatedAt: string
  canManage: boolean
  onRefreshed?: () => void | Promise<void>
}

/** Compares the stored snapshot with the live ElevenLabs agent and offers a refresh. */
export function DriftBanner({ bindingId, bindingUpdatedAt, canManage, onRefreshed }: Props) {
  const t = useT()
  const { post } = useElevenLabsMutation('elevenlabs-drift')
  const [drift, setDrift] = React.useState<DriftReport | null>(null)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const [refreshing, setRefreshing] = React.useState(false)
  const base = `/api/elevenlabs/bindings/${encodeURIComponent(bindingId)}`

  React.useEffect(() => {
    let cancelled = false
    setLoadFailed(false)
    apiCall<{ ok: boolean; drift: DriftReport }>(`${base}/drift`).then((response) => {
      if (cancelled) return
      if (response.ok && response.result) setDrift(response.result.drift)
      else setLoadFailed(true)
    })
    return () => { cancelled = true }
  }, [base, bindingUpdatedAt])

  const refresh = React.useCallback(async () => {
    setRefreshing(true)
    try {
      const response = await post<{ ok: boolean; drift: DriftReport } & ApiErrorBody>(`${base}/refresh`, {}, { bindingId })
      if (!response.ok || !response.result) {
        flash(describeApiError(response.result, t, 'elevenlabs.drift.refreshFailed', 'Could not refresh the agent configuration.'), 'error')
        return
      }
      setDrift(response.result.drift)
      flash(t('elevenlabs.drift.refreshed', 'Agent configuration refreshed from ElevenLabs.'), 'success')
      await onRefreshed?.()
    } finally {
      setRefreshing(false)
    }
  }, [base, bindingId, onRefreshed, post, t])

  const refreshButton = canManage ? (
    <Button type="button" variant="outline" size="sm" onClick={() => void refresh()} disabled={refreshing} data-testid="elevenlabs-refresh-snapshot">
      <RefreshCw className="size-4" />
      {t('elevenlabs.drift.refresh', 'Refresh from ElevenLabs')}
    </Button>
  ) : null

  if (loadFailed) {
    return (
      <Alert status="warning">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
          <span>{t('elevenlabs.drift.unknown', 'Could not compare with ElevenLabs right now.')}</span>
          {refreshButton}
        </AlertDescription>
      </Alert>
    )
  }
  if (!drift) return null

  const drifted = drift.status === 'drifted'
  const hasWarnings = drift.warnings.length > 0
  if (!drifted && !hasWarnings && drift.status === 'in_sync') {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2" data-testid="elevenlabs-drift-in-sync">
        <p className="text-sm text-muted-foreground">{t('elevenlabs.drift.inSync', 'Snapshot matches the ElevenLabs agent.')}</p>
        {refreshButton}
      </div>
    )
  }

  return (
    <Alert status={drifted || hasWarnings ? 'warning' : 'information'} data-testid="elevenlabs-drift-banner">
      <AlertTitle>
        {drifted
          ? t('elevenlabs.drift.driftedTitle', 'The agent changed in ElevenLabs')
          : t('elevenlabs.drift.attentionTitle', 'Check the ElevenLabs agent')}
      </AlertTitle>
      <AlertDescription className="space-y-2">
        {drifted ? (
          <p>{t('elevenlabs.drift.driftedBody', 'The stored snapshot is older than the live agent. Refresh it and review provisioning.')}</p>
        ) : null}
        {hasWarnings ? (
          <ul className="list-disc space-y-1 pl-4">
            {drift.warnings.map((code) => (
              <li key={code}>{describeWarning(code, t)}</li>
            ))}
          </ul>
        ) : null}
        {refreshButton}
      </AlertDescription>
    </Alert>
  )
}

export default DriftBanner
