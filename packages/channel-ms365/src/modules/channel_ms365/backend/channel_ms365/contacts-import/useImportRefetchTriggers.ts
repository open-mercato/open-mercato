import * as React from 'react'
import { STALE_SWEEP_ERROR_PREFIX } from '@open-mercato/core/modules/progress/lib/progressService'
import type { ProgressJobDto } from '@open-mercato/ui/backend/progress/useProgressPoll'
import { CONTACT_IMPORT_RUNNING_ABANDON_SECONDS } from '../../../lib/contact-import-bounds'

export type ImportRefetchReason = 'terminal' | 'stale' | 'disappeared' | 'abandon_recheck'

export const DISAPPEARED_JOB_RECHECK_DELAY_MS = (CONTACT_IMPORT_RUNNING_ABANDON_SECONDS + 15) * 1000

function isTerminalJob(job: ProgressJobDto): boolean {
  return job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled'
}

export function isStaleSweptJob(job: Pick<ProgressJobDto, 'status' | 'errorMessage'>): boolean {
  return job.status === 'failed'
    && typeof job.errorMessage === 'string'
    && job.errorMessage.startsWith(STALE_SWEEP_ERROR_PREFIX)
}

export function findProgressJob(
  progressJobId: string | null,
  activeJobs: ProgressJobDto[],
  recentlyCompleted: ProgressJobDto[],
): ProgressJobDto | null {
  if (!progressJobId) return null
  return activeJobs.find((job) => job.id === progressJobId)
    ?? recentlyCompleted.find((job) => job.id === progressJobId)
    ?? null
}

export function useProgressJobRefetchTriggers(input: {
  progressJobId: string | null
  activeJobs: ProgressJobDto[]
  recentlyCompleted: ProgressJobDto[]
  onRefetch: (reason: ImportRefetchReason) => void
}): ProgressJobDto | null {
  const { progressJobId, activeJobs, recentlyCompleted, onRefetch } = input
  const job = findProgressJob(progressJobId, activeJobs, recentlyCompleted)
  const seenRef = React.useRef(false)
  const lastTriggerRef = React.useRef<string | null>(null)
  const trackedIdRef = React.useRef<string | null>(progressJobId)
  const onRefetchRef = React.useRef(onRefetch)
  onRefetchRef.current = onRefetch
  const recheckTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearRecheck = React.useCallback(() => {
    if (recheckTimerRef.current === null) return
    clearTimeout(recheckTimerRef.current)
    recheckTimerRef.current = null
  }, [])

  if (trackedIdRef.current !== progressJobId) {
    trackedIdRef.current = progressJobId
    seenRef.current = false
    lastTriggerRef.current = null
  }

  const jobStatus = job?.status ?? null
  const jobFinishedAt = job?.finishedAt ?? null
  const jobStale = job ? isStaleSweptJob(job) : false
  const jobTerminal = job ? isTerminalJob(job) : false

  React.useEffect(() => clearRecheck, [clearRecheck, progressJobId])

  React.useEffect(() => {
    if (!progressJobId) return
    if (jobStatus) {
      clearRecheck()
      seenRef.current = true
      if (!jobTerminal) {
        lastTriggerRef.current = null
        return
      }
      const key = `${progressJobId}:${jobStatus}:${jobFinishedAt ?? ''}`
      if (lastTriggerRef.current === key) return
      lastTriggerRef.current = key
      onRefetchRef.current(jobStale ? 'stale' : 'terminal')
      return
    }
    if (!seenRef.current) return
    const key = `${progressJobId}:gone`
    if (lastTriggerRef.current === key) return
    lastTriggerRef.current = key
    onRefetchRef.current('disappeared')
    clearRecheck()
    recheckTimerRef.current = setTimeout(() => {
      recheckTimerRef.current = null
      onRefetchRef.current('abandon_recheck')
    }, DISAPPEARED_JOB_RECHECK_DELAY_MS)
  }, [clearRecheck, jobFinishedAt, jobStale, jobStatus, jobTerminal, progressJobId])

  return job
}

export function useRefetchOnVisible(enabled: boolean, onRefetch: () => void): void {
  const onRefetchRef = React.useRef(onRefetch)
  onRefetchRef.current = onRefetch
  React.useEffect(() => {
    if (!enabled || typeof document === 'undefined') return
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') onRefetchRef.current()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [enabled])
}
