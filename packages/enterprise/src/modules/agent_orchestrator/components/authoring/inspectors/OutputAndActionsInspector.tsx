"use client"

import * as React from 'react'
import { X } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Input } from '@open-mercato/ui/primitives/input'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { OutcomeSchemaEditor } from '../OutcomeSchemaEditor'
import type { AgentDefinitionFormState, CatalogAllowedActionItem, VisualFieldRow } from '../types'

const MAX_ALLOWED_ACTIONS = 50

type OutputAndActionsInspectorProps = {
  form: AgentDefinitionFormState
  catalogActions: CatalogAllowedActionItem[]
  disabled: boolean
  onActionScopeModeChange: (mode: 'all' | 'selected') => void
  onAllowedActionsChange: (next: string[]) => void
  onOutcomeSchemaChange: (next: Record<string, unknown>, jsonText?: string) => void
  onOutcomeJsonTextChange: (text: string) => void
  pendingVisualFields: VisualFieldRow[] | null
  onPendingVisualFieldsChange: (next: VisualFieldRow[] | null) => void
}

export function OutputAndActionsInspector({
  form,
  catalogActions,
  disabled,
  onActionScopeModeChange,
  onAllowedActionsChange,
  onOutcomeSchemaChange,
  onOutcomeJsonTextChange,
  pendingVisualFields,
  onPendingVisualFieldsChange,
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

  const handleToggleAllVisible = () => {
    if (form.allowedActions.length > 0) {
      onAllowedActionsChange([])
      return
    }
    const next = filteredActions.slice(0, MAX_ALLOWED_ACTIONS).map((a) => a.id)
    onAllowedActionsChange(next)
  }

  return (
    <div className="space-y-5" data-testid="inspector-output">
      {form.resultKind === 'proposal' ? (
        <div className="space-y-3 border-b border-border pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              {t('agent_orchestrator.authoring.allowedActions.scopeLabel', 'Action scope')}
            </h3>
            {form.actionScopeMode === 'selected' ? (
              <Tag variant={form.allowedActions.length === 0 ? 'error' : 'success'} className="font-mono text-xs">
                {`${form.allowedActions.length} / ${MAX_ALLOWED_ACTIONS}`}
              </Tag>
            ) : (
              <Tag variant="warning" className="text-xs">
                {t('agent_orchestrator.authoring.allowedActions.modeAll', 'All workflow actions')}
              </Tag>
            )}
          </div>

          <div
            className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted p-1"
            role="radiogroup"
            aria-label={t('agent_orchestrator.authoring.allowedActions.scopeLabel', 'Action scope')}
          >
            <button
              type="button"
              role="radio"
              aria-checked={form.actionScopeMode === 'all'}
              disabled={disabled}
              onClick={() => onActionScopeModeChange('all')}
              data-testid="action-scope-all"
              className={cn(
                'rounded-md px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:shadow-focus',
                form.actionScopeMode === 'all'
                  ? 'bg-card text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {t('agent_orchestrator.authoring.allowedActions.modeAll', 'All workflow actions')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={form.actionScopeMode === 'selected'}
              disabled={disabled}
              onClick={() => onActionScopeModeChange('selected')}
              data-testid="action-scope-selected"
              className={cn(
                'rounded-md px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:shadow-focus',
                form.actionScopeMode === 'selected'
                  ? 'bg-card text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {t('agent_orchestrator.authoring.allowedActions.modeSelected', 'Only selected actions')}
            </button>
          </div>

          {form.actionScopeMode === 'all' ? (
            <Alert status="warning" style="lighter" size="sm" data-testid="allowed-actions-all-notice">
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
          ) : (
            <div className="space-y-2.5">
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
                <Alert status="error" style="lighter" size="sm" data-testid="allowed-actions-empty-error">
                  <AlertTitle>
                    {t('agent_orchestrator.authoring.allowedActions.selectAtLeastOneTitle', 'Select at least 1 action')}
                  </AlertTitle>
                  <AlertDescription>
                    {t(
                      'agent_orchestrator.authoring.allowedActions.selectAtLeastOneError',
                      'Select at least one action, or switch Action scope to All workflow actions.',
                    )}
                  </AlertDescription>
                </Alert>
              ) : null}

              {catalogActions.length > 0 ? (
                <div className="flex items-center gap-2">
                  <Input
                    type="search"
                    value={actionQuery}
                    disabled={disabled}
                    onChange={(e) => setActionQuery(e.target.value)}
                    placeholder={t('agent_orchestrator.authoring.allowedActions.search', 'Filter actions…')}
                    className="flex-1"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={disabled || (form.allowedActions.length === 0 && filteredActions.length === 0)}
                    onClick={handleToggleAllVisible}
                    data-testid="allowed-actions-toggle-all"
                  >
                    {form.allowedActions.length > 0
                      ? t('agent_orchestrator.authoring.allowedActions.deselectAll', 'Deselect all')
                      : t('agent_orchestrator.authoring.allowedActions.selectAll', 'Select all')}
                  </Button>
                </div>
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
            </div>
          )}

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
          pendingVisualFields={pendingVisualFields}
          onPendingVisualFieldsChange={onPendingVisualFieldsChange}
          onChange={onOutcomeSchemaChange}
          onJsonTextChange={onOutcomeJsonTextChange}
          disabled={disabled}
        />
      </div>
    </div>
  )
}
