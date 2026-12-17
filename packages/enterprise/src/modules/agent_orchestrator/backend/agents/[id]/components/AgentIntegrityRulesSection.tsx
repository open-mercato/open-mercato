"use client"

import * as React from 'react'
import { Flag, ShieldAlert, ShieldCheck, ShieldX, Wrench } from 'lucide-react'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { AgentDetailView, IntegrityRuleQuoteSourceKind, IntegrityRuleView } from '../../../../components/types'
import { guardrailKindLabelKey, humanizeRuleId } from '../../../../components/guardrailEvidence'

const QUOTE_SOURCE_KIND_LABEL_KEY: Record<IntegrityRuleQuoteSourceKind, string> = {
  input: 'agent_orchestrator.agentDetail.integrity.sourceKind.input',
  fromItem: 'agent_orchestrator.agentDetail.integrity.sourceKind.fromItem',
  fromToolResult: 'agent_orchestrator.agentDetail.integrity.sourceKind.fromToolResult',
  fromCitableSources: 'agent_orchestrator.agentDetail.integrity.sourceKind.fromCitableSources',
}

const QUOTE_SOURCE_KIND_FALLBACK: Record<IntegrityRuleQuoteSourceKind, string> = {
  input: 'Run input',
  fromItem: 'Input field',
  fromToolResult: 'Tool result',
  fromCitableSources: 'Context sources',
}

type AgentIntegrityRulesSectionProps = {
  agent: Pick<AgentDetailView, 'integrityRules' | 'integritySetVersion'>
  /** Render only the rule list — the host supplies the title and intro. */
  bare?: boolean
}

type Effect = 'block' | 'flag' | 'drop' | 'repair' | 'review' | 'abstain'

function effectOf(rule: IntegrityRuleView): Effect {
  if (rule.onViolation === 'block' || rule.onViolation === 'flag' || rule.onViolation === 'drop' || rule.onViolation === 'repair') {
    return rule.onViolation
  }
  if (rule.reviewRoute) return rule.reviewRoute === 'review' ? 'review' : 'flag'
  return 'abstain'
}

const EFFECT_VARIANT: Record<Effect, StatusBadgeVariant> = {
  block: 'error',
  flag: 'warning',
  review: 'warning',
  drop: 'neutral',
  repair: 'info',
  abstain: 'neutral',
}

const EFFECT_ICON: Record<Effect, React.ComponentType<{ className?: string }>> = {
  block: ShieldX,
  flag: Flag,
  review: Flag,
  drop: ShieldAlert,
  repair: ShieldCheck,
  abstain: ShieldAlert,
}

const EFFECT_ICON_CLASS: Record<Effect, string> = {
  block: 'bg-status-error-bg text-status-error-icon',
  flag: 'bg-status-warning-bg text-status-warning-icon',
  review: 'bg-status-warning-bg text-status-warning-icon',
  drop: 'bg-status-neutral-bg text-status-neutral-icon',
  repair: 'bg-status-info-bg text-status-info-icon',
  abstain: 'bg-status-neutral-bg text-status-neutral-icon',
}

export { humanizeRuleId }

function effectLabel(rule: IntegrityRuleView, t: ReturnType<typeof useT>): string {
  if (rule.onViolation) return t(`agent_orchestrator.agentDetail.integrity.onViolation.${rule.onViolation}`, rule.onViolation)
  if (rule.reviewRoute) return t(`agent_orchestrator.agentDetail.integrity.route.${rule.reviewRoute}`, rule.reviewRoute)
  return t('agent_orchestrator.agentDetail.integrity.abstainOnly')
}

function RuleBinding({ rule }: { rule: IntegrityRuleView }) {
  const t = useT()
  if (rule.checker) {
    return (
      <span className="inline-flex min-w-0 items-center gap-1">
        <span>{t('agent_orchestrator.agentDetail.integrity.binding.checker', 'Checker')}</span>
        <code className="truncate font-mono text-xs text-foreground">{rule.checker}</code>
      </span>
    )
  }
  if (rule.resolver) {
    return (
      <span className="inline-flex min-w-0 items-center gap-1">
        <span>{t('agent_orchestrator.agentDetail.integrity.binding.resolver', 'Resolver')}</span>
        <code className="truncate font-mono text-xs text-foreground">{rule.resolver}</code>
      </span>
    )
  }
  if (rule.tools.length > 0) {
    return (
      <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
        <Wrench className="size-3" aria-hidden />
        <span>{t('agent_orchestrator.agentDetail.integrity.binding.tools', 'Tools')}</span>
        {rule.tools.map((tool) => (
          <code key={tool} className="font-mono text-xs text-foreground">{tool}</code>
        ))}
      </span>
    )
  }
  return null
}

export function AgentIntegrityRulesSection({ agent, bare = false }: AgentIntegrityRulesSectionProps) {
  const t = useT()
  if (!agent.integrityRules.length) return null
  return (
    <section className="space-y-2" data-testid="agent-integrity-rules">
      {bare ? null : (
        <>
          <SectionHeader title={t('agent_orchestrator.agentDetail.integrity.title')} count={agent.integrityRules.length} />
          <p className="text-sm text-muted-foreground">
            {t(
              'agent_orchestrator.agentDetail.integrity.intro',
              'Integrity rules check every result this agent produces before anyone acts on it. A rule that blocks stops the run; a rule that flags sends the result to a person for review.',
            )}
          </p>
        </>
      )}
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <ul className="divide-y divide-border" aria-label={t('agent_orchestrator.agentDetail.integrity.title')}>
          {agent.integrityRules.map((rule, index) => {
            const effect = effectOf(rule)
            const Icon = EFFECT_ICON[effect]
            return (
              <li key={rule.id} className="flex items-start gap-3 px-4 py-3" data-testid="agent-integrity-rule">
                <span className={`mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md ${EFFECT_ICON_CLASS[effect]}`}>
                  <Icon className="size-4" aria-hidden />
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <span className="text-sm font-medium text-foreground">
                      <span className="mr-1.5 tabular-nums text-muted-foreground">{index + 1}.</span>
                      {rule.label ?? humanizeRuleId(rule.id)}
                    </span>
                    <StatusBadge variant={EFFECT_VARIANT[effect]} dot>{effectLabel(rule, t)}</StatusBadge>
                  </div>
                  {rule.description ? <p className="text-sm text-muted-foreground">{rule.description}</p> : null}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <Tag variant="neutral">{t(guardrailKindLabelKey(rule.kind === 'custom' ? 'custom_integrity' : rule.kind), rule.kind)}</Tag>
                    {rule.sourceKind ? (
                      <Tag variant="info">
                        {t(QUOTE_SOURCE_KIND_LABEL_KEY[rule.sourceKind], QUOTE_SOURCE_KIND_FALLBACK[rule.sourceKind])}
                      </Tag>
                    ) : null}
                    <code className="font-mono text-xs" title={rule.id}>{rule.id}</code>
                    <RuleBinding rule={rule} />
                  </div>
                </div>
              </li>
            )
          })}
        </ul>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
          <span>
            {t(
              'agent_orchestrator.agentDetail.integrity.source',
              'Declared in the agent definition (integrity). Changing a rule publishes a new integrity set version.',
            )}
          </span>
          {agent.integritySetVersion ? (
            <span>
              {t('agent_orchestrator.traces.detail.guardrailSetVersion')}:{' '}
              <code className="font-mono text-xs text-foreground">{agent.integritySetVersion}</code>
            </span>
          ) : null}
        </div>
      </div>
    </section>
  )
}
