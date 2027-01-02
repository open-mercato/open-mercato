"use client"

import * as React from 'react'
import { Plus, X } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { FormField } from '@open-mercato/ui/primitives/form-field'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import type { StudioDefinition } from './types'

type SpecificationRow = StudioDefinition['fixedSpecification'][number]

type FixedSpecificationEditorProps = {
  rows: readonly SpecificationRow[]
  disabled: boolean
  onSave: (rows: SpecificationRow[]) => void
  onDirtyChange: (dirty: boolean) => void
}

const sameRows = (left: readonly SpecificationRow[], right: readonly SpecificationRow[]) =>
  left.length === right.length && left.every((row, index) => row.label === right[index].label && row.value === right[index].value)

/** Display-only lines of the model (`fixedSpecification`), edited locally and written to the draft on Save. */
export function FixedSpecificationEditor({ rows, disabled, onSave, onDirtyChange }: FixedSpecificationEditorProps) {
  const t = useT()
  const [draft, setDraft] = React.useState<SpecificationRow[]>(() => rows.map((row) => ({ ...row })))
  const [missingLabels, setMissingLabels] = React.useState<ReadonlySet<number>>(() => new Set())
  const dirty = !sameRows(draft, rows)
  const idPrefix = React.useId()

  React.useEffect(() => {
    onDirtyChange(dirty)
  }, [dirty, onDirtyChange])

  const update = (index: number, patch: Partial<SpecificationRow>) => {
    setDraft((current) => current.map((row, position) => (position === index ? { ...row, ...patch } : row)))
    if (patch.label !== undefined && missingLabels.has(index)) {
      setMissingLabels((current) => new Set([...current].filter((position) => position !== index)))
    }
  }

  const remove = (index: number) => {
    setDraft((current) => current.filter((_, position) => position !== index))
    setMissingLabels((current) => new Set([...current].flatMap((position) => (position === index ? [] : [position > index ? position - 1 : position]))))
  }

  const save = () => {
    const trimmed = draft.map((row) => ({ label: row.label.trim(), value: row.value.trim() }))
    const missing = new Set(trimmed.flatMap((row, index) => (row.label ? [] : [index])))
    setMissingLabels(missing)
    if (missing.size > 0) return
    setDraft(trimmed)
    onSave(trimmed)
  }

  const reset = () => {
    setDraft(rows.map((row) => ({ ...row })))
    setMissingLabels(new Set())
  }

  return (
    <section className="space-y-3" aria-labelledby={`${idPrefix}-title`} data-testid="fixed-specification-editor">
      <div className="space-y-1">
        <h2 id={`${idPrefix}-title`} className="text-base font-semibold text-foreground">
          {t('product_configurator.studio.overview.specification.title', 'Fixed specification')}
        </h2>
        <p className="text-sm text-muted-foreground">
          {t('product_configurator.studio.overview.specification.hint', 'Display only: shown with every configuration of this model, never priced.')}
        </p>
      </div>
      {draft.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('product_configurator.studio.overview.specification.empty', 'No specification lines.')}</p>
      ) : null}
      {draft.map((row, index) => (
        <div
          key={index}
          role="group"
          aria-label={t('product_configurator.studio.overview.specification.row', 'Line {position}', { position: index + 1 })}
          className="flex flex-wrap items-start gap-2"
          data-testid="fixed-specification-row"
        >
          <FormField
            id={`${idPrefix}-${index}-label`}
            className="min-w-0 flex-1 basis-40"
            error={missingLabels.has(index) ? t('product_configurator.studio.overview.specification.labelRequired', 'Enter a label.') : undefined}
          >
            <Input
              size="sm"
              value={row.label}
              disabled={disabled}
              aria-label={t('product_configurator.studio.overview.specification.label', 'Label')}
              onChange={(event) => update(index, { label: event.target.value })}
            />
          </FormField>
          <FormField id={`${idPrefix}-${index}-value`} className="min-w-0 flex-1 basis-40">
            <Input
              size="sm"
              value={row.value}
              disabled={disabled}
              aria-label={t('product_configurator.studio.overview.specification.value', 'Value')}
              onChange={(event) => update(index, { value: event.target.value })}
            />
          </FormField>
          <IconButton
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={t('product_configurator.studio.overview.specification.remove', 'Remove line {position}', { position: index + 1 })}
            onClick={() => remove(index)}
          >
            <X className="size-4" aria-hidden="true" />
          </IconButton>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => setDraft((current) => [...current, { label: '', value: '' }])}>
          <Plus className="size-4" aria-hidden="true" />
          {t('product_configurator.studio.overview.specification.add', 'Add line')}
        </Button>
        <Button type="button" size="sm" disabled={disabled || !dirty} onClick={save}>
          {t('product_configurator.studio.overview.specification.save', 'Save specification')}
        </Button>
        {dirty ? (
          <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={reset}>
            {t('product_configurator.studio.overview.specification.reset', 'Reset')}
          </Button>
        ) : null}
      </div>
    </section>
  )
}
