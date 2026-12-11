"use client"
import * as React from 'react'
import { apiCall } from '../utils/apiCall'
import { useAppEvent } from '../injection/useAppEvent'
import { subscribeProgressUpdate } from '@open-mercato/shared/lib/frontend/progressEvents'
import type { ProgressJobDto, UseProgressPollResult } from './useProgressPoll'
import { applyLocalProgressUpdate, isLocalProgressJob } from './useProgressPoll'

const SSE_PROGRESS_SYNC_INTERVAL = 5000
const SSE_PROGRESS_IDLE_RECONCILE_INTERVAL = 30000

function isVisibleProgressJob(job: ProgressJobDto): boolean {
  return job.meta?.hiddenFromTopBar !== true
}

function isActiveStatus(status: ProgressJobDto['status']): boolean {
  return status === 'pending' || status === 'running'
}

function isTerminalStatus(status: ProgressJobDto['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export function useProgressSse(): UseProgressPollResult {
  const [activeJobs, setActiveJobs] = React.useState<ProgressJobDto[]>([])
  const [recentlyCompleted, setRecentlyCompleted] = React.useState<ProgressJobDto[]>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)

  const nextUpdateRefreshAt = React.useRef(0)

  const fetchJobs = React.useCallback(async () => {
    try {
      const result = await apiCall<{ active: ProgressJobDto[]; recentlyCompleted: ProgressJobDto[] }>(
        '/api/progress/active',
      )
      if (result.ok && result.result) {
        setActiveJobs((prev) => [
          ...prev.filter((job) => isLocalProgressJob(job) && isActiveStatus(job.status)),
          ...result.result!.active.filter(isVisibleProgressJob),
        ])
        setRecentlyCompleted((prev) => [
          ...prev.filter((job) => isLocalProgressJob(job) && isTerminalStatus(job.status)),
          ...result.result!.recentlyCompleted.filter(isVisibleProgressJob),
        ].slice(0, 10))
        setError(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch progress')
    } finally {
      setIsLoading(false)
    }
  }, [])

  const refresh = React.useCallback(() => {
    void fetchJobs()
  }, [fetchJobs])

  React.useEffect(() => {
    void fetchJobs()
  }, [fetchJobs])

  // The cross-process bridge (packages/events/src/bridge.ts) delivers
  // broadcast events over Postgres LISTEN/NOTIFY, which has no replay: a
  // notify published during a listener reconnect window is lost for good.
  // Poll fast while a job is active, and fall back to a slow reconciliation
  // poll while idle so a missed `progress.job.created` still surfaces.
  // See `.ai/lessons/worker-emitted-progress-needs-polling-fallback-even.md`.
  const hasActiveJobs = activeJobs.length > 0

  React.useEffect(() => {
    let interval: ReturnType<typeof setInterval> | null = null

    const startInterval = () => {
      if (interval) clearInterval(interval)
      if (document.hidden) return
      interval = setInterval(() => {
        void fetchJobs()
      }, hasActiveJobs ? SSE_PROGRESS_SYNC_INTERVAL : SSE_PROGRESS_IDLE_RECONCILE_INTERVAL)
    }

    startInterval()

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (interval) {
          clearInterval(interval)
          interval = null
        }
      } else {
        void fetchJobs()
        startInterval()
      }
    }

    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      if (interval) clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [fetchJobs, hasActiveJobs])

  React.useEffect(() => {
    return subscribeProgressUpdate((detail) => {
      applyLocalProgressUpdate(detail, setActiveJobs, setRecentlyCompleted)
    })
  }, [])

  useAppEvent(
    'progress.job.updated',
    (event) => {
      const payload = event.payload as Partial<ProgressJobDto> & { jobId?: string }
      const jobId = payload?.jobId
      const knownJob = activeJobs.some((job) => job.id === jobId && !isLocalProgressJob(job))
      if (!knownJob || (payload.status && isTerminalStatus(payload.status))) {
        const now = Date.now()
        if (now >= nextUpdateRefreshAt.current) {
          nextUpdateRefreshAt.current = now + SSE_PROGRESS_SYNC_INTERVAL
          void fetchJobs()
        }
        return
      }

<<<<<<< HEAD
      setActiveJobs((prev) =>
        upsertJob(prev, job),
      )
=======
      setActiveJobs((prev) => prev.flatMap((job) => {
        if (job.id !== jobId || isLocalProgressJob(job)) return [job]
        if (payload.meta?.hiddenFromTopBar === true) return []
        return [{
          ...job,
          status: payload.status ?? job.status,
          progressPercent: payload.progressPercent ?? job.progressPercent,
          processedCount: payload.processedCount ?? job.processedCount,
          totalCount: payload.totalCount === undefined ? job.totalCount : payload.totalCount,
          etaSeconds: payload.etaSeconds === undefined ? job.etaSeconds : payload.etaSeconds,
          startedAt: payload.startedAt ?? job.startedAt,
          cancellable: payload.cancellable ?? job.cancellable,
        }]
      }))
>>>>>>> 3b924079dc (fix(progress): scope top-bar jobs to the signed-in user (#12350))
    },
    [fetchJobs],
  )

  useAppEvent('progress.job.created', () => {
    void fetchJobs()
  }, [fetchJobs])

  useAppEvent('progress.job.started', () => {
    void fetchJobs()
  }, [fetchJobs])

  useAppEvent('progress.job.completed', () => {
    void fetchJobs()
  }, [fetchJobs])

  useAppEvent('progress.job.failed', () => {
    void fetchJobs()
  }, [fetchJobs])

  useAppEvent('progress.job.cancelled', () => {
    void fetchJobs()
  }, [fetchJobs])

  useAppEvent('om:bridge:reconnected', () => {
    void fetchJobs()
  }, [fetchJobs])

  React.useEffect(() => {
    const onFocus = () => {
      void fetchJobs()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [fetchJobs])

  return { activeJobs, recentlyCompleted, isLoading, error, refresh }
}
