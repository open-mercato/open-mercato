"use client"

import * as React from 'react'
import { X } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Input } from '@open-mercato/ui/primitives/input'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { OutcomeSchemaEditor } from '../OutcomeSchemaEditor'
import type { AgentDefinitionFormState, CatalogAllowedActionItem } from '../types'

const MAX_ALLOWED_ACTIONS = 50

type OutputAndActionsInspectorProps = {
  form: AgentDefinitionFormState
  catalogActions: CatalogAllowedActionItem[]
  disabled: boolean
  onAllowedActionsChange: (next: string[]) => void
  onOutcomeSchemaChange: (next: Record<string, unknown>, jsonText?: string) => void
  onOutcomeJsonTextChange: (text: string) => void
  onVisualValidityChange: (valid: boolean) => void
}

export function OutputAndActionsInspector({
  form,
  catalogActions,
  disabled,
  onAllowedActionsChange,
  onOutcomeSchemaChange,
  onOutcomeJsonTextChange,
  onVisualValidityChange,
}: OutputAndActionsInspectorProps) {
  const t = useT()
  const [actionQuery, setActionQuery] = React.useState('')

  const missingActions = React.useMemo(
    () => form.allowedActions.filter((id) => !catalogActions.some((action) => action.id === id)),
    [form.allowedActions, catalogActions],
  )

  const filteredActions = React.useMemo(() => {
    const q = actionQuery.trim().toLowerCase()
    if (!q) return catalogActions
    return catalogActions.filter(
      (a) => a.id.toLowerCase().includes(q) || a.label.toLowerCase().includes(q),
    )
  }, [catalogActions, actionQuery])

  const toggleAllowedAction = (actionId: string) => {
    const exists = form.allowedActions.includes(actionId)
    const next = exists
      ? form.allowedActions.filter((a) => a !== actionId)
      : form.allowedActions.length < MAX_ALLOWED_ACTIONS
        ? [...form.allowedActions, actionId]
        : form.allowedActions
    onAllowedActionsChange(next)
  }

  return (
    <div className="space-y-5" data-testid="inspector-output">
      {form.resultKind === 'proposal' ? (
        <div className="space-y-3 border-b border-border pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              {t('agent_orchestrator.authoring.allowedActions.heading', 'Allowed actions ({count} / {max})', {
                count: form.allowedActions.length,
                max: MAX_ALLOWED_ACTIONS,
              })}
            </h3>
            {catalogActions.length > 6 ? (
              <Input
                type="search"
                value={actionQuery}
                disabled={disabled}
                onChange={(e) => setActionQuery(e.target.value)}
                placeholder={t('agent_orchestrator.authoring.allowedActions.search', 'Filter actions…')}
                className="w-40"
              />
            ) : null}
          </div>

          {missingActions.length > 0 ? (
            <div className="space-y-1.5" data-testid="missing-allowed-actions-list">
              <p className="text-xs text-status-warning-text">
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
              <AlertTitle>
                {t(
                  'agent_orchestrator.authoring.allowedActions.unrestrictedTitle',
                  'Any workflow-safe action allowed (not narrowed)',
                )}
              </AlertTitle>
              <AlertDescription>
                {t(
                  'agent_orchestrator.authoring.allowedActions.unrestrictedDescription',
                  'With nothing selected, this agent can propose any action from the workflow catalogue. Select specific actions below to restrict it to only those actions.',
                )}
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="max-h-52 divide-y divide-border overflow-y-auto pr-1" data-testid="allowed-actions-list">
            {filteredActions.map((action) => {
              const checked = form.allowedActions.includes(action.id)
              const effectiveRisk = action.risk ?? 'high'
              const riskVariant =
                effectiveRisk === 'low' ? 'success' : effectiveRisk === 'medium' ? 'warning' : 'error'
              return (
                <label
                  key={action.id}
                  className="flex cursor-pointer items-center justify-between gap-2.5 py-2"
                >
                  <span className="flex min-w-0 items-start gap-2">
                    <Checkbox
                      checked={checked}
                      disabled={disabled || (!checked && form.allowedActions.length >= MAX_ALLOWED_ACTIONS)}
                      onCheckedChange={() => toggleAllowedAction(action.id)}
                      className="mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block truncate font-mono text-xs font-medium text-foreground">
                        {action.id}
                      </span>
                      <span className="block text-xs text-muted-foreground">{action.kind}</span>
                    </span>
                  </span>
                  <StatusBadge variant={riskVariant}>{effectiveRisk}</StatusBadge>
                </label>
              )
            })}
          </div>

          <p className="text-xs text-muted-foreground">
            {t(
              'agent_orchestrator.authoring.allowedActions.riskServerNote',
              'Risk is declared on the server. An undeclared action counts as high regardless of what the agent reports.',
            )}
          </p>
        </div>
      ) : null}

      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-foreground">
          {t('agent_orchestrator.authoring.sections.outcome', 'OUTCOME contract')}
        </h3>
        <OutcomeSchemaEditor
          value={form.outcomeSchema}
          jsonText={form.outcomeSchemaText}
          resultKind={form.resultKind}
          allowedActions={form.allowedActions}
          onChange={onOutcomeSchemaChange}
          onJsonTextChange={onOutcomeJsonTextChange}
          onVisualValidityChange={onVisualValidityChange}
          disabled={disabled}
        />
      </div>
    </div>
  )
}
