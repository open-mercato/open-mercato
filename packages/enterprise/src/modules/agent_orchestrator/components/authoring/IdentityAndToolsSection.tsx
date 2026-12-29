"use client"

import * as React from 'react'
import { Wrench, X } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { AgentType } from '../../data/validators'
import type {
  AgentDefinitionFormState,
  AuthoringResultKind,
} from './types'

const MAX_TOOLS = 50

type IdentityAndToolsSectionProps = {
  mode: 'create' | 'edit'
  form: AgentDefinitionFormState
  inheritedTools: ReadonlySet<string>
  fieldErrors: Record<string, string[]>
  disabled: boolean
  onChange: <K extends keyof AgentDefinitionFormState>(key: K, value: AgentDefinitionFormState[K]) => void
  onResultKindChange: (next: AuthoringResultKind) => void
  onOpenToolDrawer: () => void
}

export function IdentityAndToolsSection({
  mode,
  form,
  inheritedTools,
  fieldErrors,
  disabled,
  onChange,
  onResultKindChange,
  onOpenToolDrawer,
}: IdentityAndToolsSectionProps) {
  const t = useT()
  const errText = (field: string) => fieldErrors[field]?.[0] ?? null

  return (
    <>
      <section className="space-y-4 rounded-xl border border-border bg-card p-5">
        <h2 className="text-base font-semibold text-foreground">
          {t('agent_orchestrator.authoring.sections.identity', 'Identity & behavior')}
        </h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="agent-def-label">{t('agent_orchestrator.authoring.fields.label', 'Label')}</Label>
            <Input
              id="agent-def-label"
              value={form.label}
              disabled={disabled}
              onChange={(e) => onChange('label', e.target.value)}
              placeholder={t('agent_orchestrator.authoring.placeholders.label', 'Deal Health Reviewer')}
            />
            {errText('label') ? <p className="text-xs text-destructive">{errText('label')}</p> : null}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="agent-def-slug">{t('agent_orchestrator.authoring.fields.slug', 'Slug (custom.<slug>)')}</Label>
            <Input
              id="agent-def-slug"
              value={form.slug}
              disabled={disabled || mode === 'edit'}
              onChange={(e) => onChange('slug', e.target.value)}
              placeholder={t('agent_orchestrator.authoring.placeholders.slug', 'deal_health_reviewer')}
              className="font-mono"
            />
            {errText('slug') ? <p className="text-xs text-destructive">{errText('slug')}</p> : null}
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="agent-def-description">{t('agent_orchestrator.authoring.fields.description', 'Description')}</Label>
          <Textarea
            id="agent-def-description"
            value={form.description}
            disabled={disabled}
            onChange={(e) => onChange('description', e.target.value)}
            rows={2}
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>{t('agent_orchestrator.authoring.fields.agentType', 'Agent type')}</Label>
            <Select
              value={form.agentType}
              disabled={disabled}
              onValueChange={(v) => onChange('agentType', v as AgentType)}
            >
              <SelectTrigger data-testid="agent-type-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="researcher">{t('agent_orchestrator.agents.list.agentType.researcher', 'Researcher')}</SelectItem>
                <SelectItem value="decision_maker">{t('agent_orchestrator.agents.list.agentType.decision_maker', 'Decision maker')}</SelectItem>
                <SelectItem value="action">{t('agent_orchestrator.agents.list.agentType.action', 'Action')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>{t('agent_orchestrator.authoring.fields.resultKind', 'Result kind')}</Label>
            <Select
              value={form.resultKind}
              disabled={disabled}
              onValueChange={(v) => onResultKindChange(v as AuthoringResultKind)}
            >
              <SelectTrigger data-testid="result-kind-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="research">{t('agent_orchestrator.authoring.resultKind.research', 'Research (structured data)')}</SelectItem>
                <SelectItem value="proposal">{t('agent_orchestrator.authoring.resultKind.proposal', 'Proposal (propose-only actions)')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="agent-def-instructions">{t('agent_orchestrator.authoring.fields.instructions', 'Instructions')}</Label>
          <Textarea
            id="agent-def-instructions"
            value={form.instructions}
            disabled={disabled}
            onChange={(e) => onChange('instructions', e.target.value)}
            rows={6}
            className="font-mono text-xs"
            placeholder={t('agent_orchestrator.authoring.placeholders.instructions', 'You are a propose-only assistant…')}
          />
          {errText('instructions') ? <p className="text-xs text-destructive">{errText('instructions')}</p> : null}
        </div>
      </section>

      <section className="space-y-4 rounded-xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-foreground">
            {t('agent_orchestrator.authoring.tools.heading', 'Read-only tools ({count} / {max})', {
              count: form.tools.length,
              max: MAX_TOOLS,
            })}
          </h2>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={onOpenToolDrawer}
            data-testid="browse-tools-button"
          >
            <Wrench className="mr-1.5 size-4" />
            {t('agent_orchestrator.authoring.tools.browse', 'Browse & select tools')}
          </Button>
        </div>

        {form.tools.length === 0 && inheritedTools.size === 0 ? (
          <EmptyState
            title={t('agent_orchestrator.authoring.tools.noneSelectedTitle', 'No tools selected')}
            description={t(
              'agent_orchestrator.authoring.tools.noneSelectedDescription',
              'Agents without tools can still analyze their input payload directly.',
            )}
          />
        ) : (
          <div className="flex flex-wrap gap-1.5" data-testid="selected-tools-list">
            {form.tools.map((toolId) => (
              <Tag key={toolId} variant="neutral" className="gap-1 font-mono text-xs">
                <span>{toolId}</span>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onChange('tools', form.tools.filter((id) => id !== toolId))}
                  aria-label={t('agent_orchestrator.authoring.tools.remove', 'Remove tool {tool}', { tool: toolId })}
                >
                  <X className="size-3" />
                </button>
              </Tag>
            ))}
            {Array.from(inheritedTools)
              .filter((id) => !form.tools.includes(id))
              .map((toolId) => (
                <Tag key={`skill:${toolId}`} variant="info" className="font-mono text-xs">
                  {toolId} ({t('agent_orchestrator.authoring.tools.viaSkill', 'skill')})
                </Tag>
              ))}
          </div>
        )}
      </section>
    </>
  )
}
