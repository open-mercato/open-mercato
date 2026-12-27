"use client"

import { Check, ChevronRight, Minus, X } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useT } from '@open-mercato/shared/lib/i18n/context'

const ACTIVE_STAGE_INDEX: Record<string, number> = {
  draft: 0,
  submitted: 0,
  in_review: 1,
  info_requested: 1,
  approved: 2,
  awaiting_return: 3,
  received: 3,
  inspecting: 3,
}

const CANCELLED_COMPLETED_STAGE_COUNT: Record<string, number> = {
  draft: 0,
  submitted: 1,
  in_review: 1,
  info_requested: 1,
  approved: 3,
  awaiting_return: 3,
  received: 3,
  inspecting: 3,
}

export type ClaimStageTransitionEvent = {
  kind: string
  payload?: Record<string, unknown> | null
  createdAt?: string | null
}

export type ClaimStageProgressProps = {
  status: string | null | undefined
  submittedAt?: string | null
  resolvedAt?: string | null
  closedAt?: string | null
  events?: readonly ClaimStageTransitionEvent[]
}

type StageStepState = 'completed' | 'active' | 'pending' | 'ended' | 'closed'

type StageStep = {
  id: string
  label: string
  state: StageStepState
}

function findLastStatusChange(
  events: readonly ClaimStageTransitionEvent[] | undefined,
  toStatus: string,
): { from: string | null; createdAt: string | null } | null {
  if (!events?.length) return null
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.kind !== 'status_changed' || event.payload?.to !== toStatus) continue
    return {
      from: typeof event.payload?.from === 'string' ? event.payload.from : null,
      createdAt: typeof event.createdAt === 'string' ? event.createdAt : null,
    }
  }
  return null
}

function resolveClosureOrigin(
  events: readonly ClaimStageTransitionEvent[] | undefined,
  closedAt: string | null | undefined,
): string | null {
  const closure = findLastStatusChange(events, 'closed')
  if (!closure) return null
  const closedAtMs = closedAt ? Date.parse(closedAt) : Number.NaN
  if (Number.isNaN(closedAtMs)) return closure.from
  const closureAtMs = closure.createdAt ? Date.parse(closure.createdAt) : Number.NaN
  if (Number.isNaN(closureAtMs) || closureAtMs < closedAtMs) return null
  return closure.from
}

export function ClaimStageProgress({
  status,
  submittedAt,
  resolvedAt,
  closedAt,
  events,
}: ClaimStageProgressProps) {
  const t = useT()
  const normalizedStatus = status ?? 'draft'
  const baseStages = [
    { id: 'intake', label: t('warranty_claims.detail.stage.intake', 'Intake') },
    { id: 'review', label: t('warranty_claims.detail.stage.review', 'Review') },
    { id: 'approved', label: t('warranty_claims.detail.stage.approved', 'Approved') },
    { id: 'goods_in', label: t('warranty_claims.detail.stage.goodsIn', 'Goods-in') },
    { id: 'resolved', label: t('warranty_claims.detail.stage.resolved', 'Resolved') },
  ]

  let steps: StageStep[]
  if (normalizedStatus === 'resolved') {
    steps = baseStages.map((stage) => ({ ...stage, state: 'completed' }))
  } else if (normalizedStatus === 'rejected') {
    steps = [
      ...baseStages.slice(0, 2).map((stage) => ({ ...stage, state: 'completed' as const })),
      { id: 'rejected', label: t('warranty_claims.status.rejected', 'Rejected'), state: 'ended' },
    ]
  } else if (normalizedStatus === 'cancelled') {
    const stoppedAt = findLastStatusChange(events, 'cancelled')?.from ?? null
    const completedCount = stoppedAt !== null && stoppedAt in CANCELLED_COMPLETED_STAGE_COUNT
      ? CANCELLED_COMPLETED_STAGE_COUNT[stoppedAt]
      : submittedAt ? 1 : 0
    steps = [
      ...baseStages.slice(0, completedCount).map((stage) => ({ ...stage, state: 'completed' as const })),
      { id: 'cancelled', label: t('warranty_claims.status.cancelled', 'Cancelled'), state: 'ended' },
    ]
  } else if (normalizedStatus === 'closed') {
    const closureOrigin = resolveClosureOrigin(events, closedAt)
    if (closureOrigin === 'rejected') {
      steps = [
        ...baseStages.slice(0, 2).map((stage) => ({ ...stage, state: 'completed' as const })),
        { id: 'rejected', label: t('warranty_claims.status.rejected', 'Rejected'), state: 'ended' },
      ]
    } else if (closureOrigin === 'resolved' || (!closureOrigin && Boolean(resolvedAt))) {
      steps = baseStages.map((stage) => ({ ...stage, state: 'completed' }))
    } else {
      const completedCount = submittedAt ? 1 : 0
      steps = [
        ...baseStages.slice(0, completedCount).map((stage) => ({ ...stage, state: 'completed' as const })),
        { id: 'closed', label: t('warranty_claims.status.closed', 'Closed'), state: 'closed' },
      ]
    }
  } else {
    const currentIndex = ACTIVE_STAGE_INDEX[normalizedStatus] ?? 0
    steps = baseStages.map((stage, index) => ({
      ...stage,
      state: index < currentIndex ? 'completed' : index === currentIndex ? 'active' : 'pending',
    }))
  }

  return (
    <div className="border-t border-border bg-muted/30 px-8 py-3">
      <ol className="flex flex-wrap items-center gap-2">
        {steps.map((step, index) => {
          const completed = step.state === 'completed'
          const active = step.state === 'active'
          const ended = step.state === 'ended'
          const closed = step.state === 'closed'
          return (
            <li
              key={step.id}
              className="flex min-w-0 items-center gap-2"
              data-stage-id={step.id}
              data-stage-state={step.state}
            >
              {index > 0 ? <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" /> : null}
              <span
                className={cn(
                  'flex size-6 items-center justify-center rounded-full border text-xs font-semibold',
                  completed && 'border-status-success-icon bg-status-success-icon text-status-success-bg',
                  active && 'border-accent-indigo bg-accent-indigo text-primary-foreground',
                  ended && 'border-status-error-icon bg-status-error-icon text-status-error-bg',
                  closed && 'border-status-neutral-icon bg-status-neutral-icon text-status-neutral-bg',
                  step.state === 'pending' && 'border-border bg-background text-muted-foreground',
                )}
              >
                {completed ? (
                  <Check className="size-4" aria-hidden />
                ) : ended ? (
                  <X className="size-4" aria-hidden />
                ) : closed ? (
                  <Minus className="size-4" aria-hidden />
                ) : (
                  index + 1
                )}
              </span>
              <span
                className={cn(
                  'truncate text-sm',
                  ended
                    ? 'font-semibold text-status-error-text'
                    : active || closed
                      ? 'font-semibold text-foreground'
                      : 'text-muted-foreground',
                )}
              >
                {step.label}
              </span>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
