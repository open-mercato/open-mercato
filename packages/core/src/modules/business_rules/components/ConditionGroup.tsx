"use client"

import * as React from 'react'
import { Layers, Plus, Trash2 } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { ConditionRow } from './ConditionRow'
import type { GroupCondition, ConditionExpression, SimpleCondition } from './utils/conditionValidation'
import type { LogicalOperator } from './../data/validators'
import { isGroupCondition } from './utils/conditionValidation'
import { useT } from '@open-mercato/shared/lib/i18n/context'

export type ConditionGroupProps = {
  group: GroupCondition
  onChange: (group: GroupCondition) => void
  onDelete?: () => void
  depth: number
  maxDepth?: number
  entityType?: string
}

const EMPTY_CONDITION: SimpleCondition = { field: '', operator: '=', value: null }

export type GroupJoinToggleProps = {
  value: LogicalOperator
  onChange: (operator: LogicalOperator) => void
}

export function GroupJoinToggle({ value, onChange }: GroupJoinToggleProps) {
  const t = useT()
  return (
    <SegmentedControl
      value={value}
      onValueChange={(next) => onChange(next as LogicalOperator)}
      size="sm"
      aria-label={t('business_rules.components.conditionGroup.join.label')}
    >
      <SegmentedControlItem value="AND">{t('business_rules.components.conditionGroup.join.all')}</SegmentedControlItem>
      <SegmentedControlItem value="OR">{t('business_rules.components.conditionGroup.join.any')}</SegmentedControlItem>
      <SegmentedControlItem value="NOT">{t('business_rules.components.conditionGroup.join.notAll')}</SegmentedControlItem>
    </SegmentedControl>
  )
}

function Connector({ operator }: { operator: LogicalOperator }) {
  const t = useT()
  return (
    <div className="flex items-center gap-2 py-0.5 pl-4" aria-hidden="true">
      <span className="h-3 w-px bg-border" />
      <span className="rounded-full bg-muted px-2 py-0.5 text-overline font-semibold uppercase tracking-wide text-muted-foreground">
        {operator === 'OR'
          ? t('business_rules.components.conditionSummary.word.or')
          : t('business_rules.components.conditionSummary.word.and')}
      </span>
    </div>
  )
}

export function ConditionGroup({ group, onChange, onDelete, depth, maxDepth = 5, entityType }: ConditionGroupProps) {
  const t = useT()
  const nested = depth > 0

  const handleRuleChange = (index: number, updatedRule: ConditionExpression) => {
    const newRules = [...group.rules]
    newRules[index] = updatedRule
    onChange({ ...group, rules: newRules })
  }

  const handleDeleteRule = (index: number) => {
    const newRules = group.rules.filter((_, ruleIndex) => ruleIndex !== index)
    if (newRules.length === 0 && onDelete) {
      onDelete()
      return
    }
    onChange({ ...group, rules: newRules })
  }

  const addSimpleCondition = () => {
    onChange({ ...group, rules: [...group.rules, { ...EMPTY_CONDITION }] })
  }

  const addConditionGroup = () => {
    if (depth + 1 >= maxDepth) return
    onChange({
      ...group,
      rules: [...group.rules, { operator: 'OR', rules: [{ ...EMPTY_CONDITION }] }],
    })
  }

  const ruleList = (
    <div>
      {group.rules.map((rule, index) => (
        <React.Fragment key={index}>
          {index > 0 ? <Connector operator={group.operator} /> : null}
          {isGroupCondition(rule) ? (
            <ConditionGroup
              group={rule}
              onChange={(updatedGroup) => handleRuleChange(index, updatedGroup)}
              onDelete={() => handleDeleteRule(index)}
              depth={depth + 1}
              maxDepth={maxDepth}
              entityType={entityType}
            />
          ) : rule && typeof rule === 'object' ? (
            <ConditionRow
              condition={rule}
              onChange={(updatedCondition) => handleRuleChange(index, updatedCondition)}
              onDelete={() => handleDeleteRule(index)}
              entityType={entityType}
            />
          ) : null}
        </React.Fragment>
      ))}
      <div className="flex flex-wrap gap-2 pt-2">
        <Button type="button" onClick={addSimpleCondition} variant="outline" size="sm">
          <Plus className="size-4" aria-hidden="true" />
          {t('business_rules.components.conditionGroup.addCondition')}
        </Button>
        {depth + 1 < maxDepth && (
          <Button type="button" onClick={addConditionGroup} variant="ghost" size="sm">
            <Layers className="size-4" aria-hidden="true" />
            {t('business_rules.components.conditionGroup.addAlternatives')}
          </Button>
        )}
      </div>
    </div>
  )

  if (!nested) return ruleList

  return (
    <div className="rounded-lg border border-dashed border-border bg-muted/30 p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
        <Layers className="size-4 text-muted-foreground" aria-hidden="true" />
        <GroupJoinToggle value={group.operator} onChange={(operator) => onChange({ ...group, operator })} />
        <span className="text-muted-foreground">{t('business_rules.components.conditionGroup.ofThese')}</span>
        {onDelete && (
          <IconButton
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto"
            onClick={onDelete}
            title={t('business_rules.components.conditionGroup.deleteGroup')}
            aria-label={t('business_rules.components.conditionGroup.deleteGroup')}
          >
            <Trash2 className="size-4" aria-hidden="true" />
          </IconButton>
        )}
      </div>
      {ruleList}
    </div>
  )
}
