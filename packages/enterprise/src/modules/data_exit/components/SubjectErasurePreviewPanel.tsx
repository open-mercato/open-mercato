'use client'

import * as React from 'react'
import { AlertTriangle, Layers, ShieldAlert } from 'lucide-react'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@open-mercato/ui/primitives/table'
import { formatDateTime, formatNumber, statusVariant } from './format'
import type { SubjectErasurePreviewResponse } from './types'

export type SubjectErasurePreviewPanelProps = {
  preview: SubjectErasurePreviewResponse
  canSwitchToAnonymize?: boolean
  canUseFallbackPolicy?: boolean
  onSwitchToAnonymize?: () => void
  onUseFallbackPolicy?: () => void
}

function KpiCard({
  label,
  value,
  tone = 'default',
  testId,
}: {
  label: string
  value: string
  tone?: 'default' | 'error' | 'warning'
  testId?: string
}) {
  const valueClass =
    tone === 'error'
      ? 'text-2xl font-semibold tabular-nums text-status-error-text'
      : tone === 'warning'
        ? 'text-2xl font-semibold tabular-nums text-status-warning-text'
        : 'text-2xl font-semibold tabular-nums text-foreground'

  return (
    <div className="rounded-md border border-border bg-card px-4 py-3" data-testid={testId}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={valueClass}>{value}</div>
    </div>
  )
}

