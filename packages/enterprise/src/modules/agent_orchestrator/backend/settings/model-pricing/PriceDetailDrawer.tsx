"use client"

import * as React from 'react'
import { CircleDollarSign, History, Plus } from 'lucide-react'
import {
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@open-mercato/ui/primitives/drawer'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Slider } from '@open-mercato/ui/primitives/slider'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { simulateCache } from '../../../lib/pricing/costCalculator'
import type { PriceRule } from '../../../lib/pricing/types'
import { formatCost, formatDateTime } from '../../../components/types'
import type { OverridePrefill } from './PriceOverrideDrawer'
import { SOURCE_TAG_VARIANT, formatRate, formatTokens, ruleConditionKeys, type CatalogItemView, type PriceVersionView } from './pricingView'

type Props = {
  item: CatalogItemView | null
  canManage: boolean
  onOpenChange: (open: boolean) => void
  onAddVersion: (prefill: OverridePrefill) => void
  onChanged: (() => void) | (() => Promise<void>)
}

function RulesTable({ rules, locale }: { rules: PriceRule[]; locale: string }) {
  const t = useT()
  return (
    <div className="overflow-hidden rounded-md border border-border">
      <table className="w-full text-sm">
        <thead className="bg-muted/50 text-xs text-muted-foreground">
          <tr>
            <th className="px-3 py-2 text-left font-medium">{t('agent_orchestrator.pricing.rules.meter')}</th>
            <th className="px-3 py-2 text-left font-medium">{t('agent_orchestrator.pricing.rules.when')}</th>
            <th className="px-3 py-2 text-right font-medium">{t('agent_orchestrator.pricing.rules.per1M')}</th>
          </tr>
        </thead>
        <tbody>
          {rules.map((rule, index) => {
            const conditions = ruleConditionKeys(rule, locale)
            return (
              <tr key={`${rule.meter}-${index}`} className="border-t border-border">
                <td className="px-3 py-2">{t(`agent_orchestrator.pricing.meter.${rule.meter}`)}</td>
                <td className="px-3 py-2 text-muted-foreground">
                  {conditions.length === 0
                    ? t('agent_orchestrator.pricing.condition.standard')
                    : conditions.map((condition) => t(condition.key, condition.values ?? {})).join(' · ')}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{formatRate(rule.usdPerMillion, locale)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function CacheSimulator({ version, locale }: { version: PriceVersionView; locale: string }) {
  const t = useT()
  const [promptTokens, setPromptTokens] = React.useState(50_000)
  const [calls, setCalls] = React.useState(20)
  const [outputTokens, setOutputTokens] = React.useState(500)
  const [hitRatio, setHitRatio] = React.useState(90)
  const result = simulateCache({
    promptTokens,
    callsPerWindow: calls,
    cacheHitRatio: hitRatio / 100,
    outputTokensPerCall: outputTokens,
    schedule: version,
  })
  const savedShare = result && result.withoutCacheMicros > 0 ? 1 - result.withCacheMicros / result.withoutCacheMicros : null
  const numberField = (id: string, label: string, value: number, onChange: (next: number) => void) => (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="number"
        min={0}
        value={value}
        onChange={(event) => onChange(Math.max(0, Number(event.target.value) || 0))}
      />
    </div>
  )
  return (
    <section className="space-y-3">
      <SectionHeader title={t('agent_orchestrator.pricing.simulator.title')} />
      <p className="text-sm text-muted-foreground">{t('agent_orchestrator.pricing.simulator.description')}</p>
      <div className="grid grid-cols-3 gap-3">
        {numberField('sim-prompt', t('agent_orchestrator.pricing.simulator.promptTokens'), promptTokens, setPromptTokens)}
        {numberField('sim-calls', t('agent_orchestrator.pricing.simulator.calls'), calls, setCalls)}
        {numberField('sim-output', t('agent_orchestrator.pricing.simulator.outputTokens'), outputTokens, setOutputTokens)}
      </div>
      <div className="space-y-2">
        <div className="flex items-center justify-between text-sm">
          <Label>{t('agent_orchestrator.pricing.simulator.hitRatio')}</Label>
          <span className="tabular-nums text-muted-foreground">{hitRatio}%</span>
        </div>
        <Slider min={0} max={100} step={5} value={[hitRatio]} onValueChange={(value) => setHitRatio(value[0] ?? 0)} />
      </div>
      {result ? (
        <div className="grid grid-cols-3 gap-3 rounded-md border border-border bg-muted/30 p-3 text-sm">
          <div>
            <div className="text-xs text-muted-foreground">{t('agent_orchestrator.pricing.simulator.withoutCache')}</div>
            <div className="text-base font-semibold tabular-nums">{formatCost(result.withoutCacheMicros, null, version.currency, locale)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t('agent_orchestrator.pricing.simulator.withCache')}</div>
            <div className="text-base font-semibold tabular-nums">{formatCost(result.withCacheMicros, null, version.currency, locale)}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t('agent_orchestrator.pricing.simulator.saved')}</div>
            <div className="text-base font-semibold tabular-nums text-status-success-text">
              {savedShare == null ? '—' : `${Math.round(savedShare * 100)}%`}
            </div>
          </div>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{t('agent_orchestrator.pricing.simulator.unavailable')}</p>
      )}
    </section>
  )
}

export function PriceDetailDrawer({ item, canManage, onOpenChange, onAddVersion, onChanged }: Props) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()
  const [versions, setVersions] = React.useState<PriceVersionView[] | null>(null)
  const [loadFailed, setLoadFailed] = React.useState(false)
  const [retirements, setRetirements] = React.useState<Array<{ modelKey: string; versionId: string }>>([])
  const { runMutation, retryLastMutation } = useGuardedMutation<Record<string, unknown>>({
    contextId: 'agent_orchestrator.pricing.detail',
  })

  const selectedKey = React.useRef<string | null>(null)
  const historySeq = React.useRef(0)
  const loadHistory = React.useCallback(async (target: Pick<CatalogItemView, 'key' | 'provider' | 'model'>) => {
    if (selectedKey.current !== target.key) return
    const seq = ++historySeq.current
    setVersions(null)
    setLoadFailed(false)
    const params = new URLSearchParams({ provider: target.provider, model: target.model })
    const call = await apiCall<{ items?: PriceVersionView[] }>(`/api/agent_orchestrator/pricing/history?${params.toString()}`).catch(() => null)
    if (selectedKey.current !== target.key || seq !== historySeq.current) return
    if (call?.ok) setVersions(call.result?.items ?? [])
    else setLoadFailed(true)
  }, [])

  const itemKey = item?.key ?? null
  const itemProvider = item?.provider ?? null
  const itemModel = item?.model ?? null
  React.useLayoutEffect(() => {
    selectedKey.current = itemKey
    if (itemKey && itemProvider && itemModel) void loadHistory({ key: itemKey, provider: itemProvider, model: itemModel })
    return () => { selectedKey.current = null }
  }, [itemKey, itemProvider, itemModel, loadHistory])

  const activeVersion = versions?.find((version) => version.id === item?.pricingVersionId)
  const retiringVersionId = retirements.find((retirement) => retirement.modelKey === itemKey)?.versionId ?? null
  const retiringActivePrice = retiringVersionId != null && retiringVersionId === item?.pricingVersionId
  const priceUnavailable = retiringActivePrice || Boolean(activeVersion?.retiredAt)
  const current = priceUnavailable ? null : activeVersion ?? null

  const retire = React.useCallback(async (version: PriceVersionView) => {
    if (!item || retiringVersionId) return
    const retirement = { modelKey: item.key, versionId: version.id }
    setRetirements((pending) => [...pending, retirement])
    try {
      try {
        await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(buildOptimisticLockHeader(version.updatedAt), () =>
              deleteCrud('agent_orchestrator/pricing/overrides', version.id),
            ),
          context: { contextId: 'agent_orchestrator.pricing.detail', retryLastMutation, versionId: version.id },
          mutationPayload: { id: version.id },
        })
      } catch (error) {
        if (!surfaceRecordConflict(error, t, { onRefresh: () => void loadHistory(item) })) {
          flash(t('agent_orchestrator.pricing.flash.retireError'), 'error')
        }
        return
      }
      flash(t('agent_orchestrator.pricing.flash.retired'), 'success')
      await Promise.all([loadHistory(item), onChanged()])
    } finally {
      setRetirements((pending) => pending.filter((entry) => entry !== retirement))
    }
  }, [item, retiringVersionId, runMutation, retryLastMutation, t, loadHistory, onChanged])

  return (
    <Drawer open={item != null} onOpenChange={onOpenChange}>
      <DrawerContent side="right">
        <DrawerHeader leading={<CircleDollarSign className="size-5" />}>
          <span className="text-xs font-medium uppercase tracking-wide text-brand-violet">{item?.provider}</span>
          <DrawerTitle className="font-mono">{item?.model}</DrawerTitle>
          {item && !priceUnavailable ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Tag variant={SOURCE_TAG_VARIANT[item.source] ?? 'neutral'}>{t(`agent_orchestrator.pricing.source.${item.source}`)}</Tag>
              <span>{t('agent_orchestrator.pricing.effectiveSince', 'In force since {date}', { date: formatDateTime(item.effectiveFrom, locale, dateLocaleSettings) ?? '—' })}</span>
              {item.contextWindow ? (
                <span>{t('agent_orchestrator.pricing.contextWindow', 'Context {tokens}', { tokens: formatTokens(item.contextWindow, locale) })}</span>
              ) : null}
            </div>
          ) : null}
        </DrawerHeader>
        <DrawerBody className="min-h-0 space-y-6 pb-6">
          {loadFailed ? <p className="text-sm text-status-error-text">{t('agent_orchestrator.pricing.historyError')}</p> : null}
          {!versions && !loadFailed ? <Spinner /> : null}
          {current ? (
            <section className="space-y-2">
              <SectionHeader title={t('agent_orchestrator.pricing.currentRules')} count={current.rules.length} />
              <RulesTable rules={current.rules} locale={locale} />
              {current.notes ? <p className="text-sm text-muted-foreground">{current.notes}</p> : null}
            </section>
          ) : null}
          {current ? <CacheSimulator key={current.id} version={current} locale={locale} /> : null}
          {versions && versions.length > 0 ? (
            <section className="space-y-2">
              <SectionHeader title={t('agent_orchestrator.pricing.history')} count={versions.length} />
              <ul className="space-y-2">
                {versions.map((version) => {
                  const input = version.rules.find((rule) => rule.meter === 'input' && !rule.when)
                  const output = version.rules.find((rule) => rule.meter === 'output' && !rule.when)
                  const inForce = version.id === current?.id
                  return (
                    <li key={version.id} className="flex items-center gap-3 rounded-md border border-border px-3 py-2 text-sm">
                      <History className="size-4 shrink-0 text-muted-foreground" />
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <Tag variant={SOURCE_TAG_VARIANT[version.source] ?? 'neutral'}>{t(`agent_orchestrator.pricing.source.${version.source}`)}</Tag>
                          {inForce ? <Tag variant="success">{t('agent_orchestrator.pricing.inForce')}</Tag> : null}
                          {version.retiredAt ? <Tag variant="neutral">{t('agent_orchestrator.pricing.retired')}</Tag> : null}
                          <span className="text-xs text-muted-foreground">{formatDateTime(version.effectiveFrom, locale, dateLocaleSettings)}</span>
                        </div>
                        <span className="tabular-nums text-muted-foreground">
                          {t('agent_orchestrator.pricing.inOut', 'in {input} · out {output}', {
                            input: formatRate(input?.usdPerMillion, locale),
                            output: formatRate(output?.usdPerMillion, locale),
                          })}
                        </span>
                      </div>
                      {canManage && version.source === 'override' && !version.retiredAt ? (
                        <Button variant="ghost" size="sm" disabled={retiringVersionId != null} onClick={() => void retire(version)}>
                          {t('agent_orchestrator.pricing.retire')}
                        </Button>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            </section>
          ) : null}
        </DrawerBody>
        {canManage && item ? (
          <DrawerFooter className="shrink-0 border-t border-border">
            <Button
              disabled={retiringVersionId != null || priceUnavailable}
              onClick={() =>
                onAddVersion({
                  provider: item.provider,
                  model: item.model,
                  contextWindow: item.contextWindow,
                  rules: current?.rules,
                })
              }
            >
              <Plus className="size-4" />
              {t('agent_orchestrator.pricing.addVersion')}
            </Button>
          </DrawerFooter>
        ) : null}
      </DrawerContent>
    </Drawer>
  )
}

export default PriceDetailDrawer
