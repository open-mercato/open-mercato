"use client"

import * as React from 'react'
import { useDraggable } from '@dnd-kit/core'
import { GripVertical, Pencil, Plus, Trash2 } from 'lucide-react'
import type { BucketDef, FormulaDef } from '@open-mercato/shared/modules/reports/dsl'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { cn } from '@open-mercato/shared/lib/utils'
import { useComputedFieldEditors, type ComputedKind } from './ComputedFieldEditors'
import type { AuthoringDefinition } from './authoring-helpers'

type ComputedEntry = { kind: ComputedKind; entry: BucketDef | FormulaDef; label: string; detail: string; draggable: boolean }

/** The bucket or row formula behind a field key, or null for dataset fields. */
export function computedEntryOf(definition: AuthoringDefinition, key: string): { kind: 'buckets' | 'formulas'; entry: BucketDef | FormulaDef } | null {
  const bucket = (definition.buckets ?? []).find((item) => item.alias === key)
  if (bucket) return { kind: 'buckets', entry: bucket }
  const formula = (definition.formulas ?? []).find((item) => item.alias === key)
  if (formula) return { kind: 'formulas', entry: formula }
  return null
}

function matches(entry: ComputedEntry, needle: string): boolean {
  if (!needle) return true
  return entry.entry.alias.toLowerCase().includes(needle) || entry.label.toLowerCase().includes(needle)
}

/**
 * "Computed" section at the top of the field palette: buckets and row
 * formulas (draggable into zones like dataset fields) and, for aggregated
 * types, summary formulas. Each entry has edit / delete actions; deleting a
 * field the report still uses asks first.
 */