export function SubjectErasurePreviewPanel({
  preview,
  canSwitchToAnonymize = false,
  canUseFallbackPolicy = false,
  onSwitchToAnonymize,
  onUseFallbackPolicy,
}: SubjectErasurePreviewPanelProps) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const postEraseClasses = React.useMemo(
    () => preview.classes.filter((entry) => entry.erasePhase === 'post_erase'),
    [preview.classes],
  )
  const canFallbackAny = preview.blockers.some((blocker) => blocker.canFallbackAnonymize)

  return (
    <div className="space-y-4" data-testid="subject-erasure-preview">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <KpiCard
          label={t('data_exit.erasure.kpi.hardDelete', 'Rows to hard delete')}
          value={formatNumber(preview.totals.deleted)}
          tone={preview.totals.deleted > 0 ? 'error' : 'default'}
          testId="erasure-kpi-deleted"
        />
        <KpiCard
          label={t('data_exit.erasure.kpi.anonymize', 'Rows to anonymize')}
          value={formatNumber(preview.totals.anonymized)}
          tone={preview.totals.anonymized > 0 ? 'warning' : 'default'}
          testId="erasure-kpi-anonymized"
        />
        <KpiCard
          label={t('data_exit.erasure.kpi.retained', 'Legally retained')}
          value={formatNumber(preview.totals.retained)}
          testId="erasure-kpi-retained"
        />
        <KpiCard
          label={t('data_exit.erasure.kpi.files', 'Files to purge')}
          value={formatNumber(preview.totals.filesToDelete)}
          testId="erasure-kpi-files"
        />
        <KpiCard
          label={t('data_exit.erasure.kpi.blockers', 'Blockers')}
          value={formatNumber(preview.totals.blockers)}
          tone={preview.totals.blockers > 0 ? 'error' : 'default'}
          testId="erasure-kpi-blockers"
        />
      </div>

      <Alert status="warning" data-testid="erasure-irreversible-alert">
        <AlertTitle>
          {preview.mode === 'hard_delete'
            ? t('data_exit.erasure.warning.hardDeleteTitle', 'Permanent deletion cannot be undone')
            : t('data_exit.erasure.warning.anonymizeTitle', 'Anonymization cannot be undone')}
        </AlertTitle>
        <AlertDescription>
          {t(
            'data_exit.erasure.warning.body',
            'Erasure runs skip undo history and strip pre-existing action-log snapshots, custom field values, files, and search indexes. This preview expires at {expiresAt}.',
            { expiresAt: formatDateTime(preview.expiresAt, locale, dateLocaleSettings) },
          )}
        </AlertDescription>
      </Alert>

      {preview.blockers.length > 0 ? (
        <Alert status="error" data-testid="erasure-blockers-alert">
          <AlertTitle className="flex items-center gap-2">
            <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
            {t('data_exit.erasure.blockers.title', 'Erasure blocked by {count} rule(s)', {
              count: formatNumber(preview.blockers.length),
            })}
          </AlertTitle>
          <AlertDescription className="space-y-3">
            <ul className="list-disc pl-5 space-y-1 text-sm">
              {preview.blockers.map((blocker, idx) => (
                <li key={`${blocker.classId}-${blocker.reason}-${idx}`}>
                  <span className="font-medium">{blocker.classId}</span>:{' '}
                  {t(`data_exit.erasure.blockerReasons.${blocker.reason}`, blocker.reason)} (
                  {formatNumber(blocker.count)})
                  {blocker.retainedUntil
                    ? ` — ${t('data_exit.erasure.retainedUntil', 'retained until {date}', {
                        date: formatDateTime(blocker.retainedUntil, locale, dateLocaleSettings),
                      })}`
                    : ''}
                </li>
              ))}
            </ul>
            {preview.mode === 'hard_delete' && canFallbackAny ? (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {canSwitchToAnonymize && onSwitchToAnonymize ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onSwitchToAnonymize}
                    data-testid="erasure-switch-anonymize"
                  >
                    {t('data_exit.erasure.actions.switchToAnonymize', 'Switch to Anonymize')}
                  </Button>
                ) : null}
                {preview.hardDeletePolicy === 'strict' && canUseFallbackPolicy && onUseFallbackPolicy ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onUseFallbackPolicy}
                    data-testid="erasure-use-fallback"
                  >
                    {t('data_exit.erasure.actions.useFallbackPolicy', 'Use Fallback Policy')}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            {t('data_exit.erasure.table.title', 'Three-stage impact breakdown')}
          </h3>
          <span className="font-mono text-xs text-muted-foreground" data-testid="erasure-plan-digest">
            {t('data_exit.erasure.planFingerprint', 'Plan {hash}', { hash: preview.planDigest.slice(0, 12) })}
          </span>
        </div>
        <div
          className="overflow-x-auto rounded-md border border-border"
          data-entity-id="data_exit:subject_erasure_preview"
          data-testid="erasure-preview-table"
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('data_exit.erasure.table.class', 'Class')}</TableHead>
                <TableHead>{t('data_exit.erasure.table.module', 'Module')}</TableHead>
                <TableHead>{t('data_exit.erasure.table.phase', 'Phase')}</TableHead>
                <TableHead>{t('data_exit.erasure.table.tables', 'Tables')}</TableHead>
                <TableHead>{t('data_exit.erasure.table.status', 'Status')}</TableHead>
                <TableHead className="text-right">{t('data_exit.erasure.table.deleted', 'Delete')}</TableHead>
                <TableHead className="text-right">{t('data_exit.erasure.table.anonymized', 'Anonymize')}</TableHead>
                <TableHead className="text-right">{t('data_exit.erasure.table.retained', 'Retained')}</TableHead>
                <TableHead className="text-right">{t('data_exit.erasure.table.files', 'Files')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {preview.classes.map((entry) => {
                const retainedCount = entry.retained.reduce((acc, r) => acc + r.count, 0)
                return (
                  <TableRow key={entry.classId} data-testid={`erasure-class-${entry.classId}`}>
                    <TableCell className="font-mono text-xs">{entry.classId}</TableCell>
                    <TableCell className="font-medium">{entry.moduleId}</TableCell>
                    <TableCell>
                      <Badge variant="outline">
                        {t(`data_exit.erasure.phases.${entry.erasePhase}`, entry.erasePhase)}
                      </Badge>
                    </TableCell>
                    <TableCell
                      className="max-w-48 truncate text-xs text-muted-foreground"
                      title={entry.tables.length > 0 ? entry.tables.join(', ') : undefined}
                    >
                      {entry.tables.length > 0 ? entry.tables.join(', ') : '—'}
                    </TableCell>
                    <TableCell>
                      <StatusBadge variant={statusVariant(entry.status)} dot>
                        {t(`data_exit.erasure.classStatus.${entry.status}`, entry.status)}
                      </StatusBadge>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(entry.deleted)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(entry.anonymized)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(retainedCount)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(entry.filesToDelete)}</TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      </div>

      {postEraseClasses.length > 0 ? (
        <div
          className="rounded-md border border-border bg-muted/30 px-4 py-3 text-sm space-y-1.5"
          data-testid="erasure-post-erase-strip"
        >
          <div className="flex items-center gap-2 font-medium text-foreground">
            <Layers className="size-4 text-muted-foreground" aria-hidden="true" />
            {t('data_exit.erasure.postEraseStripTitle', 'Registered post-erase cleanup drivers')}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {postEraseClasses.map((entry) => (
              <Badge key={entry.classId} variant="secondary">
                {entry.moduleId}: {entry.classId}
              </Badge>
            ))}
          </div>
        </div>
      ) : null}

      {preview.notCovered.length > 0 ? (
        <div
          className="rounded-md border border-dashed border-border bg-muted/30 px-4 py-3 text-sm text-muted-foreground flex items-start gap-2"
          data-testid="erasure-not-covered"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-warning-text" aria-hidden="true" />
          <div>
            <span className="font-medium text-foreground">
              {t('data_exit.erasure.notCoveredPrefix', 'Modules without a privacy declaration (not covered):')}{' '}
            </span>
            <span>{preview.notCovered.map((entry) => entry.moduleId).join(', ')}</span>
          </div>
        </div>
      ) : null}
    </div>
  )
}
