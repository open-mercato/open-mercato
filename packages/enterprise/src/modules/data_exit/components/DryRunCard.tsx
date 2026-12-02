'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { formatBytes, formatNumber } from './format'
import type { DataExitEstimate } from './types'

export type DryRunRequest = {
  tenantId?: string
  organizationId: string | null
  moduleIds: string[] | null
  includeFiles: boolean
  partSizeBytes: number
}

export function DryRunCard({ request, ready }: { request: DryRunRequest; ready: boolean }) {
  const t = useT()
  const [estimate, setEstimate] = React.useState<DataExitEstimate | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(false)
  const requestKey = JSON.stringify(request)
  const [estimatedKey, setEstimatedKey] = React.useState<string | null>(null)

  const runDryRun = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const call = await apiCallOrThrow<DataExitEstimate>(
        '/api/data_exit/estimate',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: requestKey },
        { errorMessage: t('data_exit.errors.estimate_failed', 'The dry run failed. Try again later.') },
      )
      setEstimate(call.result ?? null)
      setEstimatedKey(requestKey)
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : t('data_exit.errors.estimate_failed', 'The dry run failed. Try again later.'))
    } finally {
      setLoading(false)
    }
  }, [requestKey, t])

  const stale = estimate !== null && estimatedKey !== requestKey

  return (
    <div className="flex flex-col gap-4" data-testid="data-exit-dry-run">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {t('data_exit.form.dryRun.description', 'See what will be exported and how many archive parts to expect. Nothing is written.')}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={() => void runDryRun()} disabled={!ready || loading}>
          {loading ? <Spinner className="mr-2 size-4" /> : null}
          {estimate ? t('data_exit.form.dryRun.rerun', 'Run dry run again') : t('data_exit.form.dryRun.run', 'Run dry run')}
        </Button>
      </div>
      {error ? (
        <Alert status="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {stale ? (
        <Alert status="information" size="sm">
          <AlertDescription>{t('data_exit.form.dryRun.stale', 'The settings changed since this dry run. Run it again for current numbers.')}</AlertDescription>
        </Alert>
      ) : null}
      {estimate ? (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left">
              <tr>
                <th className="px-3 py-2 font-medium">{t('data_exit.form.dryRun.module', 'Module')}</th>
                <th className="px-3 py-2 font-medium">{t('data_exit.form.dryRun.source', 'Source')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('data_exit.form.dryRun.records', 'Records')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('data_exit.form.dryRun.files', 'Files')}</th>
                <th className="px-3 py-2 text-right font-medium">{t('data_exit.form.dryRun.size', 'Size')}</th>
              </tr>
            </thead>
            <tbody>
              {estimate.modules.map((entry) => (
                <tr key={entry.strategyId} className="border-t border-border">
                  <td className="px-3 py-2">{entry.moduleId}</td>
                  <td className="px-3 py-2 text-muted-foreground">{entry.strategyId}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {entry.exact ? '' : '~'}
                    {formatNumber(entry.records)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatNumber(entry.files)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatBytes(entry.bytes)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-border font-medium">
                <td className="px-3 py-2" colSpan={2}>
                  {t('data_exit.form.dryRun.total', 'Total · about {parts} archive part(s)', { parts: formatNumber(estimate.estimatedParts) })}
                </td>
                <td className="px-3 py-2 text-right tabular-nums" data-testid="data-exit-dry-run-records">
                  {formatNumber(estimate.totals.records)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{formatNumber(estimate.totals.files)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{formatBytes(estimate.totals.bytes)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      ) : null}
      {estimate && estimate.modules.some((entry) => !entry.exact) ? (
        <p className="text-xs text-muted-foreground">{t('data_exit.form.dryRun.approximate', '~ marks modules whose count took too long; their numbers are not exact.')}</p>
      ) : null}
    </div>
  )
}