export function ComputedPaletteSection({ query }: { query: string }) {
  const editors = useComputedFieldEditors()
  if (!editors) return null
  const { definition, fields, canEdit, supportsSummary, measures, canAdd, open, remove, t } = editors
  const needle = query.trim().toLowerCase()
  const sourceLabel = (key: string) => {
    const source = fields.find((field) => field.key === key)
    return source ? source.label ?? t(source.labelKey, source.key) : key
  }
  const entries: ComputedEntry[] = [
    ...(definition.buckets ?? []).map((bucket) => ({
      kind: 'buckets' as const,
      entry: bucket,
      label: bucket.label?.trim() || bucket.alias,
      detail: t('reports.authoring.bucket.summary', '{field} · {count} categories', {
        field: sourceLabel(bucket.field),
        count: bucket.kind === 'ranges' ? bucket.ranges?.length ?? 0 : bucket.groups?.length ?? 0,
      }),
      draggable: true,
    })),
    ...(definition.formulas ?? []).map((formula) => ({
      kind: 'formulas' as const,
      entry: formula,
      label: formula.label?.trim() || formula.alias,
      detail: formula.expr,
      draggable: true,
    })),
    ...(supportsSummary ? definition.summaryFormulas ?? [] : []).map((formula) => ({
      kind: 'summaryFormulas' as const,
      entry: formula,
      label: formula.label?.trim() || formula.alias,
      detail: formula.expr,
      draggable: false,
    })),
  ]
  const visible = entries.filter((entry) => matches(entry, needle))
  if (needle && visible.length === 0) return null

  return (
    <section className="space-y-1 border-b border-border pb-2" data-testid="reports-computed-section">
      <h3 className="px-1 text-overline text-muted-foreground">{t('reports.authoring.computed.section', 'Computed')}</h3>
      {visible.length > 0 ? (
        <ul className="space-y-0.5">
          {visible.map((item) => (
            <ComputedPaletteRow
              key={`${item.kind}:${item.entry.alias}`}
              item={item}
              canEdit={canEdit}
              onEdit={() => open(item.kind, item.entry)}
              onRemove={() => { void remove(item.kind, item.entry.alias) }}
            />
          ))}
        </ul>
      ) : null}
      {canEdit ? (
        <div className="flex flex-wrap gap-1 px-1 pt-1">
          <Button type="button" size="sm" variant="outline" onClick={() => open('buckets', null)} disabled={!canAdd('buckets')} data-testid="reports-add-bucket">
            <Plus className="size-3.5" aria-hidden />
            <span>{t('reports.authoring.computed.addBucket', 'Bucket')}</span>
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => open('formulas', null)} disabled={!canAdd('formulas')} data-testid="reports-add-formula">
            <Plus className="size-3.5" aria-hidden />
            <span>{t('reports.authoring.computed.addFormula', 'Formula')}</span>
          </Button>
          {supportsSummary ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => open('summaryFormulas', null)}
              disabled={!canAdd('summaryFormulas')}
              title={measures.length === 0 ? t('reports.authoring.summaryFormula.needsMeasures', 'Add a measure first.') : undefined}
              data-testid="reports-add-summary-formula"
            >
              <Plus className="size-3.5" aria-hidden />
              <span>{t('reports.authoring.computed.addSummaryFormula', 'Summary formula')}</span>
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}

function ComputedPaletteRow({ item, canEdit, onEdit, onRemove }: { item: ComputedEntry; canEdit: boolean; onEdit: () => void; onRemove: () => void }) {
  const editors = useComputedFieldEditors()
  const t = editors?.t
  const draggable = useDraggable({ id: `field:${item.entry.alias}`, disabled: !canEdit || !item.draggable })
  if (!t) return null
  const canDrag = canEdit && item.draggable
  return (
    <li
      ref={item.draggable ? draggable.setNodeRef : undefined}
      title={`${item.label} (${item.entry.alias})`}
      className={cn(
        'flex items-center gap-1 rounded-sm border border-transparent px-1.5 py-1 hover:border-border hover:bg-muted/50',
        draggable.isDragging ? 'opacity-50' : '',
      )}
      data-testid="reports-computed-row"
      data-computed-kind={item.kind}
    >
      <div
        className={cn('flex min-w-0 flex-1 items-center gap-1.5', canDrag ? 'cursor-grab touch-none active:cursor-grabbing' : '')}
        aria-label={canDrag ? t('reports.detail.fields.dragField', 'Drag {name} into a zone', { name: item.label }) : undefined}
        {...(canDrag ? draggable.attributes : {})}
        {...(canDrag ? draggable.listeners : {})}
      >
        {canDrag ? <GripVertical className="size-3 shrink-0 text-muted-foreground" aria-hidden /> : null}
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-foreground">{item.label}</div>
          <div className="truncate font-mono text-xs leading-tight text-muted-foreground">{item.detail}</div>
        </div>
      </div>
      {canEdit ? (
        <>
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            onClick={onEdit}
            aria-label={t('reports.authoring.computed.edit', 'Edit {name}', { name: item.label })}
            data-testid="reports-computed-edit"
          >
            <Pencil className="size-3.5" aria-hidden />
          </IconButton>
          <IconButton
            type="button"
            variant="ghost"
            size="xs"
            onClick={onRemove}
            aria-label={t('reports.authoring.computed.delete', 'Delete {name}', { name: item.label })}
            data-testid="reports-computed-remove"
          >
            <Trash2 className="size-3.5" aria-hidden />
          </IconButton>
        </>
      ) : null}
    </li>
  )
}

/** Pencil action on a zone chip / measure row whose field is a bucket or row formula. */
export function ComputedEditButton({ fieldKey, label }: { fieldKey: string; label: string }) {
  const editors = useComputedFieldEditors()
  if (!editors || !editors.canEdit) return null
  const computed = computedEntryOf(editors.definition, fieldKey)
  if (!computed) return null
  return (
    <IconButton
      type="button"
      variant="ghost"
      size="xs"
      onClick={() => editors.open(computed.kind, computed.entry)}
      aria-label={editors.t('reports.authoring.computed.edit', 'Edit {name}', { name: label })}
      data-testid="reports-chip-edit-computed"
    >
      <Pencil className="size-3.5" aria-hidden />
    </IconButton>
  )
}
