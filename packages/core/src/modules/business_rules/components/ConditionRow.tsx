"use client"

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { TagInput } from '@open-mercato/ui/primitives/tag-input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Braces, Trash2 } from 'lucide-react'
import type { ComparisonOperator } from '../data/validators'
import type { SimpleCondition } from './utils/conditionValidation'
import { getComparisonOperators, isValidFieldPath } from './utils/conditionValidation'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export type ConditionRowProps = {
  condition: SimpleCondition
  onChange: (condition: SimpleCondition) => void
  onDelete: () => void
  entityType?: string
  error?: string
}

const LIST_OPERATORS = new Set<string>(['IN', 'NOT_IN'])
const VALUELESS_OPERATORS = new Set<string>(['IS_EMPTY', 'IS_NOT_EMPTY'])

function parseValueInput(rawValue: string): unknown {
  const trimmed = rawValue.trim()
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      return JSON.parse(rawValue)
    } catch {
      return rawValue
    }
  }
  return rawValue
}

function formatValueInput(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

export function ConditionRow({ condition, onChange, onDelete, error }: ConditionRowProps) {
  const t = useT()
  const operators = getComparisonOperators(t)
  const useFieldComparison = condition.valueField !== undefined && condition.valueField !== null

  const operatorNeedsValue = !VALUELESS_OPERATORS.has(condition.operator)
  const listValue = LIST_OPERATORS.has(condition.operator)
    && !useFieldComparison
    && (condition.value === null || condition.value === undefined || condition.value === '' || isStringList(condition.value))
  const fieldError = condition.field && !isValidFieldPath(condition.field)

  const handleOperatorChange = (operator: string) => {
    const next: SimpleCondition = { ...condition, operator: operator as ComparisonOperator }
    if (VALUELESS_OPERATORS.has(operator)) {
      next.value = null
      next.valueField = undefined
    }
    onChange(next)
  }

  const toggleFieldComparison = () => {
    if (useFieldComparison) {
      onChange({ ...condition, valueField: undefined, value: null })
    } else {
      onChange({ ...condition, value: null, valueField: '' })
    }
  }

  return (
    <div className="group/rule flex items-start gap-3 rounded-lg border border-border bg-card p-3 shadow-xs transition-shadow hover:shadow-sm">
      <span className="mt-6 inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <Braces className="size-4" aria-hidden="true" />
      </span>
      <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 md:grid-cols-3">
        <div>
          <label className="mb-1 block text-xs font-medium text-foreground">
            {t('business_rules.components.conditionRow.field')}
          </label>
          <Input
            type="text"
            value={condition.field || ''}
            onChange={(event) => onChange({ ...condition, field: event.target.value })}
            placeholder={t('business_rules.components.conditionRow.field.placeholder')}
            aria-label={t('business_rules.components.conditionRow.field')}
            aria-invalid={fieldError ? true : undefined}
          />
          {fieldError && (
            <p className="mt-0.5 text-xs text-status-error-text">
              {t('business_rules.components.conditionRow.field.invalidPath')}
            </p>
          )}
        </div>

        <div>
          <label className="mb-1 block text-xs font-medium text-foreground">
            {t('business_rules.components.conditionRow.operator')}
          </label>
          <Select value={condition.operator || '='} onValueChange={handleOperatorChange}>
            <SelectTrigger size="sm" aria-label={t('business_rules.components.conditionRow.operator')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {operators.map((op) => (
                <SelectItem key={op.value} value={op.value}>
                  {op.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {operatorNeedsValue && (
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <label className="block text-xs font-medium text-foreground">
                {useFieldComparison
                  ? t('business_rules.components.conditionRow.compareToField')
                  : t('business_rules.components.conditionRow.value')}
              </label>
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 text-xs"
                onClick={toggleFieldComparison}
                title={t('business_rules.components.conditionRow.toggleFieldComparison')}
              >
                {useFieldComparison
                  ? t('business_rules.components.conditionRow.useValue')
                  : t('business_rules.components.conditionRow.useField')}
              </Button>
            </div>
            {useFieldComparison ? (
              <Input
                type="text"
                value={condition.valueField || ''}
                onChange={(event) => onChange({ ...condition, valueField: event.target.value, value: null })}
                placeholder={t('business_rules.components.conditionRow.field.comparisonPlaceholder')}
                aria-label={t('business_rules.components.conditionRow.compareToField')}
              />
            ) : listValue ? (
              <TagInput
                value={isStringList(condition.value) ? condition.value : []}
                onChange={(values) => onChange({ ...condition, value: values, valueField: undefined })}
                placeholder={t('business_rules.components.conditionRow.value.listPlaceholder')}
                aria-label={t('business_rules.components.conditionRow.value')}
              />
            ) : (
              <Input
                type="text"
                value={formatValueInput(condition.value)}
                onChange={(event) => onChange({ ...condition, value: parseValueInput(event.target.value), valueField: undefined })}
                placeholder={t('business_rules.components.conditionRow.value.placeholder')}
                aria-label={t('business_rules.components.conditionRow.value')}
              />
            )}
            <p className="mt-0.5 text-xs text-muted-foreground">
              {useFieldComparison
                ? t('business_rules.components.conditionRow.field.comparisonHelp')
                : listValue
                  ? t('business_rules.components.conditionRow.value.listHelp')
                  : t('business_rules.components.conditionRow.value.help')}
            </p>
          </div>
        )}
        {error && <p className="col-span-full text-xs text-status-error-text">{error}</p>}
      </div>

      <IconButton
        type="button"
        onClick={onDelete}
        variant="ghost"
        size="sm"
        className="mt-6 opacity-60 group-hover/rule:opacity-100"
        title={t('business_rules.components.conditionRow.deleteCondition')}
        aria-label={t('business_rules.components.conditionRow.deleteCondition')}
      >
        <Trash2 className="size-4" aria-hidden="true" />
      </IconButton>
    </div>
  )
}
