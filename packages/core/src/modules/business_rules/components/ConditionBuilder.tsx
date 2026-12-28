"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Plus, Sparkles } from 'lucide-react'
import { ConditionGroup, GroupJoinToggle } from './ConditionGroup'
import type { GroupCondition } from './utils/conditionValidation'
import { isGroupCondition, validateConditionExpression } from './utils/conditionValidation'
import { describeConditionExpression } from './utils/conditionSummary'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'

export type ConditionBuilderProps = {
  value: GroupCondition | null | undefined
  onChangeAction: ((value: GroupCondition | null) => void) | ((value: GroupCondition) => void)
  entityType?: string
  maxDepth?: number
  error?: string
  /** Enables the editable JSON mode next to the visual builder. */
  showJsonPreview?: boolean
}

type BuilderMode = 'builder' | 'json'

const EMPTY_GROUP: GroupCondition = { operator: 'AND', rules: [] }
const VALID_LOGICAL_OPERATORS = new Set<string>(['AND', 'OR', 'NOT'])
const VALID_COMPARISON_OPERATORS = new Set<string>([
  '=',
  '==',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'IN',
  'NOT_IN',
  'CONTAINS',
  'NOT_CONTAINS',
  'STARTS_WITH',
  'ENDS_WITH',
  'MATCHES',
  'IS_EMPTY',
  'IS_NOT_EMPTY',
])
const MAX_JSON_NODES = 500

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidConditionExpressionShape(
  expr: unknown,
  depth: number,
  maxDepth: number,
  budget: { nodes: number },
): boolean {
  if (!isPlainObject(expr) || depth > maxDepth) return false
  budget.nodes += 1
  if (budget.nodes > MAX_JSON_NODES) return false

  if ('rules' in expr) {
    if (!Array.isArray(expr.rules)) return false
    if (typeof expr.operator !== 'string' || !VALID_LOGICAL_OPERATORS.has(expr.operator)) return false
    return expr.rules.every((child) => isValidConditionExpressionShape(child, depth + 1, maxDepth, budget))
  }

  if (typeof expr.field !== 'string') return false
  if (typeof expr.operator !== 'string' || !VALID_COMPARISON_OPERATORS.has(expr.operator)) return false
  if (expr.valueField !== undefined && expr.valueField !== null && typeof expr.valueField !== 'string') return false
  return true
}

function isValidConditionGroupShape(value: unknown, maxDepth: number): value is GroupCondition {
  if (!isPlainObject(value) || !isGroupCondition(value)) return false
  return isValidConditionExpressionShape(value, 0, maxDepth, { nodes: 0 })
}

function stringifyCondition(value: GroupCondition | null | undefined): string {
  return value && value.rules?.length ? JSON.stringify(value, null, 2) : ''
}

