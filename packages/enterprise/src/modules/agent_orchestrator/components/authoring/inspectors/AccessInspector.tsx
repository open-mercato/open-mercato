"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Plus, X } from 'lucide-react'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { AgentDefinitionFormState, CatalogFeatureItem, CatalogToolItem } from '../types'

const BASE_RUN_FEATURE = 'agent_orchestrator.agents.run'
const MAX_REQUIRED_FEATURES = 20

type AccessInspectorProps = {
  form: AgentDefinitionFormState
  availableFeatures: CatalogFeatureItem[]
  catalogTools: CatalogToolItem[]
  inheritedTools: ReadonlySet<string>
  fieldErrors: Record<string, string[]>
  disabled: boolean
  onChange: <K extends keyof AgentDefinitionFormState>(key: K, value: AgentDefinitionFormState[K]) => void
}

export function AccessInspector({
  form,
  availableFeatures,
  catalogTools,
  inheritedTools,
  fieldErrors,
  disabled,
  onChange,
}: AccessInspectorProps) {
  const t = useT()
  const [search, setSearch] = React.useState('')

  const selectedFeatures = React.useMemo(() => {
    const parsed = form.requiredFeaturesText
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const set = new Set<string>([BASE_RUN_FEATURE, ...parsed])
    return Array.from(set)
  }, [form.requiredFeaturesText])

  const extraFeatures = React.useMemo(
    () => selectedFeatures.filter((id) => id !== BASE_RUN_FEATURE),
    [selectedFeatures],
  )

  const toolFeatures = React.useMemo(() => {
    const toolMap = new Map(catalogTools.map((tool) => [tool.id, tool]))
    const set = new Set<string>()
    for (const id of [...form.tools, ...inheritedTools]) {
      const tool = toolMap.get(id)
      for (const feat of tool?.requiredFeatures ?? []) {
        set.add(feat)
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [catalogTools, form.tools, inheritedTools])

  const selectableFeatures = React.useMemo(() => {
    const q = search.trim().toLowerCase()
    return availableFeatures.filter((feat) => {
      if (selectedFeatures.includes(feat.id)) return false
      if (!q) return true
      return (
        feat.id.toLowerCase().includes(q) ||
        feat.title.toLowerCase().includes(q) ||
        feat.module.toLowerCase().includes(q)
      )
    })
  }, [availableFeatures, selectedFeatures, search])

  const updateFeatures = (next: string[]) => {
    const normalized = Array.from(new Set([BASE_RUN_FEATURE, ...next]))
    onChange('requiredFeaturesText', normalized.join(', '))
  }

  const addFeature = (featureId: string) => {
    if (selectedFeatures.length >= MAX_REQUIRED_FEATURES || selectedFeatures.includes(featureId)) return
    updateFeatures([...selectedFeatures, featureId])
  }

  const removeFeature = (featureId: string) => {
    if (featureId === BASE_RUN_FEATURE) return
    updateFeatures(selectedFeatures.filter((f) => f !== featureId))
  }

  const errText = fieldErrors.requiredFeatures?.[0] ?? null

  return (
    <div className="space-y-4" data-testid="inspector-access">
      <p className="text-xs text-muted-foreground">
        {t(
          'agent_orchestrator.authoring.access.intro',
          'People and processes need all of these permissions to run this agent.',
        )}
      </p>

      <div className="flex flex-wrap gap-1.5" data-testid="selected-required-features">
        <Tag variant="info" className="font-mono text-xs">
          {BASE_RUN_FEATURE}
        </Tag>
        {extraFeatures.map((featureId) => (
          <Tag key={featureId} variant="neutral" className="gap-1 font-mono text-xs">
            <span>{featureId}</span>
            <Button
              variant="ghost"
              size="icon"
              className="size-5"
              type="button"
              disabled={disabled}
              onClick={() => removeFeature(featureId)}
              aria-label={t('agent_orchestrator.authoring.access.removeFeature', 'Remove permission {feature}', {
                feature: featureId,
              })}
            >
              <X className="size-3" />
            </Button>
          </Tag>
        ))}
      </div>

      {errText ? <p className="text-xs text-status-error-text">{errText}</p> : null}

      <div className="space-y-2">
        <Label htmlFor="agent-access-search" className="text-xs">
          {t('agent_orchestrator.authoring.access.addPermissionLabel', 'Add a permission ({count} / {max})', {
            count: selectedFeatures.length,
            max: MAX_REQUIRED_FEATURES,
          })}
        </Label>
        <Input
          id="agent-access-search"
          type="search"
          value={search}
          disabled={disabled || selectedFeatures.length >= MAX_REQUIRED_FEATURES}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('agent_orchestrator.authoring.access.searchPlaceholder', 'Search your permissions…')}
        />
        <div className="max-h-48 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-card">
          {selectableFeatures.length === 0 ? (
            <p className="px-3 py-2.5 text-xs text-muted-foreground">
              {t('agent_orchestrator.authoring.access.noMatches', 'No matching permissions available.')}
            </p>
          ) : (
            selectableFeatures.slice(0, 40).map((feat) => (
              <Button
                variant="ghost"
                key={feat.id}
                type="button"
                disabled={disabled || selectedFeatures.length >= MAX_REQUIRED_FEATURES}
                onClick={() => addFeature(feat.id)}
                className="h-auto whitespace-normal flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:shadow-focus"
              >
                <span className="min-w-0">
                  <span className="block truncate font-mono text-xs text-foreground">{feat.id}</span>
                  {feat.title !== feat.id ? (
                    <span className="block truncate text-xs text-muted-foreground">{feat.title}</span>
                  ) : null}
                </span>
                <Plus className="size-3.5 shrink-0 text-muted-foreground" />
              </Button>
            ))
          )}
        </div>
      </div>

      <div className="space-y-1.5 rounded-lg border border-border bg-muted/50 p-3">
        <p className="text-xs font-medium text-foreground">
          {t('agent_orchestrator.authoring.access.toolPermissionsHeading', 'Permissions its tools use')}
        </p>
        {toolFeatures.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t('agent_orchestrator.authoring.access.toolPermissionsNone', 'No extra tool permissions required.')}
          </p>
        ) : (
          <div className="flex flex-col gap-0.5">
            {toolFeatures.map((feat) => (
              <span key={feat} className="font-mono text-xs text-muted-foreground">
                {feat}
              </span>
            ))}
          </div>
        )}
        <p className="pt-1 text-xs text-muted-foreground">
          {t(
            'agent_orchestrator.authoring.access.antiEscalationHint',
            'You can only attach tools and permissions that you hold yourself.',
          )}
        </p>
      </div>
    </div>
  )
}
