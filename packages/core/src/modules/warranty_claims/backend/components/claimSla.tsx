"use client"

import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatRelativeTime } from '@open-mercato/shared/lib/time'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'

export type ClaimSlaTier = 'none' | 'ok' | 'at_risk' | 'overdue' | 'paused'

export type ClaimSlaState = {
  tier: ClaimSlaTier
  dueAt: Date | null
  pausedAt: Date | null
}

const SLA_TERMINAL_STATUSES = new Set(['draft', 'resolved', 'closed', 'rejected', 'cancelled'])
const SLA_CLOCK_INTERVAL_MS = 30_000
const slaClockListeners = new Set<() => void>()
let slaClockNow = Date.now()
let slaClockInterval: ReturnType<typeof setInterval> | null = null

function subscribeSlaClock(listener: () => void): () => void {
  slaClockListeners.add(listener)
  if (!slaClockInterval) {
    slaClockNow = Date.now()
    slaClockInterval = setInterval(() => {
      slaClockNow = Date.now()
      for (const notify of slaClockListeners) notify()
    }, SLA_CLOCK_INTERVAL_MS)
  }
  return () => {
    slaClockListeners.delete(listener)
    if (slaClockListeners.size === 0 && slaClockInterval) {
      clearInterval(slaClockInterval)
      slaClockInterval = null
    }
  }
}

function useSlaClock(): number {
  return React.useSyncExternalStore(subscribeSlaClock, () => slaClockNow, () => 0)
}

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export function computeClaimSlaState(input: {
  slaDueAt?: string | null
  slaPausedAt?: string | null
  slaAtRiskAt?: string | null
  status?: string | null
  now?: number
}): ClaimSlaState {
  const dueAt = parseDate(input.slaDueAt)
  const pausedAt = parseDate(input.slaPausedAt)
  const status = typeof input.status === 'string' ? input.status : ''
  if (!dueAt || SLA_TERMINAL_STATUSES.has(status)) {
    return { tier: 'none', dueAt, pausedAt }
  }
  if (pausedAt) return { tier: 'paused', dueAt, pausedAt }
  const now = input.now ?? Date.now()
  if (now >= dueAt.getTime()) return { tier: 'overdue', dueAt, pausedAt }
  const slaAtRiskAt = parseDate(input.slaAtRiskAt)
  if (slaAtRiskAt && now >= slaAtRiskAt.getTime()) return { tier: 'at_risk', dueAt, pausedAt }
  return { tier: 'ok', dueAt, pausedAt }
}

const SLA_TIER_TEXT_CLASSES: Record<Exclude<ClaimSlaTier, 'none' | 'paused'>, string> = {
  ok: 'text-sm text-muted-foreground',
  at_risk: 'text-sm font-medium text-status-warning-text',
  overdue: 'text-sm font-medium text-status-error-text',
}

export function ClaimSlaIndicator({
  slaDueAt,
  slaPausedAt,
  slaAtRiskAt,
  status,
  className,
}: {
  slaDueAt?: string | null
  slaPausedAt?: string | null
  slaAtRiskAt?: string | null
  status?: string | null
  className?: string
}) {
  const t = useT()
  const locale = useLocale()
  const now = useSlaClock()
  const state = computeClaimSlaState({ slaDueAt, slaPausedAt, slaAtRiskAt, status, now })
  if (state.tier === 'none') {
    return <span className={className ?? 'text-sm text-muted-foreground'}>{t('warranty_claims.common.noValue')}</span>
  }
  if (state.tier === 'paused') {
    return (
      <StatusBadge variant="neutral" dot className={className}>
        {t('warranty_claims.sla.paused')}
      </StatusBadge>
    )
  }
  const relative = formatRelativeTime(state.dueAt ? state.dueAt.toISOString() : null, { locale })
  const absolute = formatDisplayDateTime(state.dueAt ? state.dueAt.toISOString() : null)
  const prefix =
    state.tier === 'overdue'
      ? `${t('warranty_claims.sla.overdue')} — `
      : state.tier === 'at_risk'
        ? `${t('warranty_claims.sla.atRisk')} — `
        : ''
  return (
    <span className={className ?? SLA_TIER_TEXT_CLASSES[state.tier]} title={absolute ?? undefined}>
      {prefix}
      {relative ?? t('warranty_claims.common.noValue')}
    </span>
  )
}
