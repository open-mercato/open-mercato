"use client"

import * as React from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import type { AiAgentReasoningEffort } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { orbPaletteSwatchStyle, resolveOrbPalette } from '../orbPalettes'
import { formatUsdEstimate } from '../orbTokenEstimate'
import type { AgentDefinitionFormState, AuthoringCatalogDto } from '../types'

const DEFAULT_OPTION = '__default__'
type ModalityFilter = 'all' | 'image' | 'pdf' | 'reasoning'

type ModelInspectorProps = {
  form: AgentDefinitionFormState
  catalog: AuthoringCatalogDto
  fieldErrors: Record<string, string[]>
  disabled: boolean
  onChange: <K extends keyof AgentDefinitionFormState>(key: K, value: AgentDefinitionFormState[K]) => void
}

export function ModelInspector({
  form,
  catalog,
  fieldErrors,
  disabled,
  onChange,
}: ModelInspectorProps) {
  const t = useT()
  const locale = useLocale()
  const [modelQuery, setModelQuery] = React.useState('')
  const [modalityFilter, setModalityFilter] = React.useState<ModalityFilter>('all')
  const [showAdvanced, setShowAdvanced] = React.useState(false)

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
    setModelQuery('')
    setModalityFilter('all')
    if (!nextProvider) {
      onChange('defaultModel', null)
      return
    }
    const providerObj = catalog.providers.find((p) => p.id === nextProvider)
    if (form.defaultModel && !providerObj?.models.some((m) => m.id === form.defaultModel)) {
      onChange('defaultModel', null)
    }
  }

  const models = activeProvider?.models ?? []
  const showModelSearch = models.length > 4

  const filteredModels = React.useMemo(() => {
    const q = modelQuery.trim().toLowerCase()
    return models.filter((m) => {
      if (q && !m.id.toLowerCase().includes(q) && !m.label.toLowerCase().includes(q)) return false
      if (modalityFilter === 'image' && !m.inputModalities?.includes('image')) return false
      if (modalityFilter === 'pdf' && !m.inputModalities?.includes('pdf')) return false
      if (modalityFilter === 'reasoning' && !m.tags?.includes('reasoning')) return false
      return true
    })
  }, [models, modelQuery, modalityFilter])

  const reasoningOptions: Array<{ value: '' | AiAgentReasoningEffort; label: string }> = [
    { value: '', label: t('agent_orchestrator.authoring.model.reasoning.default', 'Default') },
    { value: 'none', label: t('agent_orchestrator.authoring.model.reasoning.none', 'None') },
    { value: 'low', label: t('agent_orchestrator.authoring.model.reasoning.low', 'Low') },
    { value: 'medium', label: t('agent_orchestrator.authoring.model.reasoning.medium', 'Medium') },
    { value: 'high', label: t('agent_orchestrator.authoring.model.reasoning.high', 'High') },
  ]

  const errText = fieldErrors.defaultProvider?.[0] ?? fieldErrors.defaultModel?.[0] ?? fieldErrors.modelSettings?.[0] ?? null

  return (
    <div className="space-y-4" data-testid="inspector-model">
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

      {activeProvider ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <Label>{t('agent_orchestrator.authoring.fields.defaultModel', 'Model')}</Label>
            <button
              type="button"
              disabled={disabled || form.defaultModel === null}
              onClick={() => onChange('defaultModel', null)}
              className="text-xs text-accent-indigo hover:underline disabled:opacity-40"
            >
              {t('agent_orchestrator.authoring.model.useDefaultModel', 'Use default model')}
            </button>
          </div>

          {missingSavedModel ? (
            <Alert status="warning" style="lighter" size="sm">
              <AlertDescription>
                {t(
                  'agent_orchestrator.authoring.model.missingSavedModelNotice',
                  'Saved model "{model}" is not in the current allowlist.',
                  { model: missingSavedModel },
                )}
              </AlertDescription>
            </Alert>
          ) : null}

          {showModelSearch ? (
            <div className="space-y-2">
              <Input
                type="search"
                value={modelQuery}
                disabled={disabled}
                onChange={(e) => setModelQuery(e.target.value)}
                placeholder={t('agent_orchestrator.authoring.model.searchPlaceholder', 'Filter {count} models…', {
                  count: models.length,
                })}
              />
              <div className="flex flex-wrap gap-1.5">
                {(['all', 'image', 'pdf', 'reasoning'] as const).map((filter) => {
                  const filterLabel =
                    filter === 'all'
                      ? t('agent_orchestrator.authoring.model.filterAll', 'All')
                      : filter === 'image'
                        ? t('agent_orchestrator.authoring.model.filterImage', 'Image')
                        : filter === 'pdf'
                          ? t('agent_orchestrator.authoring.model.filterPdf', 'PDF')
                          : t('agent_orchestrator.authoring.model.filterReasoning', 'Reasoning')
                  return (
                    <button
                      key={filter}
                      type="button"
                      onClick={() => setModalityFilter(filter)}
                      className={cn(
                        'rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:shadow-focus',
                        modalityFilter === filter
                          ? 'border-accent-indigo bg-accent-indigo/10 text-accent-indigo'
                          : 'border-border bg-muted text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {filterLabel}
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}

          <div
            className={cn('space-y-1.5', showModelSearch && 'max-h-60 overflow-y-auto pr-1')}
            data-testid="model-select"
          >
            {filteredModels.map((model) => {
              const selected = form.defaultModel === model.id
              const palette = resolveOrbPalette({
                providerId: activeProvider.id,
                modelId: model.id,
                tags: model.tags,
              })
              return (
                <button
                  key={model.id}
                  type="button"
                  disabled={disabled}
                  aria-pressed={selected}
                  onClick={() => onChange('defaultModel', model.id)}
                  data-testid={`model-option-${model.id}`}
                  className={cn(
                    'flex w-full items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:shadow-focus',
                    selected
                      ? 'border-accent-indigo bg-accent-indigo/5'
                      : 'border-border bg-card hover:border-accent-indigo/50',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className="size-6 shrink-0 rounded-full"
                    style={{ background: orbPaletteSwatchStyle(palette) }}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-foreground">{model.label}</span>
                    <span className="block truncate font-mono text-xs text-muted-foreground">{model.id}</span>
                    {model.pricing ? (
                      <span className="block text-xs text-muted-foreground">
                        {t('agent_orchestrator.authoring.model.pricingRate', '{inPrice} in, {outPrice} out / 1M', {
                          inPrice: formatUsdEstimate(model.pricing.inputPerMillionUsd, locale),
                          outPrice: formatUsdEstimate(model.pricing.outputPerMillionUsd, locale),
                        })}
                      </span>
                    ) : null}
                  </span>
                  {model.inputModalities && model.inputModalities.length > 0 ? (
                    <span className="flex shrink-0 flex-wrap justify-end gap-1">
                      {model.inputModalities
                        .filter((mod) => mod !== 'text')
                        .map((mod) => {
                          const modalityLabel =
                            mod === 'image'
                              ? t('agent_orchestrator.authoring.model.filterImage', 'Image')
                              : mod === 'pdf'
                                ? t('agent_orchestrator.authoring.model.filterPdf', 'PDF')
                                : mod === 'file'
                                  ? t('agent_orchestrator.authoring.model.modalityFile', 'File')
                                  : mod
                          return (
                            <Tag key={mod} variant="success" className="px-1.5 py-0 text-xs">
                              {modalityLabel}
                            </Tag>
                          )
                        })}
                    </span>
                  ) : null}
                </button>
              )
            })}
            {filteredModels.length === 0 ? (
              <p className="py-2 text-xs text-muted-foreground">
                {t('agent_orchestrator.authoring.model.noMatches', 'No models match this filter.')}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="space-y-1.5">
        <Label>{t('agent_orchestrator.authoring.model.reasoningEffortLabel', 'Reasoning effort')}</Label>
        <div
          className="grid grid-cols-5 gap-1 rounded-lg border border-border bg-muted p-1"
          role="radiogroup"
          aria-label={t('agent_orchestrator.authoring.model.reasoningEffortLabel', 'Reasoning effort')}
        >
          {reasoningOptions.map((opt) => {
            const selected = form.reasoningEffort === opt.value
            return (
              <button
                key={opt.value || 'default'}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                onClick={() => onChange('reasoningEffort', opt.value)}
                data-testid={`reasoning-effort-${opt.value || 'default'}`}
                className={cn(
                  'rounded-md px-1.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:shadow-focus',
                  selected
                    ? 'bg-card text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {opt.label}
              </button>
            )
          })}
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2">
        <div className="space-y-1">
          <Label htmlFor="agent-def-temp" className="text-xs">
            {t('agent_orchestrator.authoring.fields.temperature', 'Temperature (0–2)')}
          </Label>
          <Input
            id="agent-def-temp"
            type="number"
            step="any"
            min={0}
            max={2}
            value={form.temperature}
            disabled={disabled}
            onChange={(e) => onChange('temperature', e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="agent-def-max-steps" className="text-xs">
            {t('agent_orchestrator.authoring.fields.maxSteps', 'Max steps (1–25)')}
          </Label>
          <Input
            id="agent-def-max-steps"
            type="number"
            min={1}
            max={25}
            value={form.maxSteps}
            disabled={disabled}
            onChange={(e) => onChange('maxSteps', e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="agent-def-max-tokens" className="text-xs">
            {t('agent_orchestrator.authoring.fields.maxOutputTokens', 'Max output tokens')}
          </Label>
          <Input
            id="agent-def-max-tokens"
            type="number"
            min={1}
            max={32768}
            value={form.maxOutputTokens}
            disabled={disabled}
            onChange={(e) => onChange('maxOutputTokens', e.target.value)}
          />
        </div>
      </div>

      {errText ? <p className="text-xs text-status-error-text">{errText}</p> : null}

      <div className="border-t border-border pt-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setShowAdvanced((v) => !v)}
          className="px-1 text-xs text-muted-foreground"
        >
          {showAdvanced ? <ChevronDown className="mr-1 size-3.5" /> : <ChevronRight className="mr-1 size-3.5" />}
          {t('agent_orchestrator.authoring.model.advancedToggle', 'Advanced model parameters')}
        </Button>

        {showAdvanced ? (
          <div className="mt-2 grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <Label htmlFor="agent-def-top-p" className="text-xs">
                {t('agent_orchestrator.authoring.fields.topP', 'Top P (0–1)')}
              </Label>
              <Input
                id="agent-def-top-p"
                type="number"
                step="any"
                min={0}
                max={1}
                value={form.topP}
                disabled={disabled}
                onChange={(e) => onChange('topP', e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-def-top-k" className="text-xs">
                {t('agent_orchestrator.authoring.fields.topK', 'Top K (1–1000)')}
              </Label>
              <Input
                id="agent-def-top-k"
                type="number"
                min={1}
                max={1000}
                value={form.topK}
                disabled={disabled}
                onChange={(e) => onChange('topK', e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-def-seed" className="text-xs">
                {t('agent_orchestrator.authoring.fields.seed', 'Seed')}
              </Label>
              <Input
                id="agent-def-seed"
                type="number"
                value={form.seed}
                disabled={disabled}
                onChange={(e) => onChange('seed', e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-def-presence-penalty" className="text-xs">
                {t('agent_orchestrator.authoring.fields.presencePenalty', 'Presence penalty (-2–2)')}
              </Label>
              <Input
                id="agent-def-presence-penalty"
                type="number"
                step="any"
                min={-2}
                max={2}
                value={form.presencePenalty}
                disabled={disabled}
                onChange={(e) => onChange('presencePenalty', e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="agent-def-frequency-penalty" className="text-xs">
                {t('agent_orchestrator.authoring.fields.frequencyPenalty', 'Frequency penalty (-2–2)')}
              </Label>
              <Input
                id="agent-def-frequency-penalty"
                type="number"
                step="any"
                min={-2}
                max={2}
                value={form.frequencyPenalty}
                disabled={disabled}
                onChange={(e) => onChange('frequencyPenalty', e.target.value)}
              />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
