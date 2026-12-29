"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@open-mercato/ui/primitives/segmented-control'
import { EUDR_RISK_CRITERIA_GROUPS, EUDR_RISK_CRITERIA_KEYS } from '../lib/reference-data'
import {
  EUDR_CRITERIA_ANSWERS,
  type EudrCriteriaAnswer,
} from '../data/validators'

export type RiskCriteriaEntry = {
  answer: EudrCriteriaAnswer
  note?: string | null
}

export type RiskCriteriaValue = Record<string, RiskCriteriaEntry>

export type RiskCriteriaFieldProps = {
  id: string
  value: unknown
  onChange: (value: RiskCriteriaValue) => void
  disabled?: boolean
}

const criteriaKeys = new Set(EUDR_RISK_CRITERIA_KEYS)

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isCriteriaAnswer(value: unknown): value is EudrCriteriaAnswer {
  return typeof value === 'string' && EUDR_CRITERIA_ANSWERS.some((answer) => answer === value)
}

function normalizeCriteriaValue(value: unknown): RiskCriteriaValue {
  if (!isRecord(value)) return {}
  const normalized: RiskCriteriaValue = {}
  for (const [key, rawEntry] of Object.entries(value)) {
    if (!criteriaKeys.has(key) || !isRecord(rawEntry) || !isCriteriaAnswer(rawEntry.answer)) continue
    const note = typeof rawEntry.note === 'string' && rawEntry.note.trim().length > 0
      ? rawEntry.note
      : null
    normalized[key] = note ? { answer: rawEntry.answer, note } : { answer: rawEntry.answer }
  }
  return normalized
}

export function countAnsweredCriteria(value: unknown): { answered: number; total: number } {
  const criteria = normalizeCriteriaValue(value)
  return { answered: Object.keys(criteria).length, total: criteriaKeys.size }
}

export function RiskConclusionCriteriaWarning({
  conclusion,
  criteria,
}: {
  conclusion: unknown
  criteria: unknown
}) {
  const translate = useT()
  if (conclusion !== 'negligible') return null
  const { answered, total } = countAnsweredCriteria(criteria)
  if (answered >= total) return null
  return (
    <Alert status="warning" style="lighter">
      <div className="text-sm leading-5">
        {translate('eudr.riskAssessments.form.negligibleCriteriaWarning', { answered, total })}
      </div>
    </Alert>
  )
}

export function RiskCriteriaField({
  id,
  value,
  onChange,
  disabled,
}: RiskCriteriaFieldProps) {
  const translate = useT()
  const criteria = React.useMemo(() => normalizeCriteriaValue(value), [value])
  const total = criteriaKeys.size
  const answered = Object.keys(criteria).length
  const firstUnanswered = EUDR_RISK_CRITERIA_KEYS.find((key) => !criteria[key])

  function focusUnanswered() {
    const group = document.getElementById(`${id}-${firstUnanswered}`)
    group?.querySelector<HTMLElement>('[role="radio"]')?.focus()
  }

  const updateAnswer = React.useCallback((criterionKey: string, answer: EudrCriteriaAnswer) => {
    const current = criteria[criterionKey]
    const next: RiskCriteriaValue = { ...criteria }
    const note = answer === 'concern' && current?.note ? current.note : null
    next[criterionKey] = note ? { answer, note } : { answer }
    onChange(next)
  }, [criteria, onChange])

  const updateNote = React.useCallback((criterionKey: string, note: string) => {
    const current = criteria[criterionKey]
    if (!current || current.answer !== 'concern') return
    const trimmed = note.trim()
    onChange({
      ...criteria,
      [criterionKey]: trimmed
        ? { answer: current.answer, note }
        : { answer: current.answer },
    })
  }, [criteria, onChange])

  return (
    <div id={id} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-muted-foreground tabular-nums" aria-live="polite">
          {translate('eudr.risk.criteria.answeredCount', { answered, total })}
        </span>
        {firstUnanswered && !disabled ? (
          <Button type="button" variant="outline" size="sm" onClick={focusUnanswered}>
            {translate('eudr.risk.criteria.firstUnanswered')}
          </Button>
        ) : null}
      </div>
      {EUDR_RISK_CRITERIA_GROUPS.map((group) => (
        <section key={group.key}>
          <h3 className="flex items-center justify-between gap-2 border-b border-border pb-2 text-sm font-semibold">
            {translate(`eudr.risk.criteriaGroup.${group.key}`)}
            <span className="text-xs font-normal text-muted-foreground tabular-nums">
              {translate('eudr.risk.criteria.answeredCount', {
                answered: group.criteria.filter((key) => criteria[key]).length,
                total: group.criteria.length,
              })}
            </span>
          </h3>
          <div className="divide-y divide-border">
            {group.criteria.map((criterionKey) => {
              const entry = criteria[criterionKey]
              const criterionId = `${id}-${criterionKey}`
              const criterion = translate(`eudr.risk.criteria.${criterionKey}`)
              return (
                <div key={criterionKey} className="space-y-2 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span id={`${criterionId}-label`} className="text-sm">{criterion}</span>
                    <SegmentedControl
                      id={criterionId}
                      size="sm"
                      className="h-auto max-w-full"
                      value={entry?.answer ?? ''}
                      onValueChange={(nextValue) => {
                        if (isCriteriaAnswer(nextValue)) updateAnswer(criterionKey, nextValue)
                      }}
                      disabled={disabled}
                      aria-labelledby={`${criterionId}-label`}
                    >
                      {EUDR_CRITERIA_ANSWERS.map((answer) => (
                        <SegmentedControlItem
                          key={answer}
                          value={answer}
                          className={answer === 'concern'
                            ? 'h-auto min-h-6 data-[state=checked]:bg-status-warning-bg data-[state=checked]:text-status-warning-text'
                            : 'h-auto min-h-6'}
                        >
                          {translate(`eudr.risk.criteriaAnswer.${answer}`)}
                        </SegmentedControlItem>
                      ))}
                    </SegmentedControl>
                  </div>
                  {entry?.answer === 'concern' ? (
                    <div className="space-y-1">
                      <Label htmlFor={`${criterionId}-note`}>
                        {translate('eudr.risk.criteria.noteLabel', { criterion })}
                      </Label>
                      <Input
                        id={`${criterionId}-note`}
                        value={entry.note ?? ''}
                        disabled={disabled}
                        maxLength={2000}
                        onChange={(event) => updateNote(criterionKey, event.target.value)}
                      />
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}

export default RiskCriteriaField
