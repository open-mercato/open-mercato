"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { EmptyStateIllustration } from '@open-mercato/ui/primitives/empty-state-illustration'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import type { ApmProbeResult } from '../lib/storage/types'

export type ApmSetupStateProps = {
  mode: 'unconfigured' | 'degraded'
  errorDetail?: string | null
  onRetry?: () => void
}

export function ApmSetupState({ mode, errorDetail, onRetry }: ApmSetupStateProps) {
  const t = useT()
  const [probing, setProbing] = React.useState(false)
  const [probeResult, setProbeResult] = React.useState<ApmProbeResult | null>(null)
  const abortRef = React.useRef<AbortController | null>(null)

  React.useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  const handleProbe = React.useCallback(async () => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setProbing(true)
    try {
      const res = await apiCall<ApmProbeResult & { error?: string; detail?: string }>('/api/apm/probe', {
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      const payload = res.result
      if (
        res.ok
        && payload
        && typeof payload.configured === 'boolean'
        && typeof payload.ok === 'boolean'
      ) {
        setProbeResult(payload)
        if (payload.ok && onRetry) {
          onRetry()
        }
      } else {
        setProbeResult({
          configured: true,
          ok: false,
          latencyMs: 0,
          isolationState: 'unverified_pending_probe',
          clusterIdentityVerified: null,
          partitionHorizonDays: null,
          detail:
            payload?.detail
            ?? payload?.error
            ?? t('apm.errors.unavailable', 'Performance monitoring storage is temporarily unreachable.'),
        })
      }
    } catch {
      if (!controller.signal.aborted) {
        setProbeResult({
          configured: true,
          ok: false,
          latencyMs: 0,
          isolationState: 'unverified_pending_probe',
          clusterIdentityVerified: null,
          partitionHorizonDays: null,
          detail: t('apm.errors.unavailable', 'Performance monitoring storage is temporarily unreachable.'),
        })
      }
    } finally {
      if (!controller.signal.aborted) {
        setProbing(false)
      }
    }
  }, [onRetry, t])

  const probeStatus: 'success' | 'warning' | 'error' = probeResult
    ? probeResult.ok
      ? 'success'
      : probeResult.configured
        ? 'error'
        : 'warning'
    : 'warning'

  const probeMessage = probeResult
    ? !probeResult.configured
      ? t('apm.probe.unconfigured', 'OM_APM_DATABASE_URL is not configured.')
      : probeResult.ok
        ? t('apm.probe.ok', 'Connection healthy ({{latencyMs}} ms · partition horizon: {{days}} d)', {
            latencyMs: String(probeResult.latencyMs),
            days: String(probeResult.partitionHorizonDays ?? 0),
          })
        : t('apm.probe.failed', 'Connection failed ({{state}}): {{detail}}', {
            state: probeResult.isolationState,
            detail: probeResult.detail ?? t('apm.errors.unavailable', 'Performance monitoring storage is temporarily unreachable.'),
          })
    : null

  return (
    <div className="space-y-4">
      <div className="rounded-lg border bg-card p-6">
        <EmptyState
          illustration={<EmptyStateIllustration kind="mercato-records" className="size-24" />}
          title={
            mode === 'unconfigured'
              ? t('apm.setup.unconfiguredTitle', 'Configure external monitoring database')
              : t('apm.setup.degradedTitle', 'Unable to reach monitoring database')
          }
          description={
            mode === 'unconfigured'
              ? t(
                  'apm.setup.unconfiguredDescription',
                  'Set OM_APM_DATABASE_URL to a dedicated external PostgreSQL 15+ database (or start the local profile with docker compose --profile apm up -d) and restart the server to begin collecting metrics.',
                )
              : errorDetail || t(
                  'apm.setup.degradedDescription',
                  'The application continues serving traffic normally in fail-open mode. Verify connectivity to OM_APM_DATABASE_URL and retry.',
                )
          }
          actions={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button type="button" variant="outline" onClick={handleProbe} disabled={probing}>
                {probing ? (
                  <>
                    <Spinner className="mr-1.5 h-3.5 w-3.5" />
                    {t('apm.actions.testingConnection', 'Testing connection...')}
                  </>
                ) : (
                  t('apm.actions.testConnection', 'Test connection')
                )}
              </Button>
              {onRetry ? (
                <Button type="button" onClick={onRetry}>
                  {t('apm.actions.refresh', 'Refresh')}
                </Button>
              ) : null}
            </div>
          }
        />
      </div>

      {probeMessage ? (
        <Alert status={probeStatus} style="lighter">
          {probeMessage}
        </Alert>
      ) : null}
    </div>
  )
}

export default ApmSetupState
