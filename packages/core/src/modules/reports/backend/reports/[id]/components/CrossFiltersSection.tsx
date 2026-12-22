"use client"

import * as React from 'react'
import { Plus, X } from 'lucide-react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { CrossFilter, FilterExpr, FilterOp } from '@open-mercato/shared/modules/reports/dsl'
import { Button } from '@open-mercato/ui/primitives/button'
import { AUTHORING_LIMITS } from '../../../../data/validators'
import { crossFilterConditions, defaultRelativeDateFilter, emptyCrossFilter } from './authoring-helpers'
import { RelativeDateEditor } from './FilterAuthoring'
import { convertValueForOp } from './builder-helpers'

export type RelationField = {
  key: string
  labelKey: string
  kind: string
  encrypted?: boolean
  options?: Array<string | number | { value: string | number; labelKey?: string }>
}

export type DatasetRelationOption = {
  id: string
  dataset: string
  labelKey?: string | null
  fields: RelationField[]
}

type LiteralCondition = Extract<FilterExpr, { kind: 'literal' }>

export type CrossFilterValueInputArgs = {
  field: RelationField | undefined
  op: FilterOp
  value: unknown
  onChange: (next: unknown) => void
  /** Dataset of the related records: enum conditions list its values. */
  datasetId?: string
}

type CrossFiltersSectionProps = {
  crossFilters: readonly CrossFilter[]
  relations: readonly DatasetRelationOption[]
  /** Translated plural label of the report's records (the dataset label). */
  recordsLabel: string
  canEdit: boolean
  onChange: (next: CrossFilter[]) => void
  opsForField: (field: RelationField) => FilterOp[]
  defaultValueForField: (field: RelationField) => unknown
  renderValueInput: (args: CrossFilterValueInputArgs) => React.ReactNode
  t: TranslateFn
}

const DATE_KINDS = new Set(['date', 'datetime'])
const ENCRYPTED_OPS: FilterOp[] = ['eq', 'ne', 'in', 'nin', 'is_null', 'is_not_null']

function relationLabel(relation: DatasetRelationOption | undefined, fallback: string, t: TranslateFn): string {
  if (!relation) return fallback
  return relation.labelKey ? t(relation.labelKey, relation.id) : relation.id
}

/**
 * Cross filters: "Show <records> with / without <relation>", each with
 * optional AND conditions on the related records' fields.
 */
export function CrossFiltersSection({
  crossFilters,
  relations,
  recordsLabel,
  canEdit,
  onChange,
  opsForField,
  defaultValueForField,
  renderValueInput,
  t,
}: CrossFiltersSectionProps) {
  if (relations.length === 0 && crossFilters.length === 0) return null
  const relationById = new Map(relations.map((relation) => [relation.id, relation]))

  const updateAt = (index: number, next: CrossFilter) => onChange(crossFilters.map((entry, i) => (i === index ? next : entry)))
  const removeAt = (index: number) => onChange(crossFilters.filter((_, i) => i !== index))
  const setConditions = (index: number, conditions: FilterExpr[]) => {
    const entry = crossFilters[index]
    const { filters: _drop, ...rest } = entry
    updateAt(index, conditions.length ? { ...rest, filters: conditions } : rest)
  }

  return (
    <section className="space-y-3 rounded-md border border-border bg-card p-4" data-testid="reports-cross-filters">
      <div>
        <h2 className="text-overline text-muted-foreground">{t('reports.authoring.crossFilters.title', 'Cross filters')}</h2>
        <p className="text-xs text-muted-foreground">
          {t('reports.authoring.crossFilters.hint', 'Keep only records that have (or do not have) related records, optionally matching conditions.')}
        </p>
      </div>
      {crossFilters.map((crossFilter, index) => {
        const relation = relationById.get(crossFilter.relation)
        const conditions = crossFilterConditions(crossFilter)
        const fieldByKey = new Map((relation?.fields ?? []).map((field) => [field.key, field]))
        return (
          <div key={`${crossFilter.relation}-${index}`} className="space-y-2 rounded-md border border-border bg-background p-2" data-testid="reports-cross-filter">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span>{t('reports.authoring.crossFilters.show', 'Show {records}', { records: recordsLabel })}</span>
              <select
                value={crossFilter.with ? 'with' : 'without'}
                onChange={(event) => updateAt(index, { ...crossFilter, with: event.target.value === 'with' })}
                disabled={!canEdit}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                aria-label={t('reports.authoring.crossFilters.modeLabel', 'With or without')}
                data-testid="reports-cross-filter-mode"
              >
                <option value="with">{t('reports.authoring.crossFilters.with', 'with')}</option>
                <option value="without">{t('reports.authoring.crossFilters.without', 'without')}</option>
              </select>
              <select
                value={crossFilter.relation}
                onChange={(event) => updateAt(index, emptyCrossFilter(event.target.value))}
                disabled={!canEdit}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                aria-label={t('reports.authoring.crossFilters.relationLabel', 'Related records')}
                data-testid="reports-cross-filter-relation"
              >
                {relation ? null : <option value={crossFilter.relation}>{crossFilter.relation}</option>}
                {relations.map((option) => (
                  <option key={option.id} value={option.id}>{relationLabel(option, option.id, t)}</option>
                ))}
              </select>
              <button
                type="button"
                className="ml-auto rounded-sm p-1 hover:bg-muted disabled:opacity-50"
                onClick={() => removeAt(index)}
                disabled={!canEdit}
                aria-label={t('reports.authoring.crossFilters.remove', 'Remove cross filter')}
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </div>
            {conditions.map((condition, conditionIndex) => {
              const field = fieldByKey.get(condition.field)
              const fieldLabel = field ? t(field.labelKey, field.key) : condition.field
              const replace = (next: FilterExpr) => setConditions(index, conditions.map((entry, i) => (i === conditionIndex ? next : entry)))
              const removeCondition = () => setConditions(index, conditions.filter((_, i) => i !== conditionIndex))
              return (
                <div key={`${condition.field}-${conditionIndex}`} className="ml-4 flex flex-wrap items-center gap-2 text-sm" data-testid="reports-cross-filter-condition">
                  <span className="font-medium">{fieldLabel}</span>
                  {condition.kind === 'relative_date' ? (
                    <RelativeDateEditor filter={condition} canEdit={canEdit} onChange={replace} t={t} />
                  ) : condition.kind === 'literal' ? (
                    <LiteralConditionEditor
                      condition={condition}
                      field={field}
                      canEdit={canEdit}
                      ops={field ? (field.encrypted ? ENCRYPTED_OPS : opsForField(field)) : ['eq']}
                      relationDataset={relation?.dataset}
                      onChange={replace}
                      renderValueInput={renderValueInput}
                      t={t}
                    />
                  ) : null}
                  <button
                    type="button"
                    className="rounded-sm p-1 hover:bg-muted disabled:opacity-50"
                    onClick={removeCondition}
                    disabled={!canEdit}
                    aria-label={t('reports.detail.filters.remove', 'Remove filter')}
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                </div>
              )
            })}
            {relation ? (
              <ConditionAdder
                fields={relation.fields}
                disabled={!canEdit || conditions.length >= AUTHORING_LIMITS.crossFilterConditions}
                onAdd={(field, relative) => {
                  const next: FilterExpr = relative
                    ? defaultRelativeDateFilter(field.key)
                    : { kind: 'literal', field: field.key, op: (field.encrypted ? ENCRYPTED_OPS : opsForField(field))[0], value: defaultValueForField(field) }
                  setConditions(index, [...conditions, next])
                }}
                t={t}
              />
            ) : null}
          </div>
        )
      })}
      {relations.length > 0 ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => onChange([...crossFilters, emptyCrossFilter(relations[0].id)])}
          disabled={!canEdit || crossFilters.length >= AUTHORING_LIMITS.crossFilters}
          data-testid="reports-add-cross-filter"
        >
          <Plus className="size-3.5" aria-hidden />
          <span>{t('reports.authoring.crossFilters.add', 'Add cross filter')}</span>
        </Button>
      ) : null}
    </section>
  )
}

