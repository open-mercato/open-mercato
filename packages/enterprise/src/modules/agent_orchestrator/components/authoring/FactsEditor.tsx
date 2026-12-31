"use client"

import * as React from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import type { AgentFactView } from '../types'

const MAX_FACTS = 30
const FACT_SOURCES: Array<AgentFactView['source']> = ['input', 'payload', 'output']
const FACT_FORMATS: Array<NonNullable<AgentFactView['format']> | 'none'> = ['none', 'text', 'number', 'boolean', 'percent']

type FactsEditorProps = {
  facts: AgentFactView[]
  onChange: (next: AgentFactView[]) => void
  disabled?: boolean
  checkPath?: (fact: AgentFactView) => boolean
}

export function FactsEditor({ facts, onChange, disabled = false, checkPath }: FactsEditorProps) {
  const t = useT()

  const addFact = () => {
    if (facts.length >= MAX_FACTS) return
    onChange([...facts, { label: '', source: 'payload', path: '' }])
  }

  const updateFact = (index: number, patch: Partial<AgentFactView>) => {
    onChange(facts.map((fact, idx) => (idx === index ? { ...fact, ...patch } : fact)))
  }

  const removeFact = (index: number) => {
    onChange(facts.filter((_, idx) => idx !== index))
  }

  const moveFact = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= facts.length) return
    const next = [...facts]
    const [item] = next.splice(index, 1)
    next.splice(target, 0, item)
    onChange(next)
  }

  return (
    <div className="space-y-3" data-testid="facts-editor">
      {facts.length === 0 ? (
        <EmptyState
          title={t('agent_orchestrator.authoring.facts.emptyTitle', 'No Caseload facts declared')}
          description={t(
            'agent_orchestrator.authoring.facts.emptyDescription',
            'Optional: declare key fields from the run input, proposal payload, or output to highlight in the Caseload review card.',
          )}
        />
      ) : (
        <div className="space-y-2.5">
          {facts.map((fact, index) => {
            const pathFound = checkPath ? checkPath(fact) : null
            return (
              <div
                key={index}
                className="space-y-2.5 rounded-lg border border-border bg-muted/40 p-3"
                data-testid={`fact-row-${index}`}
              >
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label className="text-xs">{t('agent_orchestrator.authoring.facts.label', 'Label')}</Label>
                    <Input
                      value={fact.label}
                      disabled={disabled}
                      onChange={(e) => updateFact(index, { label: e.target.value })}
                      placeholder={t('agent_orchestrator.authoring.facts.labelPlaceholder', 'Label (e.g. Deal value)')}
                      aria-label={t('agent_orchestrator.authoring.facts.label', 'Fact label')}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">{t('agent_orchestrator.authoring.facts.source', 'Source')}</Label>
                    <Select
                      value={fact.source}
                      disabled={disabled}
                      onValueChange={(value) => updateFact(index, { source: value as AgentFactView['source'] })}
                    >
                      <SelectTrigger aria-label={t('agent_orchestrator.authoring.facts.source', 'Fact source')}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {FACT_SOURCES.map((src) => (
                          <SelectItem key={src} value={src}>
                            {src}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">{t('agent_orchestrator.authoring.facts.path', 'Path')}</Label>
                    <Input
                      value={fact.path}
                      disabled={disabled}
                      onChange={(e) => updateFact(index, { path: e.target.value })}
                      placeholder={t('agent_orchestrator.authoring.facts.pathPlaceholder', 'Dot path (e.g. options.0.actions.0.payload.amount)')}
                      aria-label={t('agent_orchestrator.authoring.facts.path', 'Fact path')}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs">{t('agent_orchestrator.authoring.facts.format', 'Format')}</Label>
                    <Select
                      value={fact.format ?? 'none'}
                      disabled={disabled}
                      onValueChange={(value) =>
                        updateFact(index, {
                          format: value === 'none' ? undefined : (value as NonNullable<AgentFactView['format']>),
                        })
                      }
                    >
                      <SelectTrigger aria-label={t('agent_orchestrator.authoring.facts.format', 'Fact format')}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {FACT_FORMATS.map((fmt) => (
                          <SelectItem key={fmt} value={fmt}>
                            {fmt === 'none' ? t('agent_orchestrator.authoring.facts.formatDefault', 'Auto') : fmt}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span
                    className={cn(
                      'text-xs',
                      pathFound === false
                        ? 'text-status-error-text'
                        : pathFound === true
                          ? 'text-status-success-text'
                          : 'text-muted-foreground',
                    )}
                  >
                    {pathFound === true
                      ? t('agent_orchestrator.authoring.facts.pathFound', 'Path found')
                      : pathFound === false
                        ? t('agent_orchestrator.authoring.facts.pathNotFound', 'Path not found')
                        : null}
                  </span>
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      disabled={disabled || index === 0}
                      onClick={() => moveFact(index, -1)}
                      aria-label={t('agent_orchestrator.authoring.facts.moveUp', 'Move fact up')}
                    >
                      <ArrowUp className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      disabled={disabled || index === facts.length - 1}
                      onClick={() => moveFact(index, 1)}
                      aria-label={t('agent_orchestrator.authoring.facts.moveDown', 'Move fact down')}
                    >
                      <ArrowDown className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      disabled={disabled}
                      onClick={() => removeFact(index)}
                      aria-label={t('agent_orchestrator.authoring.facts.remove', 'Remove fact')}
                    >
                      <Trash2 className="size-3.5 text-muted-foreground" />
                    </Button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled || facts.length >= MAX_FACTS}
        onClick={addFact}
        data-testid="facts-add-button"
      >
        <Plus className="mr-1.5 size-4" />
        {t('agent_orchestrator.authoring.facts.add', 'Add fact')}
      </Button>
    </div>
  )
}
