"use client"

import * as React from 'react'
import { ArrowUpRight, EyeOff, Handshake } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDate } from '@open-mercato/ui/primitives/date-format'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { ErrorMessage } from '@open-mercato/ui/backend/detail/ErrorMessage'
import { LoadingMessage } from '@open-mercato/ui/backend/detail/LoadingMessage'
import { isOpenDealStatus } from '../../lib/dealStatus'
import { useDealStatusVocabulary } from '../hooks/useDealStatusVocabulary'
import type { DealSummary } from '../formConfig'
import { formatCurrency } from './utils'

type ActiveDealCardProps = {
  deals: DealSummary[]
  onHide?: () => void
}

type PipelineStageOption = {
  id: string
  label: string
}

export function ActiveDealCard({ deals, onHide }: ActiveDealCardProps) {
  const t = useT()
  const locale = useLocale()
  const { vocabulary, isLoading: vocabularyLoading, isError: vocabularyError } = useDealStatusVocabulary()
  const [pipelineStages, setPipelineStages] = React.useState<PipelineStageOption[]>([])

  const activeDeals = React.useMemo(
    () => deals.filter((d) => isOpenDealStatus(d.status, vocabulary)),
    [deals, vocabulary],
  )

  const topDeal = React.useMemo(() => {
    if (activeDeals.length === 0) return null
    return [...activeDeals].sort((a, b) => {
      const va = typeof a.valueAmount === 'number' ? a.valueAmount : parseFloat(String(a.valueAmount ?? '0'))
      const vb = typeof b.valueAmount === 'number' ? b.valueAmount : parseFloat(String(b.valueAmount ?? '0'))
      return vb - va
    })[0]
  }, [activeDeals])

  React.useEffect(() => {
    let active = true

    if (vocabularyLoading || vocabularyError || !topDeal?.pipelineId) {
      setPipelineStages([])
      return () => {
        active = false
      }
    }

    readApiResultOrThrow<{ items?: Array<Record<string, unknown>> }>(
      `/api/customers/pipeline-stages?pipelineId=${encodeURIComponent(topDeal.pipelineId)}`,
    )
      .then((payload) => {
        if (!active) return
        const nextStages = (Array.isArray(payload?.items) ? payload.items : [])
          .map((item) => {
            const id = typeof item.id === 'string' ? item.id : null
            const label = typeof item.label === 'string' ? item.label.trim() : ''
            if (!id || label.length === 0) return null
            return { id, label }
          })
          .filter((stage): stage is PipelineStageOption => stage !== null)
        setPipelineStages(nextStages)
      })
      .catch(() => {
        if (!active) return
        setPipelineStages([])
      })

    return () => {
      active = false
    }
  }, [topDeal?.pipelineId, vocabularyError, vocabularyLoading])

  if (vocabularyLoading || vocabularyError || !topDeal) {
    return (
      <div className="rounded-lg border bg-card p-5">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Handshake className="size-4" />
          {t('customers.companies.dashboard.activeDeal', 'Active deal')}
        </h3>
        {vocabularyLoading ? (
          <LoadingMessage label={t('customers.deals.kanban.filter.status.loading', 'Loading statuses…')} />
        ) : vocabularyError ? (
          <ErrorMessage label={t('customers.settings.dealStatusVocabulary.errorLoad', 'Failed to load deal status vocabulary.')} />
        ) : <p className="mt-3 text-sm text-muted-foreground">
          {t('customers.companies.dashboard.noDeals', 'No active deals')}
        </p>}
      </div>
    )
  }

  const amount = typeof topDeal.valueAmount === 'number'
    ? topDeal.valueAmount
    : parseFloat(String(topDeal.valueAmount ?? '0'))

  const currentStage = topDeal.pipelineStage ?? null
  const stageIndex =
    topDeal.pipelineStageId && pipelineStages.length > 0
      ? pipelineStages.findIndex((stage) => stage.id === topDeal.pipelineStageId)
      : currentStage
        ? pipelineStages.findIndex((stage) => stage.label.toLowerCase() === currentStage.toLowerCase())
        : -1
  const hasPipelineProgress = pipelineStages.length > 0 && stageIndex >= 0

  return (
    <div className="group relative rounded-lg border bg-card p-5">
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Handshake className="size-4" />
          {t('customers.companies.dashboard.activeDeal', 'Active deal')}
        </h3>
        <div className="flex items-center gap-1">
          {onHide && (
            <IconButton
              type="button"
              variant="ghost"
              size="xs"
              onClick={onHide}
              className="opacity-0 transition-opacity group-hover:opacity-60"
              aria-label={t('customers.companies.dashboard.hideTile', 'Hide tile')}
            >
              <EyeOff className="size-3.5" />
            </IconButton>
          )}
          <ArrowUpRight className="size-4 text-muted-foreground" />
        </div>
      </div>

      <div className="mt-3">
        <p className="font-semibold text-foreground">{topDeal.title}</p>
        {topDeal.createdAt && (
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('customers.companies.dashboard.created', 'Created')} {formatDisplayDate(topDeal.createdAt, locale)}
          </p>
        )}

        {/* Pipeline stage progress bar */}
        {currentStage && hasPipelineProgress && (
          <div className="mt-3">
            <div className="flex gap-1">
              {pipelineStages.map((stage, idx) => (
                <div key={stage.id} className="flex-1">
                  <div
                    className={cn(
                      'h-1.5 rounded-full',
                      idx <= stageIndex ? 'bg-primary' : 'bg-muted',
                    )}
                  />
                  <p className={cn(
                    'mt-1 text-xs',
                    idx <= stageIndex ? 'font-medium text-foreground' : 'text-muted-foreground',
                  )}>
                    {stage.label}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}
        {currentStage && !hasPipelineProgress && (
          <div className="mt-2">
            <Badge variant="outline" className="text-xs">{currentStage}</Badge>
          </div>
        )}

        {Number.isFinite(amount) && amount > 0 && (
          <p className="mt-2 text-lg font-bold text-foreground">
            {formatCurrency(amount, topDeal.valueCurrency)}
            <span className="ml-1.5 text-xs font-normal text-muted-foreground">
              {t('customers.companies.dashboard.potentialValue', 'potential value')}
            </span>
          </p>
        )}
      </div>
    </div>
  )
}
