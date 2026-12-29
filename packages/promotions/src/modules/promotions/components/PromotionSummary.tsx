'use client'

import * as React from 'react'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { promotionSummariesResponseSchema, type PromotionSummary } from '../data/validators'

type Summaries = ReadonlyMap<string, PromotionSummary>

export function usePromotionSummaries(ids: string, revision: number) {
  const [loaded, setLoaded] = React.useState<{ ids: string; revision: number; items: Summaries } | null>(null)

  React.useEffect(() => {
    if (!ids) return
    const controller = new AbortController()

    async function load() {
      let items: Summaries = new Map()
      try {
        const response = await apiCall('/api/promotions/summaries?' + new URLSearchParams({ ids }).toString(), {
          signal: controller.signal,
        })
        const parsed = promotionSummariesResponseSchema.safeParse(response.result)
        if (response.ok && parsed.success) {
          items = new Map(parsed.data.items.map((summary) => [summary.id, summary]))
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          reportTelemetryError(error, { module: 'promotions', code: 'promotions.summary_load_failed' })
        }
      }
      if (!controller.signal.aborted) setLoaded({ ids, revision, items })
    }

    void load()
    return () => controller.abort()
  }, [ids, revision])

  return loaded?.ids === ids && loaded.revision === revision ? loaded.items : null
}

type PromotionSummaryProps = {
  summary: PromotionSummary | undefined
  pending: boolean
  showCodeUsage?: boolean
}

export function PromotionSummaryMetrics({ summary, pending, showCodeUsage }: PromotionSummaryProps) {
  const t = useT()
  const locale = useLocale()
  const format = React.useMemo(() => new Intl.NumberFormat(locale), [locale])
  if (!summary) {
    return (
      <p className="text-sm text-muted-foreground">
        {pending
          ? t('promotions.summary.loading', 'Loading usage and details…')
          : t('promotions.summary.unavailable', 'Usage and details unavailable')}
      </p>
    )
  }

  const metrics = [
    { label: t('promotions.summary.uses', 'Uses'), value: summary.useCount },
    { label: t('promotions.summary.rules', 'Rules'), value: summary.ruleCount },
    { label: t('promotions.summary.benefits', 'Benefits'), value: summary.benefitCount },
    { label: t('promotions.summary.codes', 'Codes'), value: summary.codeCount },
  ]

  return (
    <div className="space-y-3">
      <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm" aria-label={t('promotions.summary.title', 'Usage and details')}>
        {metrics.map(({ label, value }) => (
          <div className="flex items-baseline gap-1.5" key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-medium tabular-nums">{format.format(value)}</dd>
          </div>
        ))}
      </dl>
      {showCodeUsage && summary.codes?.length ? (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">{t('promotions.summary.codeUses', 'Code uses')}</h3>
          <dl className="divide-y divide-border text-sm" aria-label={t('promotions.summary.codeUses', 'Code uses')}>
            {summary.codes.map((code) => (
              <div className="flex items-baseline justify-between gap-3 py-2" key={code.id}>
                <dt className="wrap-anywhere">{code.name}</dt>
                <dd className="font-medium tabular-nums">{format.format(code.useCount)}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}
    </div>
  )
}
