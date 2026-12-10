import type { TourStateResponse, TourStateStatus } from '../../data/validators'

export type TourProgress = {
  status: TourStateStatus
  stepIndex: number
}

export type ConflictResolution = 'resend' | 'adopt'

const STATUS_RANK: Record<TourStateStatus, number> = {
  in_progress: 0,
  dismissed: 1,
  completed: 2,
}

export function compareTourProgress(left: TourProgress, right: TourProgress): number {
  const byStatus = STATUS_RANK[left.status] - STATUS_RANK[right.status]
  if (byStatus !== 0) return byStatus
  if (left.status !== 'in_progress') return 0
  return left.stepIndex - right.stepIndex
}

export function serverProgress(
  server: TourStateResponse,
  steps: ReadonlyArray<{ key: string }>,
): TourProgress {
  const index = server.stepKey ? steps.findIndex((step) => step.key === server.stepKey) : 0
  return { status: server.status, stepIndex: Math.max(0, index) }
}

export function resolveTourConflict(
  local: TourProgress,
  server: TourStateResponse | null,
  steps: ReadonlyArray<{ key: string }>,
): ConflictResolution {
  if (!server) return 'resend'
  return compareTourProgress(local, serverProgress(server, steps)) > 0 ? 'resend' : 'adopt'
}
