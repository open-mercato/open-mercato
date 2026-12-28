"use client"

import * as React from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Label } from '@open-mercato/ui/primitives/label'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@open-mercato/ui/primitives/tabs'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'


type BullMQJob = {
  id: string
  name: string
  data: Record<string, unknown>
  state: 'waiting' | 'active' | 'completed' | 'failed' | 'delayed'
  progress?: number
  returnvalue?: unknown
  failedReason?: string
  stacktrace?: string[]
  attemptsMade: number
  processedOn?: string
  finishedOn?: string
  logs: string[]
}

type JobLogsModalProps = {
  open: boolean
  onClose: () => void
  queueJobId: string | null
  queueName: string | null
  scheduleName: string
}

export function JobLogsModal({
  open,
  onClose,
  queueJobId,
  queueName,
  scheduleName,
}: JobLogsModalProps) {
  const t = useT()
  const locale = useLocale()
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [job, setJob] = React.useState<BullMQJob | null>(null)

  React.useEffect(() => {
    setJob(null)
    setError(null)
    if (!open || !queueJobId || !queueName) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    const url = '/api/scheduler/queue-jobs/' + encodeURIComponent(queueJobId) + '?queue=' + encodeURIComponent(queueName)
    void apiCallOrThrow<BullMQJob>(url, { signal })
      .then(({ result }) => {
        if (!signal.aborted) setJob(result)
      })
      .catch(() => {
        if (!signal.aborted) setError(t('scheduler.job_logs.load_failed', 'Failed to load job details'))
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [open, queueJobId, queueName, t])

  const getStateBadgeVariant = (state: string): 'destructive' | 'secondary' | 'default' | 'outline' => {
    switch (state) {
      case 'completed':
        return 'default'
      case 'failed':
        return 'destructive'
      case 'active':
        return 'outline'
      default:
        return 'secondary'
    }
  }

  const formatDuration = (processedOn?: string, finishedOn?: string) => {
    if (!processedOn || !finishedOn) return null
    const duration = new Date(finishedOn).getTime() - new Date(processedOn).getTime()
    return `${(duration / 1000).toFixed(2)}s`
  }

  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-w-4xl max-h-[80vh] overflow-auto">
        <DialogHeader className="overflow-hidden">
          <DialogTitle>
            {t('scheduler.job_logs.title', 'Queue Job')}: {scheduleName}
          </DialogTitle>
          <p
            className="text-sm text-muted-foreground font-mono truncate cursor-pointer hover:text-primary transition-colors"
            title={queueJobId ?? undefined}
            onClick={() => queueJobId && navigator.clipboard.writeText(queueJobId)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                if (queueJobId) navigator.clipboard.writeText(queueJobId)
              }
            }}
            role="button"
            tabIndex={0}
          >
            {t('scheduler.job_logs.job_id', 'Job ID')}: {queueJobId}
          </p>
        </DialogHeader>

        {loading && (
          <div className="flex justify-center items-center py-8">
            <Spinner />
          </div>
        )}

        {error && (
          <Alert status="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {!loading && !error && job && (
          <Tabs defaultValue="overview" className="w-full">
            <TabsList>
              <TabsTrigger value="overview">{t('scheduler.job_logs.tab_overview', 'Overview')}</TabsTrigger>
              <TabsTrigger value="logs">{t('scheduler.job_logs.tab_logs', 'Logs')}</TabsTrigger>
              <TabsTrigger value="data">{t('scheduler.job_logs.tab_payload', 'Payload')}</TabsTrigger>
              {job.failedReason && (
                <TabsTrigger value="error">{t('scheduler.job_logs.tab_error', 'Error Details')}</TabsTrigger>
              )}
            </TabsList>

            <TabsContent value="overview" className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <Label className="text-sm font-medium">{t('scheduler.job_logs.state', 'State')}</Label>
                  <div className="mt-1">
                    <Badge variant={getStateBadgeVariant(job.state)}>
                      {job.state}
                    </Badge>
                  </div>
                </div>

                <div>
                  <Label className="text-sm font-medium">{t('scheduler.job_logs.attempts', 'Attempts')}</Label>
                  <p className="mt-1 text-sm">{job.attemptsMade}</p>
                </div>

                {job.processedOn && (
                  <div>
                    <Label className="text-sm font-medium">{t('scheduler.job_logs.processed', 'Processed')}</Label>
                    <p className="mt-1 text-sm">
                      {formatDisplayDateTime(job.processedOn, locale)}
                    </p>
                  </div>
                )}

                {job.finishedOn && (
                  <div>
                    <Label className="text-sm font-medium">{t('scheduler.job_logs.finished', 'Finished')}</Label>
                    <p className="mt-1 text-sm">
                      {formatDisplayDateTime(job.finishedOn, locale)}
                    </p>
                  </div>
                )}

                {job.processedOn && job.finishedOn && (
                  <div>
                    <Label className="text-sm font-medium">{t('scheduler.job_logs.duration', 'Duration')}</Label>
                    <p className="mt-1 text-sm">
                      {formatDuration(job.processedOn, job.finishedOn)}
                    </p>
                  </div>
                )}

                {job.progress !== undefined && (
                  <div>
                    <Label className="text-sm font-medium">{t('scheduler.job_logs.progress', 'Progress')}</Label>
                    <p className="mt-1 text-sm">{job.progress}%</p>
                  </div>
                )}
              </div>

              {job.returnvalue !== undefined && job.returnvalue !== null && (
                <div>
                  <Label className="text-sm font-medium">{t('scheduler.job_logs.return_value', 'Return Value')}</Label>
                  <pre className="mt-1 bg-muted p-3 rounded text-xs overflow-auto max-h-64">
                    {String(typeof job.returnvalue === 'string' ? job.returnvalue : JSON.stringify(job.returnvalue, null, 2))}
                  </pre>
                </div>
              )}
            </TabsContent>

            <TabsContent value="logs">
              {job.logs.length > 0 ? (
                <pre className="bg-muted p-4 rounded text-xs overflow-auto max-h-96 font-mono">
                  {job.logs.join('\n')}
                </pre>
              ) : (
                <p className="text-sm text-muted-foreground">{t('scheduler.job_logs.no_logs', 'No logs available')}</p>
              )}
            </TabsContent>

            <TabsContent value="data">
              <pre className="bg-muted p-4 rounded text-xs overflow-auto max-h-96">
                {JSON.stringify(job.data, null, 2)}
              </pre>
            </TabsContent>

            {job.failedReason && (
              <TabsContent value="error" className="space-y-4">
                <div>
                  <Label className="text-sm font-medium">{t('scheduler.job_logs.error_message', 'Error Message')}</Label>
                  <pre className="mt-1 bg-status-error-bg p-3 rounded text-sm text-status-error-text">
                    {job.failedReason}
                  </pre>
                </div>

                {job.stacktrace && job.stacktrace.length > 0 && (
                  <div>
                    <Label className="text-sm font-medium">{t('scheduler.job_logs.stack_trace', 'Stack Trace')}</Label>
                    <pre className="mt-1 bg-muted p-3 rounded text-xs overflow-auto max-h-64 font-mono">
                      {job.stacktrace.join('\n')}
                    </pre>
                  </div>
                )}
              </TabsContent>
            )}
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  )
}
