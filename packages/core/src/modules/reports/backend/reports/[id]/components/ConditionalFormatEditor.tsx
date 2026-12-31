"use client"

import * as React from 'react'
import { Paintbrush, Plus, X } from 'lucide-react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { ConditionalFormat, ConditionalFormatRule } from '@open-mercato/shared/modules/reports/dsl'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { cn } from '@open-mercato/shared/lib/utils'
import { CONDITIONAL_FORMAT_MAX_RULES, TONE_CELL_CLASSES } from '../../../../lib/conditional-format'
import {
  CONDITIONAL_FORMAT_TONES,
  CONDITIONAL_OPS,
  ruleToDraft,
  rulesFromDrafts,
  type ConditionalRuleDraft,
} from './authoring-helpers'

type ConditionalFormatEditorProps = {
  label: string
  format: ConditionalFormat | undefined
  onChange: (rules: ConditionalFormatRule[]) => void
  t: TranslateFn
}

const EMPTY_RULE: ConditionalRuleDraft = { op: 'gt', value: '', to: '', tone: 'success' }

/**
 * Column menu: up to three "value <op> X → tone" rules. The first matching
 * rule colours the cell with the DS status tokens of its tone.
 */
export function ConditionalFormatEditor({ label, format, onChange, t }: ConditionalFormatEditorProps) {
  const [open, setOpen] = React.useState(false)
  const [drafts, setDrafts] = React.useState<ConditionalRuleDraft[]>([])
  const formatRef = React.useRef(format)
  formatRef.current = format
  React.useEffect(() => {
    if (!open) return
    const current = formatRef.current
    setDrafts(current?.rules.length ? current.rules.map(ruleToDraft) : [{ ...EMPTY_RULE }])
  }, [open])

  const commit = (next: ConditionalRuleDraft[]) => {
    setDrafts(next)
    onChange(rulesFromDrafts(next))
  }
  const patchAt = (index: number, patch: Partial<ConditionalRuleDraft>) => commit(drafts.map((draft, i) => (i === index ? { ...draft, ...patch } : draft)))
  const isCustomized = !!format && format.rules.length > 0

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn('rounded-sm p-0.5 hover:bg-muted', isCustomized ? 'text-primary' : 'text-muted-foreground')}
          aria-label={t('reports.authoring.conditional.edit', 'Conditional formatting for {column}', { column: label })}
          data-testid="reports-conditional-format-trigger"
        >
          <Paintbrush className="size-3.5" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="w-96 space-y-3 p-3"
        align="start"
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            setOpen(false)
          }
        }}
        data-testid="reports-conditional-format"
      >
        <p className="text-sm font-medium text-foreground">
          {t('reports.authoring.conditional.title', 'Conditional formatting: {column}', { column: label })}
        </p>
        <p className="text-xs text-muted-foreground">
          {t('reports.authoring.conditional.hint', 'Up to three rules; the first matching rule colours the cell.')}
        </p>
        <div className="space-y-2">
          {drafts.map((draft, index) => {
            const needsValue = draft.op !== 'is_null' && draft.op !== 'is_not_null'
            return (
              <div key={index} className="flex flex-wrap items-center gap-1" data-testid="reports-conditional-rule">
                <select
                  value={draft.op}
                  onChange={(event) => patchAt(index, { op: event.target.value as ConditionalRuleDraft['op'] })}
                  className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                  aria-label={t('reports.authoring.relativeDate.opLabel', 'Condition')}
                >
                  {CONDITIONAL_OPS.map((op) => (
                    <option key={op} value={op}>{t(`reports.detail.filters.op.${op}`, op)}</option>
                  ))}
                </select>
                {needsValue ? (
                  <Input
                    value={draft.value}
                    onChange={(event) => patchAt(index, { value: event.target.value })}
                    className="h-8 w-20 text-xs"
                    placeholder={draft.op === 'between' ? t('reports.detail.filters.from', 'from') : t('reports.authoring.conditional.value', 'value')}
                    aria-label={t('reports.authoring.conditional.value', 'value')}
                  />
                ) : null}
                {draft.op === 'between' ? (
                  <Input
                    value={draft.to}
                    onChange={(event) => patchAt(index, { to: event.target.value })}
                    className="h-8 w-20 text-xs"
                    placeholder={t('reports.detail.filters.to', 'to')}
                    aria-label={t('reports.detail.filters.to', 'to')}
                  />
                ) : null}
                <select
                  value={draft.tone}
                  onChange={(event) => patchAt(index, { tone: event.target.value as ConditionalRuleDraft['tone'] })}
                  className={cn('h-8 rounded-md border border-input px-2 text-xs', TONE_CELL_CLASSES[draft.tone])}
                  aria-label={t('reports.authoring.conditional.tone', 'Colour')}
                >
                  {CONDITIONAL_FORMAT_TONES.map((tone) => (
                    <option key={tone} value={tone}>{t(`reports.authoring.conditional.tones.${tone}`, tone)}</option>
                  ))}
                </select>
                <button
                  type="button"
                  className="rounded-sm p-1 hover:bg-muted"
                  onClick={() => commit(drafts.filter((_, i) => i !== index))}
                  aria-label={t('reports.authoring.conditional.removeRule', 'Remove rule')}
                >
                  <X className="size-3.5" aria-hidden />
                </button>
              </div>
            )
          })}
        </div>
        <div className="flex justify-between gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setDrafts([...drafts, { ...EMPTY_RULE }])}
            disabled={drafts.length >= CONDITIONAL_FORMAT_MAX_RULES}
            data-testid="reports-conditional-add-rule"
          >
            <Plus className="size-3.5" aria-hidden />
            <span>{t('reports.authoring.conditional.addRule', 'Add rule')}</span>
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={!isCustomized} onClick={() => commit([])}>
            {t('reports.detail.format.reset', 'Reset')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
