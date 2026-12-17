"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { formatEstimate, type RunTierMeta } from './run-result'

export type RunTierStatusProps = {
  meta: RunTierMeta | null
  className?: string
}

/** Mode badge (Full / Sample) plus "As of" and the cached / materialised markers of a tiered run. */
export function RunTierStatus({ meta, className }: RunTierStatusProps) {
  const t = useT()
  if (!meta || meta.status !== 'ok') return null
  const asOf = meta.asOf ? new Date(meta.asOf) : null
  const asOfLabel = asOf && !Number.isNaN(asOf.getTime()) ? asOf.toLocaleString() : null
  return (
    <div className={['flex flex-wrap items-center gap-2 text-xs text-muted-foreground', className].filter(Boolean).join(' ')} data-testid="reports-tier-status">
      {meta.mode === 'sample' ? (
        <Badge variant="warning" data-testid="reports-tier-mode-sample">
          {t('reports.tiers.mode.sample', 'Sample')}
        </Badge>
      ) : meta.mode === 'full' ? (
        <Badge variant="neutral" data-testid="reports-tier-mode-full">
          {t('reports.tiers.mode.full', 'Full')}
        </Badge>
      ) : null}
      {meta.mode === 'sample' ? (
        <span>
          {meta.sampleRows
            ? t('reports.tiers.sampleNotice', 'Preview computed on a sample of ~{rows} records.', { rows: formatEstimate(meta.sampleRows) ?? '' })
            : t('reports.tiers.sampleNoticeGeneric', 'Preview computed on a sample.')}
        </span>
      ) : null}
      {meta.materialized ? (
        <Badge variant={meta.stale ? 'warning' : 'info'} data-testid="reports-tier-materialized">
          {meta.stale ? t('reports.tiers.materializedStale', 'Precomputed (refreshing)') : t('reports.tiers.materialized', 'Precomputed')}
        </Badge>
      ) : meta.cached ? (
        <Badge variant="neutral">{t('reports.tiers.cached', 'Cached')}</Badge>
      ) : null}
      {asOfLabel ? <span data-testid="reports-tier-as-of">{t('reports.tiers.asOf', 'As of {time}', { time: asOfLabel })}</span> : null}
    </div>
  )
}

export type TooHeavyNoticeProps = {
  estimateRows: number | null
  onRunInBackground?: () => void
  busy?: boolean
}

/** Over-budget state of an interactive run with the "Run in background" escape hatch. */
export function TooHeavyNotice({ estimateRows, onRunInBackground, busy }: TooHeavyNoticeProps) {
  const t = useT()
  const estimate = formatEstimate(estimateRows)
  return (
    <Alert status="warning" size="sm" data-testid="reports-too-heavy">
      <AlertDescription>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>
            {estimate
              ? t('reports.tiers.tooHeavyEstimate', 'This report is too heavy to show here (~{rows} records).', { rows: estimate })
              : t('reports.tiers.tooHeavy', 'This report is too heavy to show here.')}
          </span>
          {onRunInBackground ? (
            <Button type="button" size="sm" variant="outline" onClick={onRunInBackground} disabled={busy}>
              {t('reports.tiers.runInBackground', 'Run in background')}
            </Button>
          ) : null}
        </div>
      </AlertDescription>
    </Alert>
  )
}
