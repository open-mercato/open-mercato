"use client"

import * as React from 'react'
import { Plus, X } from 'lucide-react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { BucketDef } from '@open-mercato/shared/modules/reports/dsl'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import {
  bucketFromDraft,
  bucketToDraft,
  builderFieldLabel,
  emptyBucketDraft,
  type BucketDraft,
} from './authoring-helpers'
import { submitOnModEnter } from './FormulaEditorDialog'

export const BUCKET_MAX_ENTRIES = 20

export type BucketSourceField = { key: string; labelKey: string; label?: string; kind: string; currency?: string; currencyField?: string }

const RANGE_KINDS = new Set(['integer', 'float', 'money'])

type BucketEditorDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  initial: BucketDef | null
  fields: readonly BucketSourceField[]
  takenAliases: ReadonlySet<string>
  onSubmit: (bucket: BucketDef) => void
  t: TranslateFn
}

/** "Add bucket": numeric ranges (`value ≤ upTo`, ascending) or value groups, plus a catch-all label. */
export function BucketEditorDialog({ open, onOpenChange, initial, fields, takenAliases, onSubmit, t }: BucketEditorDialogProps) {
  const [draft, setDraft] = React.useState<BucketDraft>(emptyBucketDraft())
  React.useEffect(() => {
    if (!open) return
    setDraft(initial ? bucketToDraft(initial) : emptyBucketDraft())
  }, [initial, open])

  const rangeFields = React.useMemo(() => fields.filter((field) => RANGE_KINDS.has(field.kind)), [fields])
  const sourceFields = draft.kind === 'ranges' ? rangeFields : fields
  const result = bucketFromDraft(draft, takenAliases)
  const [showIssue, setShowIssue] = React.useState(false)
  React.useEffect(() => { if (open) setShowIssue(false) }, [open])

  const submit = () => {
    if (!result.ok) {
      setShowIssue(true)
      return
    }
    onSubmit(result.bucket)
    onOpenChange(false)
  }

  const patch = (next: Partial<BucketDraft>) => setDraft((prev) => ({ ...prev, ...next }))
  const setKind = (kind: BucketDraft['kind']) => {
    const keepField = kind === 'values' || rangeFields.some((field) => field.key === draft.field)
    patch({ kind, field: keepField ? draft.field : '' })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" onKeyDown={submitOnModEnter(submit)} data-testid="reports-bucket-dialog">
        <DialogHeader>
          <DialogTitle>{t('reports.authoring.bucket.title', 'Bucket field')}</DialogTitle>
          <DialogDescription>
            {t('reports.authoring.bucket.hint', 'Sort a field\'s values into named categories. Use it as a column or a group key under its alias.')}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">{t('reports.authoring.computed.alias', 'Alias')}</span>
              <Input
                value={draft.alias}
                onChange={(event) => patch({ alias: event.target.value })}
                className="font-mono text-sm"
                data-testid="reports-bucket-alias"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">{t('reports.authoring.computed.label', 'Label')}</span>
              <Input value={draft.label} onChange={(event) => patch({ label: event.target.value })} data-testid="reports-bucket-label" />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">{t('reports.authoring.bucket.kind', 'Bucket by')}</span>
              <select
                value={draft.kind}
                onChange={(event) => setKind(event.target.value === 'values' ? 'values' : 'ranges')}
                className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                data-testid="reports-bucket-kind"
              >
                <option value="ranges">{t('reports.authoring.bucket.kinds.ranges', 'Numeric ranges')}</option>
                <option value="values">{t('reports.authoring.bucket.kinds.values', 'Value groups')}</option>
              </select>
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-muted-foreground">{t('reports.authoring.bucket.field', 'Source field')}</span>
              <select
                value={draft.field}
                onChange={(event) => patch({ field: event.target.value })}
                className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
                data-testid="reports-bucket-field"
              >
                <option value="">{t('reports.authoring.bucket.pickField', '— pick a field —')}</option>
                {sourceFields.map((field) => (
                  <option key={field.key} value={field.key}>{builderFieldLabel(field, t)}</option>
                ))}
              </select>
            </label>
          </div>

          {draft.kind === 'ranges' ? (
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">{t('reports.authoring.bucket.ranges', 'Ranges (ascending; a value falls in the first range whose upper bound it does not exceed)')}</span>
              {draft.ranges.map((range, index) => (
                <div key={index} className="flex items-center gap-2" data-testid="reports-bucket-range">
                  <span className="text-xs text-muted-foreground">≤</span>
                  <Input
                    type="number"
                    value={range.upTo}
                    onChange={(event) => patch({ ranges: draft.ranges.map((entry, i) => (i === index ? { ...entry, upTo: event.target.value } : entry)) })}
                    className="h-8 w-32 text-xs"
                    aria-label={t('reports.authoring.bucket.upTo', 'Up to')}
                  />
                  <Input
                    value={range.label}
                    onChange={(event) => patch({ ranges: draft.ranges.map((entry, i) => (i === index ? { ...entry, label: event.target.value } : entry)) })}
                    className="h-8 flex-1 text-xs"
                    placeholder={t('reports.authoring.bucket.rangeLabel', 'Category label')}
                    aria-label={t('reports.authoring.bucket.rangeLabel', 'Category label')}
                  />
                  <button
                    type="button"
                    className="rounded-sm p-1 hover:bg-muted disabled:opacity-50"
                    onClick={() => patch({ ranges: draft.ranges.filter((_, i) => i !== index) })}
                    disabled={draft.ranges.length === 1}
                    aria-label={t('reports.authoring.bucket.removeEntry', 'Remove')}
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                </div>
              ))}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => patch({ ranges: [...draft.ranges, { upTo: '', label: '' }] })}
                disabled={draft.ranges.length >= BUCKET_MAX_ENTRIES}
                data-testid="reports-bucket-add-range"
              >
                <Plus className="size-3.5" aria-hidden />
                <span>{t('reports.authoring.bucket.addRange', 'Add range')}</span>
              </Button>
            </div>
          ) : (
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">{t('reports.authoring.bucket.groups', 'Groups (comma-separated values)')}</span>
              {draft.groups.map((group, index) => (
                <div key={index} className="flex items-center gap-2" data-testid="reports-bucket-group">
                  <Input
                    value={group.label}
                    onChange={(event) => patch({ groups: draft.groups.map((entry, i) => (i === index ? { ...entry, label: event.target.value } : entry)) })}
                    className="h-8 w-40 text-xs"
                    placeholder={t('reports.authoring.bucket.rangeLabel', 'Category label')}
                    aria-label={t('reports.authoring.bucket.rangeLabel', 'Category label')}
                  />
                  <Input
                    value={group.values}
                    onChange={(event) => patch({ groups: draft.groups.map((entry, i) => (i === index ? { ...entry, values: event.target.value } : entry)) })}
                    className="h-8 flex-1 text-xs"
                    placeholder={t('reports.authoring.bucket.values', 'value1, value2, …')}
                    aria-label={t('reports.authoring.bucket.valuesLabel', 'Values')}
                  />
                  <button
                    type="button"
                    className="rounded-sm p-1 hover:bg-muted disabled:opacity-50"
                    onClick={() => patch({ groups: draft.groups.filter((_, i) => i !== index) })}
                    disabled={draft.groups.length === 1}
                    aria-label={t('reports.authoring.bucket.removeEntry', 'Remove')}
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                </div>
              ))}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => patch({ groups: [...draft.groups, { label: '', values: '' }] })}
                disabled={draft.groups.length >= BUCKET_MAX_ENTRIES}
                data-testid="reports-bucket-add-group"
              >
                <Plus className="size-3.5" aria-hidden />
                <span>{t('reports.authoring.bucket.addGroup', 'Add group')}</span>
              </Button>
            </div>
          )}

          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">{t('reports.authoring.bucket.otherLabel', 'Label for everything else')}</span>
            <Input
              value={draft.otherLabel}
              onChange={(event) => patch({ otherLabel: event.target.value })}
              placeholder={t('reports.authoring.bucket.otherPlaceholder', 'Other')}
              data-testid="reports-bucket-other"
            />
          </label>
          {showIssue && !result.ok ? (
            <p className="text-xs text-status-error-text" role="alert" data-testid="reports-bucket-issue">
              {t(`reports.authoring.bucket.issue.${result.issue}`, result.issue)}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('reports.authoring.cancel', 'Cancel')}
          </Button>
          <Button type="button" onClick={submit} data-testid="reports-bucket-submit">
            {initial ? t('reports.authoring.update', 'Update') : t('reports.authoring.add', 'Add')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