export function ConditionBuilder({
  value,
  onChangeAction,
  entityType,
  maxDepth = 5,
  error,
  showJsonPreview = false,
}: ConditionBuilderProps) {
  const t = useT()
  const { confirm: confirmDialog, ConfirmDialogElement } = useConfirmDialog()
  const [mode, setMode] = React.useState<BuilderMode>('builder')
  const [jsonDraft, setJsonDraft] = React.useState('')
  const [jsonError, setJsonError] = React.useState<string | null>(null)

  const hasRules = !!value && Array.isArray(value.rules) && value.rules.length > 0
  const root: GroupCondition = value && Array.isArray(value.rules) ? value : EMPTY_GROUP

  const validation = React.useMemo(() => {
    return value ? validateConditionExpression(value, 0, maxDepth, t) : { valid: true, errors: [] }
  }, [value, maxDepth, t])

  const summary = React.useMemo(() => describeConditionExpression(value, t), [value, t])

  const emitChange = React.useCallback(
    (next: GroupCondition | null) => {
      ;(onChangeAction as (val: GroupCondition | null) => void)(next)
    },
    [onChangeAction],
  )

  const handleInitialize = () => {
    emitChange({ operator: 'AND', rules: [{ field: '', operator: '=', value: null }] })
  }

  const handleClear = async () => {
    const confirmed = await confirmDialog({
      title: t('business_rules.components.conditionBuilder.confirm.clearAll'),
      variant: 'destructive',
    })
    if (!confirmed) return
    emitChange(null)
    setJsonDraft('')
    setJsonError(null)
  }

  const openJson = () => {
    setJsonDraft(stringifyCondition(value))
    setJsonError(null)
    setMode('json')
  }

  const applyJson = (text: string) => {
    setJsonDraft(text)
    if (!text.trim()) {
      setJsonError(null)
      emitChange(null)
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      setJsonError(t('business_rules.components.conditionBuilder.json.invalidJson'))
      return
    }
    if (!isValidConditionGroupShape(parsed, maxDepth)) {
      setJsonError(t('business_rules.components.conditionBuilder.json.invalidShape'))
      return
    }
    setJsonError(null)
    emitChange(parsed)
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-medium text-foreground">
            {t('business_rules.components.conditionBuilder.title')}
          </h3>
          {hasRules && (
            <span className="text-xs text-muted-foreground">
              ({t(
                root.rules.length === 1
                  ? 'business_rules.components.conditionBuilder.ruleCount'
                  : 'business_rules.components.conditionBuilder.ruleCount_plural',
                { count: root.rules.length },
              )})
            </span>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {showJsonPreview && (
            <>
              <Button
                type="button"
                size="sm"
                variant={mode === 'builder' ? 'default' : 'outline'}
                aria-pressed={mode === 'builder'}
                onClick={() => {
                  setJsonError(null)
                  setMode('builder')
                }}
              >
                {t('business_rules.components.conditionBuilder.mode.builder')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={mode === 'json' ? 'default' : 'outline'}
                aria-pressed={mode === 'json'}
                onClick={openJson}
              >
                {t('business_rules.components.conditionBuilder.mode.json')}
              </Button>
            </>
          )}
          {hasRules && (
            <Button type="button" size="sm" variant="ghost" onClick={handleClear}>
              {t('business_rules.components.conditionBuilder.clearAll')}
            </Button>
          )}
        </div>
      </div>

      {mode === 'json' ? (
        <div className="space-y-2">
          <Textarea
            value={jsonDraft}
            rows={12}
            className="font-mono text-xs"
            aria-label={t('business_rules.components.conditionBuilder.mode.json')}
            aria-invalid={jsonError ? true : undefined}
            placeholder={t('business_rules.components.conditionBuilder.json.placeholder')}
            onChange={(event) => applyJson(event.target.value)}
          />
          {jsonError && <p className="text-sm text-status-error-text">{jsonError}</p>}
        </div>
      ) : !hasRules ? (
        <div className="flex flex-col items-center justify-center rounded-lg border-2 border-dashed border-border bg-muted p-8">
          <p className="mb-4 text-sm text-muted-foreground">
            {t('business_rules.components.conditionBuilder.emptyMessage')}
          </p>
          <Button type="button" onClick={handleInitialize} variant="outline" size="sm">
            <Plus className="size-4" aria-hidden="true" />
            {t('business_rules.components.conditionBuilder.addFirstCondition')}
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium text-foreground">
              {t('business_rules.components.conditionBuilder.matchWhen')}
            </span>
            <GroupJoinToggle value={root.operator} onChange={(operator) => emitChange({ ...root, operator })} />
            <span className="text-muted-foreground">
              {t('business_rules.components.conditionBuilder.ofTheseAreTrue')}
            </span>
          </div>
          {summary && (
            <div
              className="flex items-start gap-2 rounded-lg border border-status-info-border bg-status-info-bg px-3 py-2 text-sm text-status-info-text"
              data-testid="business-rules-condition-summary"
            >
              <Sparkles className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{summary}</span>
            </div>
          )}
          <ConditionGroup
            group={root}
            onChange={emitChange}
            depth={0}
            maxDepth={maxDepth}
            entityType={entityType}
          />
        </div>
      )}

      {!validation.valid && (
        <div className="rounded border border-status-error-border bg-status-error-bg p-3">
          <p className="mb-1 text-sm font-medium text-status-error-text">
            {t('business_rules.components.conditionBuilder.validationErrors')}
          </p>
          <ul className="list-inside list-disc space-y-0.5">
            {validation.errors.map((validationError, index) => (
              <li key={index} className="text-xs text-status-error-text">
                {validationError}
              </li>
            ))}
          </ul>
        </div>
      )}

      {error && (
        <div className="rounded border border-status-error-border bg-status-error-bg p-3">
          <p className="text-sm text-status-error-text">{error}</p>
        </div>
      )}

      <div className="space-y-1 text-xs text-muted-foreground">
        <p>
          <strong>{t('business_rules.components.conditionBuilder.help.fieldPaths')}</strong>{' '}
          {t('business_rules.components.conditionBuilder.help.fieldPathsDescription')}
        </p>
        <p>
          <strong>{t('business_rules.components.conditionBuilder.help.values')}</strong>{' '}
          {t('business_rules.components.conditionBuilder.help.valuesDescription')}
        </p>
        <p>
          <strong>{t('business_rules.components.conditionBuilder.help.fieldComparison')}</strong>{' '}
          {t('business_rules.components.conditionBuilder.help.fieldComparisonDescription')}
        </p>
      </div>
      {ConfirmDialogElement}
    </div>
  )
}
