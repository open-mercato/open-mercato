"use client"

import * as React from 'react'
import Link from 'next/link'
import { CircleCheck, Clock, Coins, Cpu, Hash, Pencil, Plus, Replace, SlidersHorizontal } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Avatar } from '@open-mercato/ui/primitives/avatar'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { TagsInput } from '@open-mercato/ui/backend/inputs/TagsInput'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import {
  formatCostMinor,
  formatNumber,
  type AgentDetailView,
  type AgentWindowMetricsView,
} from '../../../../components/types'
import { agentAvatarIcon, resolveAgentIcon } from '../../../../components/agentChips'
import { useAgentTagSuggestions } from '../../../../components/useAgentTags'
import { AGENT_ICON_NAMES } from '../../../../data/agentIcons'
import { isAgentPreviewUiEnabled } from '../../../../lib/featureFlags'
import { StatCell, PendingChip } from './workspacePrimitives'
import { formatCostCompact, useCostStats } from '../../../../components/costs/costStatsView'
import { MODEL_PRICING_HREF, formatPricePer1M, useEffectiveModel } from '../../../../components/costs/useEffectiveModel'
import { statusVariant, titleCase, type AgentMetrics, type Autonomy } from './workspaceShared'

export const ICON_DEFAULT = '__default__'

export type AgentHeaderCardProps = {
  agent: AgentDetailView
  metrics: AgentMetrics
  windowMetrics: AgentWindowMetricsView | null
  autonomy: Autonomy
  savingIcon: boolean
  savingTags: boolean
  onIconChange: (value: string) => void
  onTagsChange: (next: string[]) => void
  onConfigure: () => void
  extraActions?: React.ReactNode
}