function LiteralConditionEditor({
  condition,
  field,
  canEdit,
  ops,
  relationDataset,
  onChange,
  renderValueInput,
  t,
}: {
  condition: LiteralCondition
  field: RelationField | undefined
  canEdit: boolean
  ops: FilterOp[]
  relationDataset?: string
  onChange: (next: FilterExpr) => void
  renderValueInput: (args: CrossFilterValueInputArgs) => React.ReactNode
  t: TranslateFn
}) {
  const needsValue = condition.op !== 'is_null' && condition.op !== 'is_not_null'
  return (
    <>
      <select
        value={condition.op}
        onChange={(event) => {
          const op = event.target.value as FilterOp
          onChange({ ...condition, op, value: convertValueForOp(condition.value, condition.op, op) })
        }}
        disabled={!canEdit}
        className="h-8 rounded-md border border-input bg-background px-2 text-xs"
        aria-label={t('reports.authoring.relativeDate.opLabel', 'Condition')}
      >
        {ops.map((op) => (
          <option key={op} value={op}>{t(`reports.detail.filters.op.${op}`, op)}</option>
        ))}
      </select>
      {needsValue
        ? renderValueInput({ field, op: condition.op, value: condition.value, datasetId: relationDataset, onChange: (value) => onChange({ ...condition, value }) })
        : null}
    </>
  )
}

function ConditionAdder({
  fields,
  disabled,
  onAdd,
  t,
}: {
  fields: RelationField[]
  disabled: boolean
  onAdd: (field: RelationField, relative: boolean) => void
  t: TranslateFn
}) {
  const [value, setValue] = React.useState('')
  const options = fields.flatMap((field) => {
    const label = t(field.labelKey, field.key)
    const literal = { id: `literal:${field.key}`, label, field, relative: false }
    if (!DATE_KINDS.has(field.kind) || field.encrypted) return [literal]
    return [literal, { id: `relative:${field.key}`, label: t('reports.authoring.relativeDate.option', '{field} (relative date)', { field: label }), field, relative: true }]
  })
  return (
    <div className="ml-4">
      <select
        value={value}
        onChange={(event) => {
          const picked = options.find((option) => option.id === event.target.value)
          setValue('')
          if (picked) onAdd(picked.field, picked.relative)
        }}
        disabled={disabled || options.length === 0}
        className="h-8 rounded-md border border-input bg-background px-2 text-xs"
        aria-label={t('reports.authoring.crossFilters.addCondition', 'Add condition')}
        data-testid="reports-cross-filter-add-condition"
      >
        <option value="">{t('reports.authoring.crossFilters.addCondition', 'Add condition')}</option>
        {options.map((option) => (
          <option key={option.id} value={option.id}>{option.label}</option>
        ))}
      </select>
    </div>
  )
}
