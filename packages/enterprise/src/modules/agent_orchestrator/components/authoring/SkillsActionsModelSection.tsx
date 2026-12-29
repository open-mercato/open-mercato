"use client"

import * as React from 'react'
import { X } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { AgentDefinitionFormState, AuthoringCatalogDto } from './types'

const DEFAULT_OPTION = '__default__'
const MAX_SKILLS = 20
const MAX_ALLOWED_ACTIONS = 50

type SkillsActionsModelSectionProps = {
  form: AgentDefinitionFormState
  catalog: AuthoringCatalogDto
  fieldErrors: Record<string, string[]>
  disabled: boolean
  onChange: <K extends keyof AgentDefinitionFormState>(key: K, value: AgentDefinitionFormState[K]) => void
  onAllowedActionsChange: (next: string[]) => void
}

export function SkillsActionsModelSection({
  form,
  catalog,
  fieldErrors,
  disabled,
  onChange,
  onAllowedActionsChange,
}: SkillsActionsModelSectionProps) {
  const t = useT()
  const [skillSearch, setSkillSearch] = React.useState('')

  const filteredSkills = React.useMemo(() => {
    const q = skillSearch.trim().toLowerCase()
    if (!q) return catalog.skills
    return catalog.skills.filter(
      (s) => s.id.toLowerCase().includes(q) || s.label.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    )
  }, [catalog.skills, skillSearch])

  const activeProvider = React.useMemo(
    () => catalog.providers.find((p) => p.id === form.defaultProvider) ?? null,
    [catalog.providers, form.defaultProvider],
  )

  const unconfiguredSavedProvider =
    form.defaultProvider && !activeProvider ? form.defaultProvider : null
  const missingSavedModel =
    form.defaultModel && !(activeProvider?.models ?? []).some((m) => m.id === form.defaultModel)
      ? form.defaultModel
      : null

  const resolvedDefaultPreview = React.useMemo(() => {
    if (!form.defaultProvider) {
      return catalog.resolvedDefault
        ? { providerId: catalog.resolvedDefault.providerId, modelId: catalog.resolvedDefault.modelId }
        : null
    }
    if (!form.defaultModel && activeProvider?.defaultModel) {
      return { providerId: activeProvider.id, modelId: activeProvider.defaultModel }
    }
    return null
  }, [form.defaultProvider, form.defaultModel, catalog.resolvedDefault, activeProvider])

  const handleProviderChange = (value: string) => {
    const nextProvider = value === DEFAULT_OPTION ? null : value
    onChange('defaultProvider', nextProvider)
    if (!nextProvider) {
      onChange('defaultModel', null)
      return
    }
    const providerObj = catalog.providers.find((p) => p.id === nextProvider)
    if (form.defaultModel && !providerObj?.models.some((m) => m.id === form.defaultModel)) {
      onChange('defaultModel', null)
    }
  }

  const toggleSkill = (skillId: string) => {
    const next = form.skills.includes(skillId)
      ? form.skills.filter((s) => s !== skillId)
      : form.skills.length < MAX_SKILLS
        ? [...form.skills, skillId]
        : form.skills
    onChange('skills', next)
  }

  const toggleAllowedAction = (actionId: string) => {
    const next = form.allowedActions.includes(actionId)
      ? form.allowedActions.filter((a) => a !== actionId)
      : form.allowedActions.length < MAX_ALLOWED_ACTIONS
        ? [...form.allowedActions, actionId]
        : form.allowedActions
    onAllowedActionsChange(next)
  }

  const missingSkills = React.useMemo(
    () => form.skills.filter((skillId) => !catalog.skills.some((skill) => skill.id === skillId)),
    [form.skills, catalog.skills],
  )

  const missingActions = React.useMemo(
    () => form.allowedActions.filter((actionId) => !catalog.allowedActions.some((action) => action.id === actionId)),
    [form.allowedActions, catalog.allowedActions],
  )

  const errText = (field: string) => fieldErrors[field]?.[0] ?? null

  return (
    <>
      <section className="space-y-4 rounded-xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-foreground">
            {t('agent_orchestrator.authoring.skills.heading', 'Skills ({count} / {max})', {
              count: form.skills.length,
              max: MAX_SKILLS,
            })}
          </h2>
          {catalog.skills.length > 0 ? (
            <Input
              value={skillSearch}
              disabled={disabled}
              onChange={(e) => setSkillSearch(e.target.value)}
              className="w-60"
              placeholder={t('agent_orchestrator.authoring.skills.search', 'Filter skills…')}
            />
          ) : null}
        </div>
        {missingSkills.length > 0 ? (
          <div className="space-y-1.5" data-testid="missing-skills-list">
            <p className="text-xs text-muted-foreground">
              {t(
                'agent_orchestrator.authoring.skills.missingNotice',
                'Unavailable saved skills (remove before saving):',
              )}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {missingSkills.map((skillId) => (
                <Tag key={skillId} variant="warning" className="gap-1 font-mono text-xs">
                  <span>{skillId}</span>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => toggleSkill(skillId)}
                    aria-label={t('agent_orchestrator.authoring.skills.removeMissing', 'Remove unavailable skill {skill}', {
                      skill: skillId,
                    })}
                  >
                    <X className="size-3" />
                  </button>
                </Tag>
              ))}
            </div>
          </div>
        ) : null}
        {catalog.skills.length === 0 ? (
          <EmptyState
            title={t('agent_orchestrator.authoring.skills.emptyTitle', 'No skills available')}
            description={t(
              'agent_orchestrator.authoring.skills.emptyDescription',
              'Skills are optional reusable instruction and read-only tool packs.',
            )}
          />
        ) : (
          <ul className="grid gap-2 sm:grid-cols-2" data-testid="skills-selector">
            {filteredSkills.map((skill) => {
              const checked = form.skills.includes(skill.id)
              return (
                <li key={skill.id}>
                  <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border p-3 hover:bg-accent/30">
                    <Checkbox
                      checked={checked}
                      disabled={disabled || (!checked && form.skills.length >= MAX_SKILLS)}
                      onCheckedChange={() => toggleSkill(skill.id)}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-foreground">{skill.label}</p>
                      <p className="font-mono text-xs text-muted-foreground">{skill.id}</p>
                      {skill.description ? <p className="mt-1 text-xs text-muted-foreground">{skill.description}</p> : null}
                    </div>
                  </label>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {form.resultKind === 'proposal' ? (
        <section className="space-y-4 rounded-xl border border-border bg-card p-5">
          <h2 className="text-base font-semibold text-foreground">
            {t('agent_orchestrator.authoring.allowedActions.heading', 'Allowed actions ({count} / {max})', {
              count: form.allowedActions.length,
              max: MAX_ALLOWED_ACTIONS,
            })}
          </h2>
          {missingActions.length > 0 ? (
            <div className="space-y-1.5" data-testid="missing-allowed-actions-list">
              <p className="text-xs text-muted-foreground">
                {t(
                  'agent_orchestrator.authoring.allowedActions.missingNotice',
                  'Unavailable saved actions (remove before saving):',
                )}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {missingActions.map((actionId) => (
                  <Tag key={actionId} variant="warning" className="gap-1 font-mono text-xs">
                    <span>{actionId}</span>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => toggleAllowedAction(actionId)}
                      aria-label={t(
                        'agent_orchestrator.authoring.allowedActions.removeMissing',
                        'Remove unavailable action {action}',
                        { action: actionId },
                      )}
                    >
                      <X className="size-3" />
                    </button>
                  </Tag>
                ))}
              </div>
            </div>
          ) : null}
          {form.allowedActions.length === 0 ? (
            <Alert>
              <AlertTitle>{t('agent_orchestrator.authoring.allowedActions.unrestrictedTitle', 'Unrestricted action catalogue')}</AlertTitle>
              <AlertDescription>
                {t(
                  'agent_orchestrator.authoring.allowedActions.unrestrictedDescription',
                  'Leave empty to allow any workflow-safe action, or select specific actions below to narrow what this agent can propose.',
                )}
              </AlertDescription>
            </Alert>
          ) : null}
          <div className="grid max-h-60 gap-2 overflow-y-auto sm:grid-cols-2" data-testid="allowed-actions-list">
            {catalog.allowedActions.map((action) => {
              const checked = form.allowedActions.includes(action.id)
              return (
                <label
                  key={action.id}
                  className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border p-2.5 hover:bg-accent/30"
                >
                  <Checkbox
                    checked={checked}
                    disabled={disabled || (!checked && form.allowedActions.length >= MAX_ALLOWED_ACTIONS)}
                    onCheckedChange={() => toggleAllowedAction(action.id)}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-mono text-xs font-medium text-foreground">{action.id}</p>
                    <p className="text-xs text-muted-foreground">
                      {action.kind} · {action.risk ?? 'high'}
                    </p>
                  </div>
                </label>
              )
            })}
          </div>
        </section>
      ) : null}

      <section className="space-y-4 rounded-xl border border-border bg-card p-5">
        <h2 className="text-base font-semibold text-foreground">
          {t('agent_orchestrator.authoring.sections.modelAndSample', 'Model settings & sample input')}
        </h2>
        <div className="space-y-2">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>{t('agent_orchestrator.authoring.fields.defaultProvider', 'Provider')}</Label>
              <Select
                value={form.defaultProvider ?? DEFAULT_OPTION}
                disabled={disabled}
                onValueChange={handleProviderChange}
              >
                <SelectTrigger data-testid="provider-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_OPTION}>
                    {t('agent_orchestrator.authoring.model.useDefaultProvider', 'Use default provider')}
                  </SelectItem>
                  {unconfiguredSavedProvider ? (
                    <SelectItem value={unconfiguredSavedProvider} disabled>
                      {t('agent_orchestrator.authoring.model.providerNotConfigured', '{provider} (not configured)', {
                        provider: unconfiguredSavedProvider,
                      })}
                    </SelectItem>
                  ) : null}
                  {catalog.providers.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>{t('agent_orchestrator.authoring.fields.defaultModel', 'Model')}</Label>
              <Select
                value={form.defaultModel ?? DEFAULT_OPTION}
                disabled={disabled || !form.defaultProvider || Boolean(unconfiguredSavedProvider)}
                onValueChange={(v) => onChange('defaultModel', v === DEFAULT_OPTION ? null : v)}
              >
                <SelectTrigger data-testid="model-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_OPTION}>
                    {t('agent_orchestrator.authoring.model.useDefaultModel', 'Use default model')}
                  </SelectItem>
                  {missingSavedModel ? (
                    <SelectItem value={missingSavedModel} disabled>
                      {missingSavedModel}
                    </SelectItem>
                  ) : null}
                  {(activeProvider?.models ?? []).map((m) => (
                    <SelectItem key={m.id} value={m.id}>
                      {m.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          {unconfiguredSavedProvider ? (
            <Alert status="warning" style="lighter" size="sm" data-testid="model-provider-unconfigured-notice">
              <AlertDescription>
                {t(
                  'agent_orchestrator.authoring.model.providerNotConfiguredNotice',
                  'Saved provider "{provider}" is not currently configured. It will be preserved on save, or choose a configured provider above.',
                  { provider: unconfiguredSavedProvider },
                )}
              </AlertDescription>
            </Alert>
          ) : resolvedDefaultPreview ? (
            <p className="text-xs text-muted-foreground" data-testid="model-resolved-default">
              {t('agent_orchestrator.authoring.model.currentlyResolvesTo', 'Currently resolves to: {provider} / {model}', {
                provider: resolvedDefaultPreview.providerId,
                model: resolvedDefaultPreview.modelId,
              })}
            </p>
          ) : null}
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor="agent-def-max-steps">{t('agent_orchestrator.authoring.fields.maxSteps', 'Max steps (1–25)')}</Label>
            <Input id="agent-def-max-steps" type="number" min={1} max={25} value={form.maxSteps} disabled={disabled} onChange={(e) => onChange('maxSteps', e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="agent-def-temp">{t('agent_orchestrator.authoring.fields.temperature', 'Temperature (0–2)')}</Label>
            <Input id="agent-def-temp" type="number" step="any" min={0} max={2} value={form.temperature} disabled={disabled} onChange={(e) => onChange('temperature', e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="agent-def-max-tokens">{t('agent_orchestrator.authoring.fields.maxOutputTokens', 'Max output tokens')}</Label>
            <Input id="agent-def-max-tokens" type="number" min={1} max={32768} value={form.maxOutputTokens} disabled={disabled} onChange={(e) => onChange('maxOutputTokens', e.target.value)} />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="agent-def-sample-input">{t('agent_orchestrator.authoring.fields.sampleInput', 'Sample input JSON (Playground)')}</Label>
          <p className="text-xs text-muted-foreground">
            {t(
              'agent_orchestrator.authoring.sampleInputPiiWarning',
              'Use synthetic fixture data only — never paste live customer PII. Encrypted at rest and visible only to agent authors.',
            )}
          </p>
          <Textarea
            id="agent-def-sample-input"
            value={form.sampleInputText}
            disabled={disabled}
            onChange={(e) => onChange('sampleInputText', e.target.value)}
            rows={4}
            className="font-mono text-xs"
            placeholder={'{\n  "dealId": "sample-123"\n}'}
          />
          {errText('sampleInput') ? <p className="text-xs text-destructive">{errText('sampleInput')}</p> : null}
        </div>
      </section>
    </>
  )
}
