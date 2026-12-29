"use client"

import * as React from 'react'
import Link from 'next/link'
import { Brain, Copy } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { MarkdownContent } from '@open-mercato/ui/backend/markdown/MarkdownContent'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { formatNumber, type AgentDetailView, type AgentPrincipalView, type SkillDetailView } from '../../../../components/types'
import { splitToolName, toolIconFor } from '../../../../components/toolIcons'
import { TokenUsageCard } from './workspacePrimitives'
import { AgentAccessSection } from './AgentAccessSection'
import { AgentIntegrityRulesSection } from './AgentIntegrityRulesSection'
import type { RuntimeTokenUsage } from './workspaceShared'
import {
  AI_ASSISTANT_AGENT_SETTINGS_HREF,
  MODEL_PRICING_HREF,
  formatPricePer1M,
  useEffectiveModel,
} from '../../../../components/costs/useEffectiveModel'

type ConfigurationTabProps = {
  agent: AgentDetailView
  runtimeTokens: RuntimeTokenUsage | null
  onSkillClick: (skill: SkillDetailView) => void
  onPrincipalChange?: (principal: AgentPrincipalView | null) => void
}

export function ConfigurationTab({ agent, runtimeTokens, onSkillClick, onPrincipalChange }: ConfigurationTabProps) {
  const t = useT()
  const locale = useLocale()
  const defaultValue = t('agent_orchestrator.agentDetail.defaultValue', 'Default')
  const effectiveModel = useEffectiveModel(agent).data
  const modelPrice = effectiveModel?.price ?? null
  const priceParts = modelPrice
    ? [
        ['input', modelPrice.inputPer1M],
        ['cachedInput', modelPrice.cachedInputPer1M],
        ['output', modelPrice.outputPer1M],
      ]
        .map(([meter, value]) => {
          const formatted = formatPricePer1M(value, modelPrice.currency, locale)
          return formatted ? t(`agent_orchestrator.costs.model.meter.${meter}`, '{price}', { price: formatted }) : null
        })
        .filter((part): part is string => part != null)
    : []
  const [instructionsView, setInstructionsView] = React.useState<'read' | 'source'>('read')

  const copyInstructions = () => {
    if (!agent.instructions || typeof navigator === 'undefined' || !navigator.clipboard) return
    navigator.clipboard.writeText(agent.instructions).then(
      () => flash(t('agent_orchestrator.agentDetail.instructionsCopied', 'Instructions copied to clipboard.'), 'success'),
      () => flash(t('agent_orchestrator.agentDetail.copyFailed', 'Could not copy to clipboard.'), 'error'),
    )
  }

  return (
    <div className="divide-y divide-border rounded-xl border border-border bg-card" data-testid="agent-configuration">
      <ConfigRow
        title={t('agent_orchestrator.agentDetail.fields.instructions', 'Instructions')}
        description={t('agent_orchestrator.agentDetail.config.describe.instructions', "What the agent is told to do on every run.")}
        actions={(
          <div className="flex items-center gap-2">
              {agent.instructions ? (
                <SegmentedControl
                  size="sm"
                  value={instructionsView}
                  onValueChange={(value) => setInstructionsView(value === 'source' ? 'source' : 'read')}
                  aria-label={t('agent_orchestrator.agentDetail.instructions.viewLabel', 'Instructions view')}
                >
                  <SegmentedControlItem value="read" data-testid="agent-instructions-read">
                    {t('agent_orchestrator.agentDetail.instructions.read', 'Read')}
                  </SegmentedControlItem>
                  <SegmentedControlItem value="source" data-testid="agent-instructions-source">
                    {t('agent_orchestrator.agentDetail.instructions.source', 'Source')}
                  </SegmentedControlItem>
                </SegmentedControl>
              ) : null}
              <Button type="button" variant="outline" size="sm" disabled={!agent.instructions} onClick={copyInstructions}>
                <Copy className="mr-1.5 size-3.5" />
                {t('agent_orchestrator.agentDetail.copy', 'Copy')}
              </Button>
            </div>
        )}
      >
          {agent.instructionsRedacted ? (
            <p className="rounded-lg border border-border bg-muted/40 p-4 text-sm text-muted-foreground" data-testid="agent-instructions-redacted">
              {t(
                'agent_orchestrator.agentDetail.instructionsRedacted',
                'Instructions are visible only to users with agent authoring permission.',
              )}
            </p>
          ) : agent.instructions && instructionsView === 'read' ? (
            <div className="max-h-160 overflow-auto rounded-lg border border-border bg-card p-4" data-testid="agent-instructions-rendered">
              <MarkdownContent
                format="markdown"
                body={agent.instructions}
                className="text-sm leading-relaxed text-foreground [&>*]:mb-3 [&>*:last-child]:mb-0 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:text-base [&_h2]:font-semibold [&_h3]:font-semibold [&_ul]:ml-5 [&_ul]:list-disc [&_ol]:ml-5 [&_ol]:list-decimal [&_li]:mb-1 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-xs [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3 [&_pre]:text-xs"
              />
            </div>
          ) : (
            <pre className="max-h-160 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted/40 p-4 font-mono text-xs leading-relaxed text-foreground">
              {agent.instructions || t('agent_orchestrator.agentDetail.defaultValue')}
            </pre>
          )}
      </ConfigRow>
      <ConfigRow
        title={t('agent_orchestrator.agentDetail.fields.tools', 'Tools')}
        description={t('agent_orchestrator.agentDetail.config.describe.tools', "Functions the agent may call to read or change data.")}
          count={agent.tools.length || undefined}
      >
          {agent.tools.length ? (
            <ul className="grid gap-2 sm:grid-cols-2" data-testid="agent-tools">
              {agent.tools.map((tool) => {
                const Icon = toolIconFor(tool)
                const { module, action } = splitToolName(tool)
                return (
                  <li key={tool} className="flex min-w-0 items-center gap-2.5 rounded-lg border border-border bg-card px-3 py-2" title={tool}>
                    <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-accent-indigo/10 text-accent-indigo">
                      <Icon className="size-3.5" aria-hidden />
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate font-mono text-sm text-foreground">{action}</span>
                      {module ? <span className="block truncate text-xs text-muted-foreground">{module}</span> : null}
                    </span>
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{t('agent_orchestrator.agentDetail.noTools')}</p>
          )}
      </ConfigRow>

      <ConfigRow
        title={t('agent_orchestrator.agentDetail.fields.skills', 'Skills')}
        description={t('agent_orchestrator.agentDetail.config.describe.skills', "Reusable know-how loaded into the agent's context.")}
          count={agent.skillDetails.length || undefined}
      >
          {agent.skillDetails.length ? (
            <ul className="space-y-2">
              {agent.skillDetails.map((skill) => (
                <li key={skill.id}>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => onSkillClick(skill)}
                    className="h-auto w-full items-start justify-start gap-3 rounded-lg border border-border bg-card p-3 text-left font-normal hover:bg-accent/30"
                    aria-label={t('agent_orchestrator.agentDetail.viewSkill', undefined, { skill: skill.label })}
                  >
                    <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                      <Brain className="size-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <p className="font-mono text-sm font-medium text-foreground">{skill.id}</p>
                        <span className="text-xs text-muted-foreground">{skill.label}</span>
                      </div>
                      {skill.description ? <p className="mt-1 text-sm text-muted-foreground">{skill.description}</p> : null}
                    </div>
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{t('agent_orchestrator.agentDetail.noSkills')}</p>
          )}
      </ConfigRow>

      <ConfigRow
        title={t('agent_orchestrator.agentDetail.config.runtime', 'Runtime')}
        description={t('agent_orchestrator.agentDetail.config.describe.runtime', "Which model runs the agent and how many steps it may take.")}
      >
          <dl className="grid grid-cols-[140px_1fr] gap-x-4 gap-y-2 text-sm">
            <dt className="text-muted-foreground">{t('agent_orchestrator.agentDetail.fields.provider', 'Provider')}</dt>
            <dd className="font-mono text-foreground">{effectiveModel?.providerId ?? agent.defaultProvider ?? defaultValue}</dd>
            <dt className="text-muted-foreground">{t('agent_orchestrator.agentDetail.fields.model', 'Model')}</dt>
            <dd className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="font-mono text-foreground">{effectiveModel?.modelId ?? agent.defaultModel ?? defaultValue}</span>
              {effectiveModel?.source ? (
                <span className="text-xs text-muted-foreground">
                  {t(`agent_orchestrator.costs.model.source.${effectiveModel.source}`, effectiveModel.source)}
                </span>
              ) : null}
              <Link href={AI_ASSISTANT_AGENT_SETTINGS_HREF} className="text-xs text-primary hover:underline">
                {t('agent_orchestrator.costs.model.change', 'Change model')}
              </Link>
            </dd>
            <dt className="text-muted-foreground">{t('agent_orchestrator.costs.model.price', 'Price / 1M tokens')}</dt>
            <dd className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {priceParts.length > 0 && modelPrice ? (
                <>
                  <span className="tabular-nums text-foreground">{priceParts.join(' · ')}</span>
                  <span className="text-xs text-muted-foreground">{t(`agent_orchestrator.pricing.source.${modelPrice.source}`, modelPrice.source)}</span>
                </>
              ) : !effectiveModel?.modelId ? (
                <span className="text-muted-foreground">—</span>
              ) : (
                <span className="text-status-warning-text">{t('agent_orchestrator.costs.model.unpriced', 'No price for this model — its runs are not counted')}</span>
              )}
              <Link href={MODEL_PRICING_HREF} className="text-xs text-primary hover:underline">
                {t('agent_orchestrator.costs.openPricing', 'Open model pricing')}
              </Link>
            </dd>
            <dt className="text-muted-foreground">{t('agent_orchestrator.agentDetail.fields.maxSteps', 'Max steps')}</dt>
            <dd className="tabular-nums text-foreground">{agent.loopMaxSteps != null ? String(agent.loopMaxSteps) : defaultValue}</dd>
            <dt className="text-muted-foreground">{t('agent_orchestrator.agentDetail.config.runtimeKind', 'Runtime')}</dt>
            <dd className="font-mono text-foreground">{agent.runtime}</dd>
            <dt className="text-muted-foreground">{t('agent_orchestrator.agentDetail.config.resultKind', 'Result kind')}</dt>
            <dd className="text-foreground">{agent.resultKind}</dd>
            {/* The DECLARED type is an authoring fact and sits beside — never
                instead of — the runtime result kind; the two may legitimately
                disagree. */}
            <dt className="text-muted-foreground">{t('agent_orchestrator.agentDetail.config.agentType', 'Agent type')}</dt>
            <dd className="text-foreground">
              {agent.agentType
                ? t(`agent_orchestrator.agents.list.agentType.${agent.agentType}`)
                : t('agent_orchestrator.agents.list.agentType.undeclared', 'Undeclared')}
            </dd>
          </dl>
      </ConfigRow>

      <ConfigRow
        title={t('agent_orchestrator.agentDetail.fields.allowedActions', 'Allowed actions')}
        description={t('agent_orchestrator.agentDetail.config.describe.allowedActions', "Effects a proposal from this agent may carry.")}
      >
          {/* `null` = no narrowing declared (the whole catalogue); an EMPTY list =
              everything declared fell outside the catalogue and was dropped. The
              two must not read the same — one is permissive, the other forbids
              every effect. */}
          {agent.allowedActions == null ? (
            <p className="text-sm text-muted-foreground">
              {t('agent_orchestrator.agentDetail.allowedActions.catalogue')}
            </p>
          ) : agent.allowedActions.length === 0 ? (
            <p className="text-sm text-status-warning-text">
              {t('agent_orchestrator.agentDetail.allowedActions.none')}
            </p>
          ) : (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">
                {t('agent_orchestrator.agentDetail.allowedActions.narrowed', undefined, {
                  count: agent.allowedActions.length,
                })}
              </p>
              <div className="flex flex-wrap gap-1">
                {agent.allowedActions.map((action) => (
                  <Tag key={action} variant="neutral">{action}</Tag>
                ))}
              </div>
            </div>
          )}
      </ConfigRow>

      {agent.integrityRules.length ? (
        <ConfigRow
          title={t('agent_orchestrator.agentDetail.integrity.title')}
          description={t('agent_orchestrator.agentDetail.integrity.intro')}
          count={agent.integrityRules.length}
        >
          <AgentIntegrityRulesSection agent={agent} bare />
        </ConfigRow>
      ) : null}
      {agent.principal !== undefined ? (
        <ConfigRow
          title={t('agent_orchestrator.agentDetail.access.title')}
          description={t('agent_orchestrator.agentDetail.config.describe.access', "The identity the agent acts as and what it may see.")}
        >
          <AgentAccessSection principal={agent.principal} agentId={agent.id} onPrincipalChange={onPrincipalChange} bare />
        </ConfigRow>
      ) : null}
      <ConfigRow
        title={t('agent_orchestrator.agentDetail.tokens.runtimeTitle', 'Token usage')}
        description={t('agent_orchestrator.agentDetail.config.describe.tokens', "Average and recent token consumption per run.")}
      >
          {runtimeTokens ? (
            <dl className="grid grid-cols-[140px_1fr] gap-x-4 gap-y-2 text-sm">
              <dt className="text-muted-foreground">{t('agent_orchestrator.agentDetail.tokens.perRun', 'Per run (avg)')}</dt>
              <dd className="tabular-nums text-foreground">
                {formatNumber(runtimeTokens.inputAvg, locale)} {t('agent_orchestrator.agentDetail.tokens.in', 'in')} · {formatNumber(runtimeTokens.outputAvg, locale)} {t('agent_orchestrator.agentDetail.tokens.out', 'out')}
              </dd>
              <dt className="text-muted-foreground">{t('agent_orchestrator.agentDetail.tokens.recentTotal', 'Recent {count} runs', { count: runtimeTokens.count })}</dt>
              <dd className="tabular-nums text-foreground">
                {formatNumber(runtimeTokens.inputTotal, locale)} {t('agent_orchestrator.agentDetail.tokens.in', 'in')} · {formatNumber(runtimeTokens.outputTotal, locale)} {t('agent_orchestrator.agentDetail.tokens.out', 'out')}
              </dd>
            </dl>
          ) : (
            <p className="text-sm text-muted-foreground">{t('agent_orchestrator.agentDetail.tokens.none', 'No runs have reported token usage yet.')}</p>
          )}
      </ConfigRow>

      {agent.subAgents.length ? (
        <ConfigRow
          title={t('agent_orchestrator.agentDetail.fields.subAgents')}
          description={t('agent_orchestrator.agentDetail.config.describe.subAgents', "Agents this agent can delegate work to.")}
        >
            <div className="flex flex-wrap gap-1">
              {agent.subAgents.map((subId) => (
                <Button key={subId} asChild variant="outline" size="sm">
                  <Link href={`/backend/agents/${encodeURIComponent(subId)}`}>{subId}</Link>
                </Button>
              ))}
            </div>
        </ConfigRow>
      ) : null}
      {agent.source === 'file' && agent.tokenUsage ? (
        <div className="p-5">
          <TokenUsageCard agent={agent} />
        </div>
      ) : null}
    </div>
  )
}

function ConfigRow({
  title,
  description,
  count,
  actions,
  children,
}: {
  title: string
  description: string
  count?: number
  actions?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section className="grid gap-4 p-5 lg:grid-cols-[minmax(0,16rem)_minmax(0,1fr)] lg:gap-8" aria-label={title}>
      <div className="space-y-1">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          {title}
          {count ? <span className="rounded-full bg-muted px-1.5 text-xs font-medium tabular-nums text-muted-foreground">{count}</span> : null}
        </h3>
        <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
      </div>
      <div className="min-w-0 space-y-3">
        {actions ? <div className="flex justify-end">{actions}</div> : null}
        {children}
      </div>
    </section>
  )
}
