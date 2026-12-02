import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Progress } from '@open-mercato/ui/primitives/progress'
import { useProgress } from '@open-mercato/ui/backend/progress/useProgress'
import type { ProgressJobDto } from '@open-mercato/ui/backend/progress/useProgressPoll'
import { useProgressJobRefetchTriggers, type ImportRefetchReason } from './useImportRefetchTriggers'

export type LiveImportProgressProps = {
  progressJobId: string | null
  onRefetch: (reason: ImportRefetchReason) => void
  onJobChange: (job: ProgressJobDto | null) => void
}

export function LiveImportProgress({ progressJobId, onRefetch, onJobChange }: LiveImportProgressProps) {
  const t = useT()
  const { activeJobs, recentlyCompleted } = useProgress()
  const job = useProgressJobRefetchTriggers({ progressJobId, activeJobs, recentlyCompleted, onRefetch })
  const onJobChangeRef = React.useRef(onJobChange)
  onJobChangeRef.current = onJobChange
  const jobRef = React.useRef(job)
  jobRef.current = job
  const jobKey = job ? `${job.id}:${job.status}:${job.processedCount}:${String(job.meta?.phase ?? '')}` : null

  React.useEffect(() => {
    onJobChangeRef.current(jobRef.current)
  }, [jobKey])

  if (!job || job.status !== 'running' || job.meta?.phase === 'queued') return null
  const total = typeof job.totalCount === 'number' && job.totalCount > 0 ? job.totalCount : null
  return (
    <Progress
      value={total ? job.processedCount : job.progressPercent}
      max={total ?? 100}
      showValue
      label={t('channel_ms365.contactsImport.progress.label', 'Importing contacts')}
      description={total
        ? t('channel_ms365.contactsImport.progress.count', '{processed} of {total} contacts processed', {
            processed: job.processedCount,
            total,
          })
        : undefined}
    />
  )
}
