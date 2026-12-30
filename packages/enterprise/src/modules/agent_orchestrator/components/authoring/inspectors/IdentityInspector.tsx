"use client"

import * as React from 'react'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import type { AgentType } from '../../../data/validators'
import type { AgentDefinitionFormState, AuthoringResultKind } from '../types'

const SLUG_PATTERN = /^[a-z][a-z0-9_-]{1,56}$/

type IdentityInspectorProps = {
  mode: 'create' | 'edit'
  form: AgentDefinitionFormState
  fieldErrors: Record<string, string[]>
  disabled: boolean
  onChange: <K extends keyof AgentDefinitionFormState>(key: K, value: AgentDefinitionFormState[K]) => void
  onResultKindChange: (next: AuthoringResultKind) => void
}

export function IdentityInspector({
  mode,
  form,
  fieldErrors,
  disabled,
  onChange,
  onResultKindChange,
}: IdentityInspectorProps) {
  const t = useT()
  const errText = (field: string) => fieldErrors[field]?.[0] ?? null
  const slugInvalid = mode === 'create' && form.slug.trim().length > 0 && !SLUG_PATTERN.test(form.slug.trim())

  const agentTypes: Array<{ id: AgentType; title: string; description: string }> = [
    {
      id: 'researcher',
      title: t('agent_orchestrator.agents.list.agentType.researcher', 'Researcher'),
      description: t('agent_orchestrator.authoring.identity.agentType.researcherDesc', 'Gathers facts and reports back.'),
    },
    {
      id: 'decision_maker',
      title: t('agent_orchestrator.agents.list.agentType.decision_maker', 'Decision maker'),
      description: t(
        'agent_orchestrator.authoring.identity.agentType.decisionMakerDesc',
        'Weighs a case and proposes a decision.',
      ),
    },
    {
      id: 'action',
      title: t('agent_orchestrator.agents.list.agentType.action', 'Action'),
      description: t(
        'agent_orchestrator.authoring.identity.agentType.actionDesc',
        'Proposes actions to run, such as an email or a record update.',
      ),
    },
  ]

  const resultKinds: Array<{ id: AuthoringResultKind; title: string; description: string }> = [
    {
      id: 'proposal',
      title: t('agent_orchestrator.authoring.identity.resultKind.proposalTitle', 'Proposal'),
      description: t(
        'agent_orchestrator.authoring.identity.resultKind.proposalDesc',
        'Proposes ranked options with actions for Caseload review or auto-approval.',
      ),
    },
    {
      id: 'research',
      title: t('agent_orchestrator.authoring.identity.resultKind.researchTitle', 'Research'),
      description: t(
        'agent_orchestrator.authoring.identity.resultKind.researchDesc',
        'Returns structured data directly without proposing mutations.',
      ),
    },
  ]

  const labelMissing = form.label.trim().length === 0
  const slugMissing = mode === 'create' && form.slug.trim().length === 0

  return (
    <div className="space-y-4" data-testid="inspector-identity">
      <div className="space-y-1.5">
        <div className="flex items-center gap-1">
          <Label htmlFor="agent-def-label" className="gap-0.5">
            <span>{t('agent_orchestrator.authoring.fields.label', 'Label')}</span>
            <span aria-hidden="true" className="text-status-error-text">*</span>
          </Label>
          {labelMissing ? (
            <span className="ml-auto text-xs font-medium text-status-error-text">
              {t('agent_orchestrator.authoring.slots.required', 'Required')}
            </span>
          ) : null}
        </div>
        <Input
          id="agent-def-label"
          maxLength={160}
          value={form.label}
          disabled={disabled}
          onChange={(e) => onChange('label', e.target.value)}
          placeholder={t('agent_orchestrator.authoring.placeholders.label', 'Deal Health Reviewer')}
        />
        {errText('label') ? <p className="text-xs text-status-error-text">{errText('label')}</p> : null}
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center gap-1">
          <Label htmlFor="agent-def-slug" className="gap-0.5">
            <span>{t('agent_orchestrator.authoring.fields.slug', 'Slug (custom.<slug>)')}</span>
            {mode === 'create' ? <span aria-hidden="true" className="text-status-error-text">*</span> : null}
          </Label>
          {slugInvalid ? (
            <span className="ml-auto text-xs font-medium text-status-error-text">
              {t('agent_orchestrator.authoring.identity.invalidSlugShort', 'Invalid format')}
            </span>
          ) : slugMissing ? (
            <span className="ml-auto text-xs font-medium text-status-error-text">
              {t('agent_orchestrator.authoring.slots.required', 'Required')}
            </span>
          ) : null}
        </div>
        <Input
          id="agent-def-slug"
          maxLength={57}
          value={form.slug}
          disabled={disabled || mode === 'edit'}
          onChange={(e) => onChange('slug', e.target.value)}
          placeholder={t('agent_orchestrator.authoring.placeholders.slug', 'deal_health_reviewer')}
          className={cn('font-mono', slugInvalid && 'border-status-error-border')}
        />
        <p className={cn('text-xs', slugInvalid ? 'text-status-error-text' : 'text-muted-foreground')}>
          {mode === 'create'
            ? t(
                'agent_orchestrator.authoring.identity.slugCreateHint',
                'Starts with a lowercase letter, then a–z, 0–9, _ or -. Fixed after the first save.',
              )
            : t(
                'agent_orchestrator.authoring.identity.slugLockedHint',
                'The slug cannot change on an existing agent.',
              )}
        </p>
        {errText('slug') ? <p className="text-xs text-status-error-text">{errText('slug')}</p> : null}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="agent-def-description">{t('agent_orchestrator.authoring.fields.description', 'Description')}</Label>
        <Textarea
          id="agent-def-description"
          value={form.description}
          disabled={disabled}
          onChange={(e) => onChange('description', e.target.value)}
          rows={3}
        />
      </div>

      <div className="space-y-2">
        <Label>{t('agent_orchestrator.authoring.fields.agentType', 'Agent type')}</Label>
        <div className="space-y-2" role="radiogroup" aria-label={t('agent_orchestrator.authoring.fields.agentType', 'Agent type')}>
          {agentTypes.map((option) => {
            const selected = form.agentType === option.id
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                onClick={() => onChange('agentType', option.id)}
                data-testid={`agent-type-option-${option.id}`}
                className={cn(
                  'flex w-full flex-col rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  selected
                    ? 'border-accent-indigo bg-accent-indigo/5'
                    : 'border-border bg-card hover:border-accent-indigo/50',
                )}
              >
                <span className="text-sm font-medium text-foreground">{option.title}</span>
                <span className="text-xs text-muted-foreground">{option.description}</span>
              </button>
            )
          })}
        </div>
      </div>

      <div className="space-y-2">
        <Label>{t('agent_orchestrator.authoring.fields.resultKind', 'Result kind')}</Label>
        <div className="space-y-2" role="radiogroup" aria-label={t('agent_orchestrator.authoring.fields.resultKind', 'Result kind')}>
          {resultKinds.map((option) => {
            const selected = form.resultKind === option.id
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                onClick={() => onResultKindChange(option.id)}
                data-testid={`result-kind-option-${option.id}`}
                className={cn(
                  'flex w-full flex-col rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  selected
                    ? 'border-accent-indigo bg-accent-indigo/5'
                    : 'border-border bg-card hover:border-accent-indigo/50',
                )}
              >
                <span className="text-sm font-medium text-foreground">{option.title}</span>
                <span className="text-xs text-muted-foreground">{option.description}</span>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
