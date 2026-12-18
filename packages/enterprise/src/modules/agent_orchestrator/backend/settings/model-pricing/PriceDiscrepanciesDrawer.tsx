'use client'

import * as React from 'react'
import { Check, Scale, Undo2, X } from 'lucide-react'
import { Drawer, DrawerBody, DrawerContent, DrawerHeader, DrawerTitle } from '@open-mercato/ui/primitives/drawer'
import { Button } from '@open-mercato/ui/primitives/button'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import type { PricingDiscrepancyView } from '../../../lib/pricing/discrepancies'
import { formatDateTime } from '../../../components/types'
import { formatRate } from './pricingView'

export const DISCREPANCIES_URL = '/api/agent_orchestrator/pricing/discrepancies'

type StatusFilter = 'open' | 'accepted' | 'dismissed' | 'outdated'
const FILTERS: StatusFilter[] = ['open', 'accepted', 'dismissed', 'outdated']

const STATUS_VARIANT: Record<string, StatusBadgeVariant> = {
  open: 'warning',
  accepted: 'success',
  dismissed: 'neutral',
  outdated: 'neutral',
}

type Props = {
  open: boolean
  canManage: boolean
  onOpenChange: (open: boolean) => void
  onChanged: () => void
}

export function PriceDiscrepanciesDrawer({ open, canManage, onOpenChange, onChanged }: Props) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const [filter, setFilter] = React.useState<StatusFilter>('open')
  const [items, setItems] = React.useState<PricingDiscrepancyView[] | null>(null)
  const [failed, setFailed] = React.useState(false)
  const [busyId, setBusyId] = React.useState<string | null>(null)
  const { runMutation, retryLastMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: 'agent_orchestrator.pricing.discrepancies',
  })

  const loadSeq = React.useRef(0)
  const load = React.useCallback(async (status: StatusFilter) => {
    const seq = ++loadSeq.current
    setItems(null)
    setFailed(false)
    const call = await apiCall<{ items?: PricingDiscrepancyView[] }>(`${DISCREPANCIES_URL}?status=${status}&limit=100`)
    if (seq !== loadSeq.current) return
    if (call.ok) setItems(call.result?.items ?? [])
    else setFailed(true)
  }, [])

  React.useEffect(() => {
    if (open) void load(filter)
  }, [open, filter, load])

  const review = React.useCallback(
    async (item: PricingDiscrepancyView, status: 'accepted' | 'dismissed' | 'open') => {
      setBusyId(item.id)
      try {
        await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(buildOptimisticLockHeader(item.updatedAt), () =>
              apiCallOrThrow(`${DISCREPANCIES_URL}/${encodeURIComponent(item.id)}`, {
                method: 'PATCH',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ status }),
              }),
            ),
          context: { contextId: 'agent_orchestrator.pricing.discrepancies', retryLastMutation, discrepancyId: item.id },
          mutationPayload: { id: item.id, status },
        })
        flash(t(`agent_orchestrator.pricing.discrepancies.flash.${status}`), 'success')
        await load(filter)
        onChanged()
      } catch (error) {
        if (!surfaceRecordConflict(error, t)) flash(t('agent_orchestrator.pricing.discrepancies.flash.error', 'Could not update the discrepancy.'), 'error')
      } finally {
        setBusyId(null)
      }
    },
    [runMutation, retryLastMutation, t, load, filter, onChanged],
  )

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent side="right">
        <DrawerHeader leading={<Scale className="size-5" />}>
          <DrawerTitle>{t('agent_orchestrator.pricing.discrepancies.title', 'Price discrepancies')}</DrawerTitle>
          <p className="text-sm text-muted-foreground">
            {t(
              'agent_orchestrator.pricing.discrepancies.description',
              'Meters where LiteLLM (used for costing) and models.dev (cross-check) disagree. Accept keeps the LiteLLM price; add an override when the other one is right.',
            )}
          </p>
        </DrawerHeader>
        <DrawerBody className="space-y-4">
          <SegmentedControl value={filter} onValueChange={(value) => setFilter(value as StatusFilter)}>
            {FILTERS.map((entry) => (
              <SegmentedControlItem key={entry} value={entry}>
                {t(`agent_orchestrator.pricing.discrepancies.status.${entry}`)}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
          {failed ? <p className="text-sm text-status-error-text">{t('agent_orchestrator.pricing.discrepancies.loadError', 'Could not load discrepancies.')}</p> : null}
          {!items && !failed ? <Spinner /> : null}
          {items && items.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('agent_orchestrator.pricing.discrepancies.empty', 'Nothing here.')}</p>
          ) : null}
          <ul className="space-y-2">
            {(items ?? []).map((item) => (
              <li key={item.id} className="space-y-2 rounded-lg border border-border bg-card p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs text-muted-foreground">{item.provider}</p>
                    <p className="truncate font-mono text-sm text-foreground">{item.model}</p>
                  </div>
                  <StatusBadge variant={STATUS_VARIANT[item.status] ?? 'neutral'} dot>
                    {t(`agent_orchestrator.pricing.discrepancies.status.${item.status}`, item.status)}
                  </StatusBadge>
                </div>
                <dl className="grid grid-cols-3 gap-2 text-sm">
                  <div>
                    <dt className="text-xs text-muted-foreground">{t(`agent_orchestrator.pricing.meter.${item.meter}`, item.meter)}</dt>
                    <dd className="font-medium tabular-nums text-status-warning-text">±{new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(item.diffPct)}%</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t(`agent_orchestrator.pricing.source.${item.primarySource}`, item.primarySource)}</dt>
                    <dd className="tabular-nums text-foreground">{formatRate(item.primaryValue, locale)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{t(`agent_orchestrator.pricing.source.${item.checkSource}`, item.checkSource)}</dt>
                    <dd className="tabular-nums text-foreground">{formatRate(item.checkValue, locale)}</dd>
                  </div>
                </dl>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">
                    {t('agent_orchestrator.pricing.discrepancies.detected', 'Detected {date}', { date: formatDateTime(item.detectedAt, locale, dateLocaleSettings) ?? '—' })}
                  </span>
                  {canManage ? (
                    <div className="flex items-center gap-1">
                      {item.status === 'open' ? (
                        <>
                          <Button size="sm" variant="outline" disabled={busyId === item.id} onClick={() => void review(item, 'dismissed')}>
                            <X className="size-4" />
                            {t('agent_orchestrator.pricing.discrepancies.dismiss', 'Dismiss')}
                          </Button>
                          <Button size="sm" disabled={busyId === item.id} onClick={() => void review(item, 'accepted')}>
                            <Check className="size-4" />
                            {t('agent_orchestrator.pricing.discrepancies.accept', 'Accept')}
                          </Button>
                        </>
                      ) : item.status !== 'outdated' ? (
                        <Button size="sm" variant="ghost" disabled={busyId === item.id} onClick={() => void review(item, 'open')}>
                          <Undo2 className="size-4" />
                          {t('agent_orchestrator.pricing.discrepancies.reopen', 'Reopen')}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  )
}

export default PriceDiscrepanciesDrawer
