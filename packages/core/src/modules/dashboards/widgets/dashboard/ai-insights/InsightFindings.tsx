"use client"

import * as React from 'react'
import Link from 'next/link'
import { ListChecks, MessageSquareText, Pin, TrendingDown, TrendingUp } from 'lucide-react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { AI_ASSISTANT_LAUNCHER_OPEN_EVENT, type AiAssistantLauncherOpenDetail } from '@open-mercato/ui/ai'
import { requestDashboardWidgetPin } from '@open-mercato/ui/backend/dashboard'
import type { InsightFinding, InsightMetric } from '../../../lib/insights'

type TranslateFn = ReturnType<typeof useT>

export const FINDING_PIN_WIDGET: Record<InsightMetric['key'], string> = {
  revenue: 'dashboards.analytics.revenueKpi',
  orders: 'dashboards.analytics.ordersKpi',
  aov: 'dashboards.analytics.aovKpi',
  new_customers: 'dashboards.analytics.newCustomersKpi',
}

function formatPercent(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(Math.abs(value))
}

export function describeFinding(finding: InsightFinding, metricLabel: string, t: TranslateFn, locale?: string): string {
  const params = { metric: metricLabel, periods: finding.periods ?? 0, delta: formatPercent(finding.deltaPct ?? 0, locale) }
  const up = finding.direction === 'up'
  if (finding.detector === 'period_change') {
    return up
      ? t('dashboards.widgets.aiInsights.findings.change.up', '{metric}: up {delta} versus the previous period.', params)
      : t('dashboards.widgets.aiInsights.findings.change.down', '{metric}: down {delta} versus the previous period.', params)
  }
  if (finding.rule === 'run') {
    return up
      ? t('dashboards.widgets.aiInsights.findings.shift.up', '{metric}: sustained rise, {periods} periods in a row above the usual level.', params)
      : t('dashboards.widgets.aiInsights.findings.shift.down', '{metric}: sustained drop, {periods} periods in a row below the usual level.', params)
  }
  if (finding.rule === 'near-limit') {
    return up
      ? t('dashboards.widgets.aiInsights.findings.nearLimit.up', '{metric}: three of the last four periods sit at the top of the typical range.', params)
      : t('dashboards.widgets.aiInsights.findings.nearLimit.down', '{metric}: three of the last four periods sit at the bottom of the typical range.', params)
  }
  return up
    ? t('dashboards.widgets.aiInsights.findings.outside.up', '{metric}: the latest period is unusually high, outside the typical range.', params)
    : t('dashboards.widgets.aiInsights.findings.outside.down', '{metric}: the latest period is unusually low, outside the typical range.', params)
}

/** One finding as a line: a trend icon in the status colour and the sentence. Shared by the brief and the insights widget. */
export function FindingLine({ direction, sentence, className }: { direction: InsightFinding['direction']; sentence: string; className?: string }) {
  const Icon = direction === 'up' ? TrendingUp : TrendingDown
  return (
    <span className={cn('flex min-w-0 items-start gap-3', className)} data-slot="finding-line">
      <Icon className={cn('mt-0.5 size-4 shrink-0', direction === 'up' ? 'text-status-success-icon' : 'text-status-warning-icon')} aria-hidden="true" />
      <span className="min-w-0 text-base leading-snug text-foreground">{sentence}</span>
    </span>
  )
}

function buildAskDetail(sentence: string, metricLabel: string, rangeLabel: string, t: TranslateFn): AiAssistantLauncherOpenDetail {
  const params = { finding: sentence, metric: metricLabel, range: rangeLabel }
  return {
    contextItems: [
      { label: metricLabel, detail: sentence },
      { label: t('dashboards.widgets.aiInsights.findings.ask.rangeChip', 'Range'), detail: rangeLabel },
    ],
    suggestions: [
      {
        label: t('dashboards.widgets.aiInsights.findings.ask.why', 'What caused this?'),
        prompt: t(
          'dashboards.widgets.aiInsights.findings.ask.whyPrompt',
          'Dashboard finding for {range}: "{finding}" What drove this change? Break it down by channel, product and customer.',
          params,
        ),
      },
      {
        label: t('dashboards.widgets.aiInsights.findings.ask.records', 'Which records are behind it?'),
        prompt: t(
          'dashboards.widgets.aiInsights.findings.ask.recordsPrompt',
          'List the {metric} records for {range} that explain this finding: "{finding}"',
          params,
        ),
      },
      {
        label: t('dashboards.widgets.aiInsights.findings.ask.next', 'What should I do next?'),
        prompt: t(
          'dashboards.widgets.aiInsights.findings.ask.nextPrompt',
          'Given this dashboard finding for {range}: "{finding}" Suggest three concrete next steps.',
          params,
        ),
      },
    ],
  }
}

export type InsightFindingsProps = {
  findings: InsightFinding[]
  metricLabel: (key: InsightMetric['key']) => string
  rangeLabel: string
  /** Address of the list behind a metric; the action is left out when the metric has none. */
  recordsHref?: (key: InsightMetric['key']) => string | null
}

export function InsightFindings({ findings, metricLabel, rangeLabel, recordsHref }: InsightFindingsProps) {
  const t = useT()
  const locale = useLocale()

  if (findings.length === 0) {
    return (
      <p className="text-sm text-muted-foreground" data-slot="insight-findings-empty">
        {t('dashboards.widgets.aiInsights.findings.none', 'No meaningful changes in this range. Every metric stays within its typical range.')}
      </p>
    )
  }

  return (
    <ul className="space-y-2" data-slot="insight-findings">
      {findings.map((finding) => {
        const label = metricLabel(finding.metricKey)
        const sentence = describeFinding(finding, label, t, locale)
        const href = recordsHref?.(finding.metricKey) ?? null
        return (
          <li key={finding.id} className="flex items-start justify-between gap-3 rounded-xl bg-muted/50 p-4" data-finding-id={finding.id}>
            <FindingLine direction={finding.direction} sentence={sentence} className="min-w-0" />
            <div className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
              {href ? (
                <IconButton asChild variant="ghost" size="sm" aria-label={t('dashboards.widgets.aiInsights.findings.actions.records', 'Show records')} title={t('dashboards.widgets.aiInsights.findings.actions.records', 'Show records')}>
                  <Link href={href}>
                    <ListChecks className="size-4" aria-hidden="true" />
                  </Link>
                </IconButton>
              ) : null}
              <IconButton
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t('dashboards.widgets.aiInsights.findings.actions.ask', 'Ask AI')}
                title={t('dashboards.widgets.aiInsights.findings.actions.ask', 'Ask AI')}
                onClick={() => {
                  window.dispatchEvent(new CustomEvent<AiAssistantLauncherOpenDetail>(AI_ASSISTANT_LAUNCHER_OPEN_EVENT, {
                    detail: buildAskDetail(sentence, label, rangeLabel, t),
                  }))
                }}
              >
                <MessageSquareText className="size-4" aria-hidden="true" />
              </IconButton>
              <IconButton
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t('dashboards.widgets.aiInsights.findings.actions.pin', 'Pin to dashboard')}
                title={t('dashboards.widgets.aiInsights.findings.actions.pin', 'Pin to dashboard')}
                onClick={() => requestDashboardWidgetPin({ widgetId: FINDING_PIN_WIDGET[finding.metricKey] })}
              >
                <Pin className="size-4" aria-hidden="true" />
              </IconButton>
            </div>
          </li>
        )
      })}
    </ul>
  )
}
