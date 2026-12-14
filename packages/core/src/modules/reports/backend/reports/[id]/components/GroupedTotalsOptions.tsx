"use client"

import * as React from 'react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { withExtra, type AuthoringDefinition } from './authoring-helpers'

type GroupedDefinitionWithExtras = Extract<AuthoringDefinition, { type: 'grouped' }>

type GroupedTotalsOptionsProps = {
  definition: GroupedDefinitionWithExtras
  canEdit: boolean
  onChange: (next: AuthoringDefinition) => void
  t: TranslateFn
}

type ToggleKey = 'showSubtotals' | 'showGrandTotal' | 'subtotalsOnly'

/** Subtotals / Grand total / Subtotals only toggles of a grouped report. */
export function GroupedTotalsOptions({ definition, canEdit, onChange, t }: GroupedTotalsOptionsProps) {
  const multiLevel = definition.groupBy.length >= 2
  const toggles: Array<{ key: ToggleKey; label: string; hint: string; disabled?: boolean }> = [
    {
      key: 'showSubtotals',
      label: t('reports.authoring.totals.subtotals', 'Subtotals'),
      hint: t('reports.authoring.totals.subtotalsHint', 'A subtotal row per group of the outer group keys.'),
      disabled: !multiLevel,
    },
    {
      key: 'showGrandTotal',
      label: t('reports.authoring.totals.grandTotal', 'Grand total'),
      hint: t('reports.authoring.totals.grandTotalHint', 'One total row over every group.'),
    },
    {
      key: 'subtotalsOnly',
      label: t('reports.authoring.totals.subtotalsOnly', 'Subtotals only'),
      hint: t('reports.authoring.totals.subtotalsOnlyHint', 'Show only subtotal and total rows, without the innermost groups (needs 2+ group keys).'),
      disabled: !multiLevel,
    },
  ]
  const set = (key: ToggleKey, value: boolean) => onChange(withExtra(definition, key, value ? true : undefined))
  return (
    <section className="space-y-3" data-testid="reports-grouped-totals">
      <ul className="space-y-3">
        {toggles.map((toggle) => (
          <li key={toggle.key}>
            <label className="flex items-start gap-3 text-sm">
              <Switch
                checked={definition[toggle.key] === true}
                onCheckedChange={(checked) => set(toggle.key, checked)}
                disabled={!canEdit || toggle.disabled}
                aria-label={toggle.label}
                data-testid={`reports-toggle-${toggle.key}`}
              />
              <span className="flex flex-col">
                <span className="font-medium text-foreground">{toggle.label}</span>
                <span className="text-xs text-muted-foreground">{toggle.hint}</span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      {!multiLevel ? (
        <p className="text-xs text-muted-foreground">
          {t('reports.authoring.totals.multiLevelHint', 'Subtotals and Subtotals only need at least two group keys.')}
        </p>
      ) : null}
    </section>
  )
}
