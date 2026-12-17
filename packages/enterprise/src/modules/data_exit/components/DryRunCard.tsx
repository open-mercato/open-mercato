'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@open-mercato/ui/primitives/table'
import { Button } from '@open-mercato/ui/primitives/button'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { formatBytes, formatNumber } from './format'
import type { DataExitEstimate, DataExitProfileUi } from './types'

export type DryRunRequest = {
  tenantId?: string
  organizationId: string | null
  moduleIds: string[] | null
  includeFiles: boolean
  partSizeBytes: number
  profile?: DataExitProfileUi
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
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('data_exit.form.dryRun.module', 'Module')}</TableHead>
                <TableHead>{t('data_exit.form.dryRun.source', 'Source')}</TableHead>
                <TableHead className="text-right">{t('data_exit.form.dryRun.records', 'Records')}</TableHead>
                <TableHead className="text-right">{t('data_exit.form.dryRun.files', 'Files')}</TableHead>
                <TableHead className="text-right">{t('data_exit.form.dryRun.size', 'Size')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {estimate.modules.map((entry) => (
                <TableRow key={entry.strategyId}>
                  <TableCell>{entry.moduleId}</TableCell>
                  <TableCell className="text-muted-foreground">{entry.strategyId}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {entry.exact ? '' : '~'}
                    {formatNumber(entry.records)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(entry.files)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatBytes(entry.bytes)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
            <TableFooter>
              <TableRow>
                <TableCell colSpan={2}>
                  {t('data_exit.form.dryRun.total', 'Total · about {parts} archive part(s)', { parts: formatNumber(estimate.estimatedParts) })}
                </TableCell>
                <TableCell className="text-right tabular-nums" data-testid="data-exit-dry-run-records">
                  {formatNumber(estimate.totals.records)}
                </TableCell>
                <TableCell className="text-right tabular-nums">{formatNumber(estimate.totals.files)}</TableCell>
                <TableCell className="text-right tabular-nums">{formatBytes(estimate.totals.bytes)}</TableCell>
              </TableRow>
            </TableFooter>
          </Table>
        </div>
      ) : null}
      {estimate && estimate.modules.some((entry) => !entry.exact) ? (
        <p className="text-xs text-muted-foreground">{t('data_exit.form.dryRun.approximate', '~ marks modules whose count took too long; their numbers are not exact.')}</p>
      ) : null}
      {estimate?.profile === 'gdpr_return' ? (
        <div className="flex flex-col gap-2" data-testid="data-exit-dry-run-gdpr-summary">
          <p className="text-xs text-muted-foreground">
            {t(
              'data_exit.form.dryRun.gdprSummary',
              'GDPR tenant return: {exemptions} policy exemption(s) · {externalSources} external object source(s) · {unresolved} unresolved source(s)',
              {
                exemptions: formatNumber(estimate.policyExemptions?.length ?? 0),
                externalSources: formatNumber(estimate.externalObjectSources?.length ?? 0),
                unresolved: formatNumber(estimate.unresolvedSources?.length ?? 0),
              },
            )}
          </p>
          {(estimate.unresolvedSources?.length ?? 0) > 0 ? (
            <Alert status="warning" size="sm" data-testid="data-exit-dry-run-unresolved">
              <AlertDescription>
                <div className="flex flex-col gap-1">
                  <span>
                    {t(
                      'data_exit.form.dryRun.gdprIncompleteNotice',
                      'Missing projections or unavailable required sources will mark this GDPR tenant return incomplete:',
                    )}
                  </span>
                  <ul className="list-disc pl-5 text-xs">
                    {estimate.unresolvedSources!.slice(0, 10).map((entry) => (
                      <li key={`${entry.kind}:${entry.moduleId}:${entry.target}:${entry.reason}`}>
                        {entry.moduleId} · {entry.target} ({entry.reason})
                      </li>
                    ))}
                    {estimate.unresolvedSources!.length > 10 ? (
                      <li>
                        {t('data_exit.form.dryRun.gdprUnresolvedMore', '+ {count} more unresolved source(s)', {
                          count: formatNumber(estimate.unresolvedSources!.length - 10),
                        })}
                      </li>
                    ) : null}
                  </ul>
                </div>
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
