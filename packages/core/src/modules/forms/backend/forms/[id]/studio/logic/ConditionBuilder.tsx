'use client'

import * as React from 'react'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { RadioGroup } from '@open-mercato/ui/primitives/radio'
import { RadioField } from '@open-mercato/ui/primitives/radio-field'
import { Trash2 } from '../lucide-icons'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  type ConditionBuilderModel,
  type ConditionOperator,
  type ConditionRow,
  compilePredicate,
  emptyModel,
  isNumericComparison,
  newRow,
  parseComparisonNumber,
  parsePredicate,
} from './condition-model'
import { resolveTypeLabel } from '../type-label'
import type { FormSchema } from '../schema-helpers'

export type ConditionSourceOption = {
  value: string
  label: string
  fieldType?: string | null
  namespace: 'field' | 'hidden' | 'variable'
}

export type ConditionBuilderProps = {
  predicate: unknown | null
  sources: ConditionSourceOption[]
  onChange: (next: unknown | null) => void
}

const OPERATORS_BY_TYPE: Record<string, ConditionOperator[]> = {
  text: ['eq', 'neq', 'contains', 'is_empty', 'is_not_empty'],
  textarea: ['eq', 'neq', 'contains', 'is_empty', 'is_not_empty'],
  date: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'],
  datetime: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'],
  number: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'],
  integer: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'],
  scale: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'],
  boolean: ['is_true', 'is_false'],
  yes_no: ['is_true', 'is_false'],
  yes_no_buttons: ['is_true', 'is_false'],
  select_one: ['eq', 'neq'],
  select_many: ['contains'],
}

const FALLBACK_OPERATORS: ConditionOperator[] = ['eq', 'neq']

function operatorOptions(source: ConditionSourceOption | undefined): ConditionOperator[] {
  if (!source) return FALLBACK_OPERATORS
  const fieldType = source.fieldType ?? undefined
  if (fieldType && OPERATORS_BY_TYPE[fieldType]) return OPERATORS_BY_TYPE[fieldType]
  if (source.namespace === 'variable') return ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_true', 'is_false']
  if (source.namespace === 'hidden') return ['eq', 'neq', 'contains', 'is_empty', 'is_not_empty']
  return FALLBACK_OPERATORS
}

