"use client"

import * as React from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Label } from '@open-mercato/ui/primitives/label'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { formatRelativeTime } from '@open-mercato/shared/lib/time'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'

import type { SchedulerExecutionHistoryRecord as ExecutionRun } from '../lib/executionHistory'

type ExecutionDetailsDialogProps = {
  open: boolean
  onClose: () => void
  run: ExecutionRun | null
  scheduleName: string
}

export function ExecutionDetailsDialog({
  open,
  onClose,
  run,
  scheduleName,
}: ExecutionDetailsDialogProps) {
  const t = useT()
  const locale = useLocale()

  const getStatusBadgeVariant = (status: string): 'destructive' | 'secondary' | 'default' | 'outline' => {
    switch (status) {
      case 'dispatched':
      case 'completed':
        return 'default'
      case 'attention_required':
      case 'failed':
        return 'destructive'
      case 'running':
        return 'outline'
      case 'skipped':
        return 'secondary'
      default:
        return 'secondary'
    }
  }

  const formatDuration = (durationMs: number | null) => {
    if (durationMs == null) return t('scheduler.execution.na', 'N/A')
    return `${(durationMs / 1000).toFixed(2)}s`
  }

  if (!run) return null
  const status = run.outcome ?? run.status

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-2xl max-h-[80vh] overflow-auto">
        <DialogHeader>
          <DialogTitle>
            {t('scheduler.execution.details_title', 'Execution Details')}: {scheduleName}
          </DialogTitle>
          <p className="text-sm text-muted-foreground">
            {t('scheduler.execution.run_id', 'Run ID')}: {run.id}
          </p>
        </DialogHeader>

        <div className="space-y-6">
          {/* Overview Section */}
          <div className="grid grid-cols-2 gap-4 overflow-hidden">
            <div>
              <Label className="text-sm font-medium text-muted-foreground">{t('scheduler.execution.status', 'Status')}</Label>
              <div className="mt-1">
                <Badge variant={getStatusBadgeVariant(status)}>
                  {t(`scheduler.execution_status.${status}`, status)}
                </Badge>
              </div>
            </div>

            <div>
              <Label className="text-sm font-medium text-muted-foreground">{t('scheduler.execution.trigger_type', 'Trigger Type')}</Label>
              <p className="mt-1 text-sm">{t(`scheduler.trigger_type.${run.triggerType}`, run.triggerType)}</p>
            </div>

            <div>
              <Label className="text-sm font-medium text-muted-foreground">{t('scheduler.execution.started_at', 'Started At')}</Label>
              <p className="mt-1 text-sm">
                {formatDisplayDateTime(run.startedAt, locale)}
              </p>
              <p className="text-xs text-muted-foreground">
                {formatRelativeTime(run.startedAt, { locale })}
              </p>
            </div>

            {run.finishedAt && (
              <div>
                <Label className="text-sm font-medium text-muted-foreground">{t('scheduler.execution.finished_at', 'Finished At')}</Label>
                <p className="mt-1 text-sm">
                  {formatDisplayDateTime(run.finishedAt, locale)}
                </p>
                <p className="text-xs text-muted-foreground">
                  {formatRelativeTime(run.finishedAt, { locale })}
                </p>
              </div>
            )}

            <div>
              <Label className="text-sm font-medium text-muted-foreground">{t('scheduler.execution.duration', 'Duration')}</Label>
              <p className="mt-1 text-sm">{formatDuration(run.durationMs)}</p>
            </div>

            {run.queueJobId && (
              <div className="min-w-0 overflow-hidden">
                <Label className="text-sm font-medium text-muted-foreground">{t('scheduler.execution.queue_job_id', 'Queue Job ID')}</Label>
                <p
                  className="mt-1 text-xs font-mono truncate cursor-pointer hover:text-primary transition-colors"
                  title={run.queueJobId}
                  onClick={() => navigator.clipboard.writeText(run.queueJobId!)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      navigator.clipboard.writeText(run.queueJobId!)
                    }
                  }}
                  role="button"
                  tabIndex={0}
                >
                  {run.queueJobId}
                </p>
              </div>
            )}

            {run.queueName && (
              <div>
                <Label className="text-sm font-medium text-muted-foreground">{t('scheduler.execution.queue_name', 'Queue Name')}</Label>
                <p className="mt-1 text-sm">{run.queueName}</p>
              </div>
            )}
          </div>

          {/* Error Message Section */}
          {run.errorMessage && (
            <div>
              <Label className="text-sm font-medium text-muted-foreground">{t('scheduler.execution.reason', 'Reason')}</Label>
              <Alert status={run.status === 'failed' ? 'error' : undefined} className="mt-2">
                <AlertDescription>
                  <div className="flex items-start gap-2">
                    <span className="text-lg">⚠️</span>
                    <div className="flex-1">
                      <pre className="whitespace-pre-wrap text-sm font-mono">
                        {run.reasonCode ? t(`scheduler.execution_reason.${run.reasonCode}`, run.reasonCode.replaceAll('_', ' ')) : run.errorMessage}
                      </pre>
                    </div>
                  </div>
                </AlertDescription>
              </Alert>
            </div>
          )}

          {/* Stack Trace Section */}
          {run.status === 'failed' && run.errorStack && (
            <div>
              <Label className="text-sm font-medium text-muted-foreground">{t('scheduler.execution.stack_trace', 'Stack Trace')}</Label>
              <pre className="mt-2 bg-muted p-3 rounded text-xs overflow-auto max-h-64 font-mono">
                {run.errorStack}
              </pre>
            </div>
          )}

          {/* Info Message for Successful Runs */}
          {run.outcome === 'completed' && (
            <Alert>
              <AlertDescription>
                <div className="flex items-center gap-2">
                  <span className="text-lg">✓</span>
                  <span className="text-sm">
                    {t('scheduler.execution.completed_message', 'This execution completed successfully without errors.')}
                  </span>
                </div>
              </AlertDescription>
            </Alert>
          )}

          {status === 'dispatched' && (
            <Alert>
              <AlertDescription>
                {t('scheduler.execution.dispatched_message', 'The target job was queued. Its completion is tracked by the target queue.')}
              </AlertDescription>
            </Alert>
          )}

          {/* Info Message for Running */}
          {status === 'running' && (
            <Alert>
              <AlertDescription>
                <div className="flex items-center gap-2">
                  <span className="text-lg">⏳</span>
                  <span className="text-sm">
                    {t('scheduler.execution.running_message', 'This execution is currently in progress.')}
                  </span>
                </div>
              </AlertDescription>
            </Alert>
          )}

          {/* Info Message for Skipped */}
          {status === 'skipped' && (
            <Alert>
              <AlertDescription>
                <div className="flex items-center gap-2">
                  <span className="text-lg">⊘</span>
                  <span className="text-sm">
                    {t('scheduler.execution.skipped_message', 'This execution was skipped.')}
                  </span>
                </div>
              </AlertDescription>
            </Alert>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