export function AgentHeaderCard({
  agent,
  metrics,
  windowMetrics,
  autonomy,
  savingIcon,
  savingTags,
  onIconChange,
  onTagsChange,
  onConfigure,
  extraActions,
}: AgentHeaderCardProps) {
  const t = useT()
  const locale = useLocale()
  const tagSuggestions = useAgentTagSuggestions()
  const costStats = useCostStats({ window: '30d', groupBy: 'model', agentId: agent.id })
  const exactAvgMicros = costStats.data && costStats.data.totals.pricedRuns > 0 ? costStats.data.totals.avgMicros : null
  const effectiveModel = useEffectiveModel(agent).data
  const modelPrice = effectiveModel?.price ?? null
  const priceIn = modelPrice ? formatPricePer1M(modelPrice.inputPer1M, modelPrice.currency, locale) : null
  const priceOut = modelPrice ? formatPricePer1M(modelPrice.outputPer1M, modelPrice.currency, locale) : null
  const previewUi = isAgentPreviewUiEnabled()
  const overridePct = metrics.overrideRate == null ? null : Math.round(metrics.overrideRate * 100)
  const overrideGate = overridePct != null && overridePct > 30
  const noData = t('agent_orchestrator.agents.list.pending.noData', 'No data')
  const codeOnly = t(
    'agent_orchestrator.agentDetail.actions.codeOnly',
    'This agent is defined by its definition file in the repository — its prompt, tools, model and outcome schema all come from that file, which is the single source of truth. Configuring or pausing an agent from the UI is planned for the next version of Agent Orchestrator; for now, edit the definition in code and redeploy.',
  )

  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-start justify-between gap-4 p-5">
        <div className="flex min-w-0 items-start gap-3">
          <Avatar label={agent.label || agent.id} size="lg" variant="monochrome" icon={agentAvatarIcon(agent.icon, agent.resultKind)} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold text-foreground">{agent.label || agent.id}</h1>
              <StatusBadge variant={statusVariant[metrics.status]} dot>
                {t(`agent_orchestrator.agents.list.status.${metrics.status}`, titleCase(metrics.status))}
              </StatusBadge>
            </div>
            <p className="mt-0.5 font-mono text-xs text-muted-foreground">{agent.id}</p>
            <p className="mt-1 text-sm text-muted-foreground">{agent.description || agent.id}</p>
            <div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid="agent-tags">
              {agent.tags.map((tag) => (
                <Tag key={tag} variant="neutral">{tag}</Tag>
              ))}
              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="2xs"
                    disabled={savingTags}
                    className="text-muted-foreground"
                    data-testid="agent-tags-edit"
                  >
                    {agent.tags.length > 0 ? <Pencil className="size-3" aria-hidden /> : <Plus className="size-3" aria-hidden />}
                    {agent.tags.length > 0
                      ? t('agent_orchestrator.agents.tags.edit', 'Edit tags')
                      : t('agent_orchestrator.agents.tags.add', 'Add tag')}
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-80 space-y-2 p-3">
                  <span className="text-xs font-medium text-muted-foreground">{t('agent_orchestrator.agents.tags.label', 'Tags')}</span>
                  <TagsInput
                    value={agent.tags}
                    onChange={onTagsChange}
                    suggestions={tagSuggestions}
                    disabled={savingTags}
                    autoFocus
                    placeholder={t('agent_orchestrator.agents.tags.placeholder', 'Add a tag…')}
                  />
                </PopoverContent>
              </Popover>
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-muted-foreground">{t('agent_orchestrator.agentDetail.icon.label', 'Icon')}</span>
            <Select value={agent.icon ?? ICON_DEFAULT} onValueChange={onIconChange} disabled={savingIcon}>
              <SelectTrigger size="sm" className="w-40" aria-label={t('agent_orchestrator.agentDetail.icon.label', 'Icon')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ICON_DEFAULT}>{t('agent_orchestrator.agentDetail.icon.default', 'Default (by type)')}</SelectItem>
                {AGENT_ICON_NAMES.map((name) => {
                  const Glyph = resolveAgentIcon(name)
                  return (
                    <SelectItem key={name} value={name}>
                      <span className="flex items-center gap-2">
                        {Glyph ? <Glyph className="size-4 text-muted-foreground" /> : null}
                        {name}
                      </span>
                    </SelectItem>
                  )
                })}
              </SelectContent>
            </Select>
          </div>
          {extraActions}
          {previewUi && agent.source !== 'ui' ? (
            <>
              {/* Pause had no handler beyond a toast, so it is DISABLED rather
                  than clickable: a control that looks live and then explains it
                  is not has already misled whoever pressed it. The span carries
                  the tooltip because a disabled button receives no pointer
                  events of its own. Configure stays enabled — it opens a real
                  drawer showing the target UX, whose Save is disabled for the
                  same reason. */}
              <SimpleTooltip content={codeOnly} side="bottom">
                <span className="inline-flex">
                  <Button variant="outline" size="sm" disabled>
                    {t('agent_orchestrator.agentDetail.actions.pause', 'Pause')}
                  </Button>
                </span>
              </SimpleTooltip>
              <SimpleTooltip content={codeOnly} side="bottom">
                <Button size="sm" onClick={onConfigure}>
                  {t('agent_orchestrator.agentDetail.actions.configure', 'Configure')}
                </Button>
              </SimpleTooltip>
            </>
          ) : null}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-px border-t border-border bg-border sm:grid-cols-3 lg:grid-cols-7">
        <StatCell icon={Hash} label={t('agent_orchestrator.agents.list.col.runs', 'Runs')}>
          <span className="text-xl font-bold tabular-nums text-foreground">{formatNumber(metrics.runCount, locale) ?? '0'}</span>
        </StatCell>
        <StatCell icon={CircleCheck} label={t('agent_orchestrator.agents.list.col.evalPass', 'Eval pass')}>
          {windowMetrics?.evalPassRate == null
            ? <PendingChip label={noData} />
            : <span className="text-xl font-bold tabular-nums text-foreground">{Math.round(windowMetrics.evalPassRate * 100)}%</span>}
        </StatCell>
        <StatCell icon={Replace} label={t('agent_orchestrator.agents.list.col.override', 'Override')}>
          {overridePct == null
            ? <PendingChip label={noData} />
            : <span className={`text-xl font-bold tabular-nums ${overrideGate ? 'text-status-error-text' : 'text-foreground'}`}>{overridePct}%</span>}
        </StatCell>
        <StatCell icon={Coins} label={keepParentheticalTogether(exactAvgMicros != null ? t('agent_orchestrator.costs.header.avgRun', 'Cost / run (30 d)') : t('agent_orchestrator.agents.list.col.cost', 'Cost / run (est.)'))}>
          {(() => {
            const value = exactAvgMicros != null
              ? formatCostCompact(exactAvgMicros, costStats.data?.currency ?? 'USD', locale)
              : formatCostMinor(windowMetrics?.avgCostMinor ?? null, windowMetrics?.currency ?? null)
            return value
              ? <span className="text-xl font-bold tabular-nums text-foreground">{value}</span>
              : <PendingChip label={noData} />
          })()}
        </StatCell>
        <StatCell icon={Clock} label={t('agent_orchestrator.agentDetail.fields.lastActive', 'Last active')}>
          <span className="text-xl font-bold tabular-nums text-foreground">{metrics.lastActive || '—'}</span>
        </StatCell>
        <StatCell icon={Cpu} label={t('agent_orchestrator.agentDetail.fields.model', 'Model')}>
          <div className="min-w-0">
            <span className="block truncate font-mono text-sm text-foreground" title={effectiveModel?.providerId ?? undefined}>
              {effectiveModel?.modelId ?? agent.defaultModel ?? t('agent_orchestrator.agentDetail.defaultValue')}
            </span>
            {priceIn && priceOut ? (
              <Link href={MODEL_PRICING_HREF} className="mt-0.5 block truncate text-xs text-muted-foreground hover:text-primary hover:underline">
                {t('agent_orchestrator.costs.model.pricePer1M', '{input} in · {output} out / 1M', { input: priceIn, output: priceOut })}
              </Link>
            ) : null}
          </div>
        </StatCell>
        <StatCell icon={SlidersHorizontal} label={t('agent_orchestrator.agents.list.col.autonomy', 'Autonomy')}>
          <span className="text-xl font-bold text-foreground">{t(`agent_orchestrator.agents.list.autonomy.${autonomy}`, titleCase(autonomy))}</span>
        </StatCell>
      </div>
    </div>
  )
}

function keepParentheticalTogether(label: string): string {
  return label.replace(/\([^)]*\)/g, (group) => group.replace(/ /g, '\u00A0'))
}