export function ConditionBuilder({ predicate, sources, onChange }: ConditionBuilderProps) {
  const t = useT()
  const errorIdPrefix = React.useId()
  const [model, setModel] = React.useState<ConditionBuilderModel>(() => parsePredicate(predicate))
  const publishedPredicate = React.useRef<unknown>(undefined)

  React.useEffect(() => {
    if (Object.is(predicate, publishedPredicate.current)) return
    setModel(parsePredicate(predicate))
  }, [predicate])

  const commit = React.useCallback(
    (nextModel: ConditionBuilderModel) => {
      setModel(nextModel)
      const compiled = compilePredicate(nextModel)
      if (compiled === undefined) return
      publishedPredicate.current = compiled
      onChange(compiled)
    },
    [onChange],
  )

  const sourceByValue = React.useMemo(() => {
    const map = new Map<string, ConditionSourceOption>()
    for (const entry of sources) map.set(entry.value, entry)
    return map
  }, [sources])

  if (model.raw !== null && model.rows.length === 0) {
    return (
      <div className="space-y-2">
        <Tag variant="warning">{t('forms.studio.logic.visibility.rawShape')}</Tag>
        <pre className="max-h-40 overflow-auto rounded-md border border-border bg-muted/30 p-2 text-xs">
          {JSON.stringify(model.raw, null, 2)}
        </pre>
        <Button
          variant="outline"
          size="sm"
          type="button"
          onClick={() => commit(emptyModel())}
        >
          {t('forms.studio.logic.visibility.clear')}
        </Button>
      </div>
    )
  }

  const compiled = compilePredicate(model)

  return (
    <div className="min-w-0 space-y-3" data-testid="condition-builder">
      <div className="flex items-center justify-between">
        <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t('forms.studio.logic.visibility.heading')}
        </h4>
        <Button
          variant="outline"
          size="sm"
          type="button"
          onClick={() => {
            const source = sources[0]
            const row = { ...newRow(source?.value ?? ''), operator: operatorOptions(source)[0] ?? 'eq' }
            commit({ ...model, rows: [...model.rows, row] })
          }}
        >
          {t('forms.studio.logic.visibility.addRule')}
        </Button>
      </div>
      {model.rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('forms.studio.logic.visibility.always')}</p>
      ) : null}
      <div className="space-y-2">
        {model.rows.map((row, index) => {
          const sourceOption = sourceByValue.get(row.source)
          const supportedOperators = operatorOptions(sourceOption)
          const operators = supportedOperators.includes(row.operator)
            ? supportedOperators
            : [row.operator, ...supportedOperators]
          const operator = row.operator
          const numericComparison = isNumericComparison(operator)
          const invalidNumber = numericComparison && parseComparisonNumber(row.value) === undefined
          const errorId = `${errorIdPrefix}-${row.id}`
          const valueDisabled =
            operator === 'is_empty' || operator === 'is_not_empty' || operator === 'is_true' || operator === 'is_false'
          const updateRow = (partial: Partial<ConditionRow>) => {
            const nextRows = model.rows.map((entry) => (entry.id === row.id ? { ...entry, ...partial } : entry))
            commit({ ...model, rows: nextRows })
          }
          const removeRow = () => {
            commit({ ...model, rows: model.rows.filter((entry) => entry.id !== row.id) })
          }
          return (
            <div key={row.id} className="flex min-w-0 flex-wrap items-center gap-2" data-testid="condition-row">
              {index > 0 ? (
                <Tag variant="neutral" className="shrink-0 uppercase">
                  {model.combine === 'and'
                    ? t('forms.studio.logic.visibility.combine.and')
                    : t('forms.studio.logic.visibility.combine.or')}
                </Tag>
              ) : null}
              <Select
                value={row.source}
                onValueChange={(value) => {
                  const nextOperators = operatorOptions(sourceByValue.get(value))
                  updateRow({
                    source: value,
                    ...(nextOperators.includes(row.operator) ? {} : { operator: nextOperators[0] ?? 'eq', value: '' }),
                  })
                }}
              >
                <SelectTrigger size="sm" className="min-w-0 max-w-full flex-1 basis-40">
                  <SelectValue placeholder={t('forms.studio.logic.visibility.sourcePlaceholder')} />
                </SelectTrigger>
                <SelectContent>
                  {sources.map((source) => (
                    <SelectItem key={source.value} value={source.value}>
                      {source.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                value={operator}
                onValueChange={(value) => updateRow({ operator: value as ConditionOperator })}
              >
                <SelectTrigger size="sm" className="min-w-0 max-w-full flex-1 basis-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {operators.map((op) => (
                    <SelectItem key={op} value={op}>
                      {t(`forms.studio.logic.visibility.op.${op}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {!valueDisabled ? (
                <Input
                  size="sm"
                  className="min-w-0 max-w-full flex-1 basis-32"
                  value={String(row.value ?? '')}
                  inputMode={numericComparison ? 'decimal' : undefined}
                  aria-invalid={invalidNumber || undefined}
                  aria-describedby={invalidNumber ? errorId : undefined}
                  onChange={(event) => updateRow({ value: event.target.value })}
                />
              ) : null}
              <IconButton
                aria-label={t('forms.studio.logic.visibility.remove')}
                variant="ghost"
                size="sm"
                className="shrink-0"
                type="button"
                onClick={removeRow}
              >
                <Trash2 className="size-4" />
              </IconButton>
              {invalidNumber ? (
                <p id={errorId} role="alert" className="basis-full text-xs text-status-error-text">
                  {t('forms.studio.logic.visibility.invalidNumber')}
                </p>
              ) : null}
            </div>
          )
        })}
      </div>
      {model.rows.length > 1 ? (
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted-foreground">{t('forms.studio.logic.visibility.combineLabel')}</span>
          <RadioGroup
            value={model.combine}
            onValueChange={(next) => commit({ ...model, combine: next as 'and' | 'or' })}
            className="flex-row gap-3"
          >
            <RadioField value="and" label={t('forms.studio.logic.visibility.combine.and')} />
            <RadioField value="or" label={t('forms.studio.logic.visibility.combine.or')} />
          </RadioGroup>
        </div>
      ) : null}
      {model.rows.length > 0 ? (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs font-medium uppercase text-muted-foreground">
            {t('forms.studio.logic.visibility.compiledJson')}
          </summary>
          <pre className="mt-1 max-h-40 overflow-auto rounded-md border border-border bg-muted/30 p-2 text-xs">
            {JSON.stringify(compiled === undefined ? predicate : compiled, null, 2)}
          </pre>
        </details>
      ) : null}
    </div>
  )
}

/** Convenience builder of source options from a `FormSchema`. */
export function buildFieldSourceOptions(schema: FormSchema, currentLocale: string, t: ReturnType<typeof useT>): ConditionSourceOption[] {
  const result: ConditionSourceOption[] = []
  for (const [key, node] of Object.entries(schema.properties)) {
    const omType = String((node as Record<string, unknown>)['x-om-type'] ?? '')
    if (omType === 'info_block') continue
    const labelMap = (node as Record<string, unknown>)['x-om-label']
    const label =
      labelMap && typeof labelMap === 'object' && !Array.isArray(labelMap)
        ? String((labelMap as Record<string, unknown>)[currentLocale] ?? (labelMap as Record<string, unknown>).en ?? key)
        : key
    const typeLabel = resolveTypeLabel(omType, t)
    result.push({ value: key, label: `${label} — ${typeLabel}`, fieldType: omType, namespace: 'field' })
  }
  const hiddenFields = (schema as Record<string, unknown>)['x-om-hidden-fields']
  if (Array.isArray(hiddenFields)) {
    for (const entry of hiddenFields) {
      if (!entry || typeof entry !== 'object') continue
      const name = (entry as Record<string, unknown>).name
      if (typeof name !== 'string') continue
      result.push({
        value: `hidden.${name}`,
        label: `${name} — ${t('forms.studio.logic.source.hidden')}`,
        fieldType: null,
        namespace: 'hidden',
      })
    }
  }
  const variables = (schema as Record<string, unknown>)['x-om-variables']
  if (Array.isArray(variables)) {
    for (const entry of variables) {
      if (!entry || typeof entry !== 'object') continue
      const name = (entry as Record<string, unknown>).name
      if (typeof name !== 'string') continue
      const variableType = String((entry as Record<string, unknown>).type ?? '')
      result.push({
        value: `var.${name}`,
        label: `${name} — ${t('forms.studio.logic.source.variable')}`,
        fieldType: variableType,
        namespace: 'variable',
      })
    }
  }
  return result
}
